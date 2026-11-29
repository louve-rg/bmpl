import ts from 'typescript';

/**
 * THE RULE (WEB-CONTRAST-SWEEP, see also apps/web/components/ui.tsx's Card
 * comment and apps/web/app/globals.css's .bmpl-card rule, which this is
 * meant to sit beside):
 *
 * `.bmpl-card` (Card) and the dashboard shell's own background are
 * ADAPTIVE — `color`/`background-color` read `var(--bmpl-text)` /
 * `var(--bmpl-surface)`, which resolve to navy-on-white outside
 * `[data-theme="glass"]` and light-on-dark-glass inside it. That part of
 * the architecture is already correct.
 *
 * A hardcoded dark text class (`text-belize-navy`, `text-slate-900`, and
 * the same family at -700/-600/-500) is correct ONLY on an element whose
 * OWN rendered background is fixed and non-adaptive — a literal `bg-white`/
 * `bg-slate-50`/`bg-amber-50` box, or a `data-theme="light"` reset — because
 * that fixed background never goes dark, so the fixed text color painted
 * on it never needs to either. The same class on anything that sits on an
 * adaptive surface (a bare Card, or a transparent box nested inside one, or
 * the glass dashboard shell's own background) is WRONG: it stays dark when
 * the surface underneath goes dark, which is this bug (W1/R3, WS-D and
 * SECTION8-SHARED-INFRA-AUDIT) every time.
 *
 * THE FIX, Erin's method from #967 (employer/seeker applicant pages, the
 * other worked example alongside W1 — measured 1.03:1 before, 5.17:1+
 * after, zero elements below 4.5 in real Chromium): check each instance's
 * surface first, THEN pick the fix for that surface specifically —
 *   - If the element was just carrying the Card's own default weight
 *     (`text-belize-navy`/`text-slate-900` standing in for ordinary primary
 *     text), REMOVE the override entirely — `.bmpl-card` already supplies
 *     `var(--bmpl-text)`, so deleting the class fixes it, and picking a
 *     different hardcoded dark shade instead would just be the same bug at
 *     a lighter value.
 *   - If the element genuinely needs a lighter weight (a caption, a muted
 *     label), RETARGET to the matching adaptive token —
 *     `text-[color:var(--bmpl-text-muted)]` / `--bmpl-text-muted-strong` /
 *     `--bmpl-text-secondary` — never a different hardcoded shade.
 *   - The one real exception: a dark class sitting on its own fixed,
 *     non-adaptive background (a literal `bg-white`/`bg-slate-50` box, or a
 *     `data-theme="light"` reset — #967 found exactly one of these, a note
 *     box, and correctly left it alone) is ALREADY CORRECT. This is the
 *     whole reason the rule cannot be "replace this class" — the same class
 *     is right in one place and wrong in another, and the surface is what
 *     tells you which.
 *
 * `scanFile` below is the mechanical form of that rule: a heuristic walk of
 * the real TSX syntax tree (via the `typescript` package this repo already
 * builds with, not a hand-rolled tag scanner — a regex/character tokenizer
 * cannot tell a JSX tag from a generic type argument, e.g.
 * `useState<Foo>(...)`, and got that wrong in an earlier draft of this
 * file), tracking which "background layer" each JSX element sits on as it
 * descends. The common SAFE shape in this codebase is a fixed-bg box with
 * the dark-text class one or two levels further down, not on the same tag
 * — see adaptive-text-guard.test.ts's fixtures for both shapes. It
 * deliberately errs toward over-flagging (a safe case reported as risky,
 * needing a one-line ALLOWLIST entry) rather than under-flagging (a real
 * bug missed), because a missed instance is this exact production defect
 * and an over-flagged one just costs a reviewer one line.
 *
 * THIS ACTUALLY RUNS (god, 2026-11-29): adaptive-text-guard.test.ts calls
 * scanFile over the real tree, not just fixtures, and enforces the result
 * against adaptive-text-guard-baseline.json via
 * adaptive-text-guard-ratchet.ts's growth-only ratchet. That test executes
 * in the normal unit-test run, so this is already covered by "Build,
 * typecheck & unit tests" -- a required check -- with no new CI step, no
 * browser, no infra. A scanner with a passing test on fixtures and no real
 * caller is not a scan of the repository; this file existed in exactly that
 * state for one PR before being wired up.
 */

const DARK_TEXT = /\b(?:text-belize-navy|text-slate-(?:900|700|600|500))\b/;
// Any literal Tailwind background utility is a fixed, non-adaptive colour —
// it never reads a --bmpl-surface token, so it never goes dark under glass.
const FIXED_BG = /\bbg-(?:white|black|[a-z]+-\d{2,3})(?:\/\d+)?\b/;
// Resets the adaptive token scope locally, same effect as a fixed background
// for this purpose — see globals.css's own [data-theme='light'] block.
const LIGHT_RESET = /light/;
/**
 * Components whose own rendered surface IS the adaptive `.bmpl-card`
 * background (components/ui.tsx). Entering one of these starts a FRESH
 * background layer — it does not inherit whatever an ancestor's fixed box
 * was painted with — unless this particular usage overrides the
 * background itself (e.g. `<Card className="bg-amber-50/60 ...">`).
 */
const ADAPTIVE_SURFACE_COMPONENTS = new Set(['Card']);

export interface GuardFinding {
  file: string;
  line: number;
  snippet: string;
}

type OpeningLike = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function isJsxAttributeNamed(p: ts.JsxAttributeLike, name: string, sourceFile: ts.SourceFile): p is ts.JsxAttribute {
  return ts.isJsxAttribute(p) && p.name.getText(sourceFile) === name;
}

function attrText(opening: OpeningLike, name: string, sourceFile: ts.SourceFile): string {
  const attr = opening.attributes.properties.find((p): p is ts.JsxAttribute => isJsxAttributeNamed(p, name, sourceFile));
  if (!attr || !attr.initializer) return '';
  return attr.initializer.getText(sourceFile);
}

/**
 * Finds every JSX element in `source` carrying a hardcoded dark text class
 * while sitting on a background this file cannot confirm is fixed — see
 * the module comment above for the rule and its intentional bias.
 */
export function scanFile(file: string, source: string): GuardFinding[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const findings: GuardFinding[] = [];

  function openingOf(node: ts.Node): OpeningLike | null {
    if (ts.isJsxElement(node)) return node.openingElement;
    if (ts.isJsxSelfClosingElement(node)) return node;
    return null;
  }

  function visit(node: ts.Node, fixedBg: boolean) {
    const opening = openingOf(node);
    let childFixedBg = fixedBg;

    if (opening) {
      const tagName = opening.tagName.getText(sourceFile);
      const classText = attrText(opening, 'className', sourceFile);
      const themeText = attrText(opening, 'data-theme', sourceFile);
      const ownsFixedBg = FIXED_BG.test(classText) || LIGHT_RESET.test(themeText);
      const fixedHere = ADAPTIVE_SURFACE_COMPONENTS.has(tagName) ? FIXED_BG.test(classText) : ownsFixedBg || fixedBg;

      if (!fixedHere && DARK_TEXT.test(classText)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        findings.push({ file, line: line + 1, snippet: classText.slice(0, 160) });
      }

      childFixedBg = fixedHere;
    }

    ts.forEachChild(node, (child) => visit(child, childFixedBg));
  }

  visit(sourceFile, false);
  return findings;
}
