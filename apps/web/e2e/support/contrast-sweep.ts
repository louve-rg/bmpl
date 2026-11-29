import type { Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openPixelSampler, contrastRatioOf, compositeOver, type RGB } from './contrast';

/**
 * Requirement 7 (`hive/agents/god/CONTRAST-STANDARD.md`) — a page-wide
 * contrast sweep, built on `contrast.ts`'s existing dense-grid pixel
 * sampler rather than a DOM ancestor-walker (see that file and
 * `hive/agents/jim-mv09alb5/priority7-contrast-ci-approach-2026-10-16.md`
 * for why: composited pixels are the ground truth, and the sampler already
 * solves the "background sits several ancestors up" case by construction).
 *
 * THREE REPORTING BUCKETS, NOT TWO — approved by god 2026-10-16: PASS, FAIL,
 * and AMBIGUOUS (low `dominantShare` — a gradient, image, or glass/blur
 * edge under the element, common on this platform's Liquid Glass theme, not
 * rare). An ambiguous reading is never folded into PASS; that would be the
 * exact "0 violations because nothing matched" false-clean this standard's
 * acceptance criterion calls out, one level finer (per-element instead of
 * per-selector).
 *
 * BORDER-ONLY ESSENTIAL GRAPHICS (checkbox/radio/toggle outlines) ARE NOT
 * MEASURED HERE, ON PURPOSE — the grid samples fractional INTERIOR points
 * only (stays clear of border-radius artifacts), so it cannot see a 1-2px
 * border color. Named as a gap in the sweep's own report output
 * (`borderOnlyNotMeasured: true`), not silently dropped — requirement 5
 * covers these at 3:1 and this is a real uncovered class under a standard
 * whose acceptance criterion demands honest unverified-coverage reporting.
 *
 * ICON READINGS ARE EXPERIMENTAL AND REPORTED IN THEIR OWN BUCKET, SEPARATE
 * FROM TEXT — the method (sample the element's own dense grid, take the
 * two most common color clusters, treat the second as the icon's own ink)
 * is new and unproven, unlike the text method, which just reads CSS
 * `color`. Kept apart so an unproven technique cannot contaminate the
 * numbers everyone trusts for text.
 *
 * COMPOSITE GRAPHICS GET THEIR OWN NAMED BUCKET, NEVER A SCORED READING —
 * found live (2026-10-21): admin's daily-sales chart wraps a bar row AND a
 * separate orders-strip row in ONE `role="img"` element
 * (apps/admin/app/dashboard/analytics/page.tsx:293), so the icon branch
 * sampled the whole chart region, not a bar. With little data the fill
 * occupies a small fraction of that box, the grid lands mostly on
 * background, both color clusters resolve to the same value, and the
 * two-color icon-ink method above reports a confident, wrong ratio=1 --
 * "fg equals bg" read as "this icon has no contrast" instead of "this
 * region isn't a single fg/bg pair at all." `isCompositeGraphic` below is
 * a STRUCTURAL test, not a size cutoff deliberately: the distinguishing
 * property of a composite is that it contains OTHER rendered content with
 * its own fill (bars, strips), where a real icon is a leaf. A real
 * <svg>'s path/circle children paint via the `fill`/`stroke` SVG
 * attributes, not CSS `background-color` or `background-image`, so this
 * test is sourced in DOM structure rather than a chosen pixel constant —
 * it would classify the same $22 chart correctly even if it rendered
 * small. Composite elements are discovered, counted, and reported, but
 * never sampled or scored PASS/FAIL/AMBIGUOUS — "this graphic cannot be
 * measured as one color pair" is itself the honest finding.
 *
 * KNOWN GAP IN THIS TEST, found live (2026-10-21) before it caused a wrong
 * reading anywhere: `hasOwnFillDescendant` only detects a CSS-PAINTED
 * composite (a descendant with its own `background-color`/`background-
 * image`), not an SVG-PAINTED one. `components/reviews/StarRating.tsx`
 * is exactly that case the principle above covers but this test does not
 * — a `role="img"` span wrapping five `<Star>` SVGs, each painted via
 * `fill`/`clipPath` with no CSS background anywhere, so the whole span
 * would be sampled as one leaf icon, the same aggregate-over-a-container
 * error this bucket exists to catch, through the one door this test
 * doesn't cover. Not live today — StarRating is never rendered on either
 * currently-swept route — but it becomes live the moment route expansion
 * reaches reviews, products, or storefront, and the composite test must
 * be widened to cover SVG composites BEFORE any of those routes is added,
 * not discovered after by a silent wrong ratio.
 */

export const WCAG_NORMAL_TEXT_MIN_RATIO = 4.5;
export const WCAG_LARGE_TEXT_MIN_RATIO = 3;
export const WCAG_ICON_MIN_RATIO = 3;

// WCAG's own "large text" definition: >=18pt (24px) regular, or >=14pt
// (~18.66px) bold — applied as literal numbers inside discoverElements'
// page.evaluate() below, not as a reference to a module-level constant: a
// page.evaluate callback is stringified and run in the browser, so it
// cannot close over a Node-side const without explicitly passing it through
// the function's own argument object (as `box` already is) — a bare
// reference here would throw a ReferenceError in the browser, not warn at
// compile time.

/**
 * Ambiguity cutoff for `dominantShare` below which a reading is reported as
 * AMBIGUOUS rather than scored PASS/FAIL. Calibrated against three real
 * readings on the local seeded dev stack, logged in as SUPER_ADMIN,
 * `/dashboard` under the Liquid Glass theme (2026-10-16):
 *   - Heading text inside a `<Card>` (solid raised fill): share 0.78
 *   - PageHeader title, rendered directly on the `.bml-mural` gradient
 *     background (no card wrapper): share 0.17
 *   - PageHeader eyebrow, same mural background, smaller text: share 0.22
 * A real, wide gap between the one confident/solid reading (0.78) and the
 * two genuinely-ambiguous mural readings (0.17-0.22) — 0.5 sits in the
 * middle of that observed gap, not picked blind. Three samples is a small
 * n; if a future real page lands a confident reading below ~0.6 or an
 * ambiguous one above ~0.4, that's new evidence to revisit this cutoff
 * against, not a reason to silently widen the gap assumption further.
 */
export const AMBIGUOUS_DOMINANT_SHARE_CUTOFF = 0.5;

/**
 * Minimum share an icon's "ink" cluster (`clusters[1]`, see `sweepContrast`'s
 * icon loop) must hold before it is trusted as the icon's real fill colour
 * rather than a stray sample. Found live (god/Jim, 2026-10-22, MDF-376): the
 * existing `AMBIGUOUS_DOMINANT_SHARE_CUTOFF` above keys on the BACKGROUND
 * cluster's share, not on whether the second cluster is representative at
 * all -- a background share of 0.83 clears that cutoff easily even when
 * `clusters[1]` is a single lucky anti-aliased edge pixel out of the grid's
 * 18 points. That is a structural gap in the ambiguous gate itself, found
 * while investigating (but not confirmed live in) two non-icon false
 * failures -- it can hide a real violation behind a confident-looking
 * passing ratio just as easily as it can produce a false one, and the
 * hiding direction is the one that matters more. The grid is a fixed 18
 * points (contrast.ts's `clusterAt`), so a single matching point is 1/18 ≈
 * 0.056 share; requiring at least 2 is the smallest guard that rules out a
 * lone-pixel fluke being read as a confident ink sample.
 */
export const MIN_ICON_INK_SHARE = 2 / 18;

/**
 * Maximum fraction of the 18-point grid allowed to have fallen outside the
 * sampler's own canvas (`contrast.ts`'s `outOfBoundsShare`) before a
 * reading is forced into AMBIGUOUS regardless of ratio or dominantShare.
 * Found live (god/frontend owner, 2026-10-22, MDF-376): the dispatch
 * list's `overflow-x-auto` table clips cells that still return a real,
 * non-zero `getBoundingClientRect()` -- the sampler was confidently
 * reporting a ratio against pixels that were never that cell's own
 * content at all, because the cell is never painted anywhere once clipped
 * away by a scrolling ancestor. This is the design principle god asked
 * for stated as code: a sampler that cannot see an element must say so,
 * not return a number. 0.5 mirrors AMBIGUOUS_DOMINANT_SHARE_CUTOFF's own
 * "majority" framing rather than a new standard of its own.
 */
export const OUT_OF_BOUNDS_SHARE_CUTOFF = 0.5;

/**
 * MDF-1253: the WCAG ratio (L1+0.05)/(L2+0.05) equals exactly 1 only when
 * the two sampled colours are IDENTICAL -- legible text, by definition,
 * cannot have ratio 1 against its own real background. A reading at or
 * almost exactly 1 is therefore not a low-confidence measurement and not a
 * violation; it is proof the sampler measured the glyph against ITSELF,
 * because its own ink dominated the background-clustering grid (see
 * `sampleDominant`'s `excludeForeground` handling in contrast.ts, the
 * structural fix this check backstops). Found live, Erin's repro: `/jobs`'s
 * white 36px heading on a navy-to-blue gradient hero measured ratio=1 at
 * 390/768/834/1440px (768px landing in the FAIL bucket specifically --
 * dominantShare 0.5 cleared `AMBIGUOUS_DOMINANT_SHARE_CUTOFF`, the bucket
 * this file's own header calls "where the instrument is trustworthy") while
 * the SAME unchanged element measured a real 13.6-16.3:1 at the other five
 * widths. `excludeForeground` fixes the common case (a real background
 * cluster exists and gets picked once the foreground-matching one is
 * skipped); this epsilon is the certain, surface-agnostic backstop for
 * whatever that selection fix cannot reach -- e.g. the grid finding no
 * pixel at all that isn't the glyph's own ink, where there is no better
 * candidate to fall back to. NEW FLOOR RULE (god, MDF-1253): a contrast
 * ratio of exactly or almost exactly 1 is NEVER a real violation and NEVER
 * belongs in contrast-known-violations.json -- it is an instrument failure,
 * reported in its own `selfMeasured` bucket (see `SweepBucket`), never
 * scored pass/fail/ambiguous. 0.02 is deliberately tight: a real violation
 * this close to ratio 1 would require two visually distinct colours with
 * near-identical relative luminance, a vanishingly unlikely design choice,
 * and the whole point of this check is certainty, not a second threshold
 * to calibrate like AMBIGUOUS_DOMINANT_SHARE_CUTOFF above.
 */
export const SELF_MEASUREMENT_RATIO_EPSILON = 0.02;

export interface SweepTextElement {
  kind: 'text';
  tag: string;
  accessibleRole: string | null;
  accessibleName: string | null;
  textSnippet: string;
  isLargeText: boolean;
  box: { x: number; y: number; width: number; height: number };
  /** Raw CSS color, read during discovery -- see discoverElements' own comment for why this replaced an elementFromPoint lookup. */
  color: string;
}

export interface SweepIconElement {
  kind: 'icon';
  tag: string;
  accessibleRole: string | null;
  accessibleName: string | null;
  box: { x: number; y: number; width: number; height: number };
}

export interface SweepCompositeGraphic {
  kind: 'composite';
  tag: string;
  accessibleRole: string | null;
  accessibleName: string | null;
  box: { x: number; y: number; width: number; height: number };
}

export interface SweepReading<E> {
  element: E;
  ratio: number;
  dominantShare: number;
  foreground: RGB;
  dominantBackground: RGB;
  requiredRatio: number;
}

export interface SweepBucket<E> {
  pass: SweepReading<E>[];
  fail: SweepReading<E>[];
  ambiguous: SweepReading<E>[];
  /**
   * MDF-1253: the sampler measured an element against ITSELF (ratio within
   * `SELF_MEASUREMENT_RATIO_EPSILON` of 1.0) -- an instrument failure, not
   * a measurement of any kind. Reported loudly (see `formatSweepReport`),
   * counted in the accounting invariant, never scored pass/fail/ambiguous,
   * never allowlisted. Currently only ever populated for text readings --
   * the icon path's own single-cluster self-match has a separate,
   * deliberate, pre-existing treatment (see `sweepContrast`'s icon loop)
   * that this bucket does not touch.
   */
  selfMeasured: SweepReading<E>[];
}

export interface SweepResult {
  text: SweepBucket<SweepTextElement> & { excludedDisabledCount: number; measuredCount: number };
  icon: SweepBucket<SweepIconElement> & { measuredCount: number; compositeGraphics: SweepCompositeGraphic[] };
  borderOnlyNotMeasured: true;
}

/**
 * Finds every visible text leaf and every visible icon on the page,
 * excluding `aria-hidden="true"` subtrees (an existing, real convention —
 * 76 files use it today), `data-contrast-exempt="decorative"` subtrees (the
 * one new, explicit, per-element opt-out this check introduces — never a
 * class- or ancestor-based blanket escape), and `sr-only` text (screen-
 * reader-only content legitimately has no visual box). Disabled
 * controls/text are found but flagged, not dropped at discovery — WCAG's
 * own inactive-component exception applies to the SCORE, and the sweep
 * reports how many it excluded for that reason rather than silently
 * shrinking the count.
 */
type ClipRect = { x: number; y: number; width: number; height: number } | null;
type DiscoveredText = SweepTextElement & { disabled: boolean; fixedPositionAncestor: boolean; visibleClipRect: ClipRect };
type DiscoveredIcon = SweepIconElement & { composite: boolean; fixedPositionAncestor: boolean; visibleClipRect: ClipRect };

async function discoverElements(page: Page): Promise<{ text: DiscoveredText[]; icon: DiscoveredIcon[] }> {
  return page.evaluate(() => {
    const NON_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'SVG', 'PATH', 'CIRCLE', 'RECT', 'NOSCRIPT']);

    function isExempt(el: Element): boolean {
      return !!el.closest('[aria-hidden="true"], [data-contrast-exempt="decorative"]');
    }

    // Found live (god/Jim, 2026-10-22, MDF-376): `role="img"` on a wrapper
    // routes the WHOLE element into the icon pipeline (below) regardless of
    // what it actually contains. A common, legitimate a11y pattern nests the
    // VISIBLE text/glyphs in an `aria-hidden` child so a screen reader hears
    // only the wrapper's own `aria-label` once, instead of twice -- but that
    // aria-hidden is deduplicating the ACCESSIBILITY TREE, not marking the
    // content visually decorative. Two real nodes (StarRating.tsx's count
    // span, vendors/page.tsx's inline rating label) are exactly this shape,
    // and both measured ratio=1.00 (self-comparison) because their real,
    // sighted-user-visible text never reached the text path at all -- it was
    // exempted by `isExempt` before the loop ever classified it.
    // `isExemptForText` keeps the ORIGINAL exemption for aria-hidden content
    // that has no role="img" ancestor (the far more common, genuinely
    // decorative case -- untouched), and un-exempts ONLY the case where the
    // aria-hidden ancestor itself sits inside a `role="img"` boundary that
    // already supplies its own accessible name for assistive tech. This is
    // intentionally narrower than touching `isExempt` itself, which still
    // gates icon/svg discovery unchanged (see its one remaining call site
    // below) -- decorative icon SVGs stay exempt from the icon pipeline too.
    function isExemptForText(el: Element): boolean {
      if (el.closest('[data-contrast-exempt="decorative"]')) return true;
      const hiddenAncestor = el.closest('[aria-hidden="true"]');
      if (!hiddenAncestor) return false;
      if (hiddenAncestor.closest('[role="img"]')) return false;
      return true;
    }

    // Structural composite-graphic test -- see this file's header comment
    // for why this is a DOM-structure check, not a size cutoff. A real
    // icon's descendants (svg path/circle/etc) paint via `fill`/`stroke`,
    // never CSS background -- so this is false for every genuine icon and
    // true for a wrapper that actually contains other filled content.
    function hasOwnFillDescendant(el: Element): boolean {
      for (const child of el.querySelectorAll('*')) {
        const cs = getComputedStyle(child);
        if (cs.backgroundImage !== 'none') return true;
        if (cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') return true;
      }
      return false;
    }

    // See contrast.ts's `ensureViewportSampler` comment for the full
    // reasoning (god, 2026-10-22, MDF-376, FullScreenMapModal): a
    // `position: fixed` ancestor breaks the fullPage-screenshot sampling
    // assumption in a way no coordinate offset can fix, so elements under
    // one are flagged at discovery time and routed to a different sampler.
    function hasFixedPositionAncestor(el: Element): boolean {
      let node: Element | null = el;
      while (node) {
        if (getComputedStyle(node).position === 'fixed') return true;
        node = node.parentElement;
      }
      return false;
    }

    // CONTRAST-CLIP (god, 2026-11-10, root-caused by Oscar inside MDF-424):
    // `getBoundingClientRect()` returns an element's unclipped LAYOUT rect
    // even when an ancestor's own `overflow-x-auto`/`hidden`/`scroll`/
    // `clip` has clipped it away -- content clipped this way is never
    // rasterized at that position in ANY screenshot, so `clusterAt` ends up
    // sampling whatever genuinely IS painted there instead (in production:
    // the Liquid Glass mural behind the admin dispatch table's scrolling
    // card). The existing `OUT_OF_BOUNDS_SHARE_CUTOFF` only ever compared a
    // sample point against the full-page screenshot's own canvas edges, so
    // it caught this only on the rare width where clipping also happened to
    // push the box past the document's own edge, and missed every other
    // width where a nearer ancestor clipped it first. This walks every
    // ancestor ONCE per element (parallel to `hasFixedPositionAncestor`
    // above, same traversal shape, same cost) and intersects the running
    // clip rect with any ancestor whose resolved `overflowX`/`overflowY`
    // is not `visible`, in VIEWPORT-RELATIVE space (the same space
    // `getBoundingClientRect()` and `box` already use) so `contrast.ts` can
    // compare a sample point against it with no coordinate conversion.
    // Clips to each ancestor's PADDING edge (border-box rect minus its own
    // border widths) -- the actual edge CSS `overflow` clips to, not the
    // border edge. Returns `null` when no clipping ancestor exists at all
    // -- the overwhelming majority of elements on this platform -- which
    // `contrast.ts`'s `clipRect` option treats as a true no-op: this is a
    // pure addition, it does not and cannot narrow any box that was never
    // actually clipped by anything.
    function visibleClipRect(el: Element): { x: number; y: number; width: number; height: number } | null {
      let node: Element | null = el.parentElement;
      let clip: { left: number; top: number; right: number; bottom: number } | null = null;
      while (node && node !== document.documentElement) {
        const cs = getComputedStyle(node);
        const clipsX = cs.overflowX !== 'visible';
        const clipsY = cs.overflowY !== 'visible';
        if (clipsX || clipsY) {
          const r = node.getBoundingClientRect();
          const bl = parseFloat(cs.borderLeftWidth) || 0;
          const br = parseFloat(cs.borderRightWidth) || 0;
          const bt = parseFloat(cs.borderTopWidth) || 0;
          const bb = parseFloat(cs.borderBottomWidth) || 0;
          const left = clipsX ? r.x + bl : -Infinity;
          const right = clipsX ? r.x + r.width - br : Infinity;
          const top = clipsY ? r.y + bt : -Infinity;
          const bottom = clipsY ? r.y + r.height - bb : Infinity;
          clip = clip
            ? { left: Math.max(clip.left, left), top: Math.max(clip.top, top), right: Math.min(clip.right, right), bottom: Math.min(clip.bottom, bottom) }
            : { left, top, right, bottom };
        }
        node = node.parentElement;
      }
      if (!clip) return null;
      return { x: clip.left, y: clip.top, width: clip.right - clip.left, height: clip.bottom - clip.top };
    }

    function isDisabled(el: Element): boolean {
      const control = el.closest('button, input, select, textarea, [role="button"], [aria-disabled]');
      if (!control) return false;
      if ((control as HTMLButtonElement).disabled) return true;
      return control.getAttribute('aria-disabled') === 'true';
    }

    function accessibleRoleOf(el: Element): string | null {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) return 'heading';
      if (tag === 'a' && el.hasAttribute('href')) return 'link';
      if (tag === 'button') return 'button';
      return null;
    }

    function accessibleNameOf(el: Element, fallbackText: string | null): string | null {
      const label = el.getAttribute('aria-label');
      if (label) return label;
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const target = document.getElementById(labelledBy);
        if (target?.textContent) return target.textContent.trim();
      }
      return fallbackText;
    }

    // Cluster F root cause, found live (god, 2026-10-21, same session as the
    // `clusterAt` KNOWN LIMITATION in contrast.ts): a closed native
    // `<details>` preserves its non-summary content's LAYOUT BOX (a
    // content-visibility-style skip-paint, not `display: none`) --
    // getBoundingClientRect() on a link inside Header.tsx's desktop
    // dropdown panel or CategoryNav.tsx's mobile disclosure returns a real,
    // non-zero box while the `<details>` is closed and nothing is actually
    // painted there. The sampler then reads whatever full-page-screenshot
    // pixel IS there (the page behind it) and reports that as the
    // element's background -- a real box with no real paint, not a
    // measurement of the element at all. This is EXACT, not probabilistic:
    // a `<details>` element's `open` attribute is a boolean DOM fact, so
    // there is no "maybe" case a fail-closed default would need to guard --
    // either an ancestor is a closed `<details>` and this element is not
    // inside its always-rendered `<summary>`, or it isn't, with nothing in
    // between. Explains both Cluster F instances with one mechanism: the
    // main-nav links are Header.tsx's desktop `<details>` group panels
    // (closed by default); the category links are CategoryNav.tsx's mobile
    // `<details>` disclosure (also closed by default) -- the SAME
    // CategoryLinks() markup rendered a second time in the desktop
    // `<aside>`, which is excluded correctly already by the box.width<2
    // guard below whenever Tailwind's `hidden`/`md:block` makes IT the
    // zero-box copy instead.
    function isInsideClosedDetails(el: Element): boolean {
      let node: Element | null = el.parentElement;
      while (node) {
        if (node.tagName === 'DETAILS' && !node.hasAttribute('open')) {
          const summary = node.querySelector(':scope > summary');
          if (!summary || !summary.contains(el)) return true;
        }
        node = node.parentElement;
      }
      return false;
    }

    const textOut: Array<{
      kind: 'text';
      tag: string;
      accessibleRole: string | null;
      accessibleName: string | null;
      textSnippet: string;
      isLargeText: boolean;
      box: { x: number; y: number; width: number; height: number };
      disabled: boolean;
      color: string;
      fixedPositionAncestor: boolean;
      visibleClipRect: { x: number; y: number; width: number; height: number } | null;
    }> = [];
    const iconOut: Array<{
      kind: 'icon';
      tag: string;
      accessibleRole: string | null;
      accessibleName: string | null;
      box: { x: number; y: number; width: number; height: number };
      composite: boolean;
      fixedPositionAncestor: boolean;
      visibleClipRect: { x: number; y: number; width: number; height: number } | null;
    }> = [];

    for (const el of document.body.querySelectorAll('*')) {
      // Icons: svg / [role=img], counted once at the outer element — never
      // descend into an svg's own <path>/<circle> children as separate
      // candidates.
      if ((el.tagName === 'SVG' || el.getAttribute('role') === 'img') && !el.closest('svg svg')) {
        if (isExempt(el)) continue; // decorative icon exemption -- unchanged, scoped to this branch only now
        if (el.tagName !== 'SVG' && el.closest('svg')) continue; // a [role=img] nested inside an svg we already counted
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const box = el.getBoundingClientRect();
        if (box.width < 2 || box.height < 2) continue;
        if (isInsideClosedDetails(el)) continue; // real box, nothing painted -- see isInsideClosedDetails' own comment
        iconOut.push({
          kind: 'icon',
          tag: el.tagName,
          accessibleRole: accessibleRoleOf(el),
          accessibleName: accessibleNameOf(el, null),
          box: { x: box.x, y: box.y, width: box.width, height: box.height },
          composite: hasOwnFillDescendant(el),
          fixedPositionAncestor: hasFixedPositionAncestor(el),
          visibleClipRect: visibleClipRect(el),
        });
        continue;
      }

      if (el.children.length !== 0) continue; // leaf elements only, same as zeroWidthTextFindings
      const text = (el.textContent || '').trim();
      if (!text) continue;
      if (NON_TEXT_TAGS.has(el.tagName)) continue;
      if (el.classList.contains('sr-only')) continue;
      if (isExemptForText(el)) continue;

      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;

      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue; // a genuinely invisible render is a different defect class (zeroWidthTextFindings), not this check's job
      if (isInsideClosedDetails(el)) continue; // real box, nothing painted -- see isInsideClosedDetails' own comment

      const fontSizePx = parseFloat(cs.fontSize);
      const fontWeight = parseInt(cs.fontWeight, 10) || 400;
      const isLargeText = fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeight >= 700);

      textOut.push({
        kind: 'text',
        tag: el.tagName,
        accessibleRole: accessibleRoleOf(el),
        accessibleName: accessibleNameOf(el, text.slice(0, 120)),
        textSnippet: text.slice(0, 120),
        isLargeText,
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
        disabled: isDisabled(el),
        color: cs.color,
        fixedPositionAncestor: hasFixedPositionAncestor(el),
        visibleClipRect: visibleClipRect(el),
      });
    }

    return { text: textOut, icon: iconOut };
  });
}

/**
 * Runs the full sweep against the page's CURRENT state (navigate, log in,
 * and settle the page before calling this — same determinism prerequisites
 * as the pixel-baseline suite, minus the screenshot-diff-specific ones).
 * One screenshot, one decode, every element sampled against it.
 */
export async function sweepContrast(page: Page, ambiguousShareCutoff: number = AMBIGUOUS_DOMINANT_SHARE_CUTOFF): Promise<SweepResult> {
  const { text: textCandidates, icon: iconCandidates } = await discoverElements(page);

  const disabled = textCandidates.filter((t) => t.disabled);
  const measurableText = textCandidates.filter((t) => !t.disabled);

  const sampler = await openPixelSampler(page);
  try {
    const textBucket: SweepBucket<SweepTextElement> = { pass: [], fail: [], ambiguous: [], selfMeasured: [] };
    for (const t of measurableText) {
      // Foreground color is read during discovery (t.color), not via a
      // document.elementFromPoint lookup here -- found live (2026-10-21, PR
      // #469): elementFromPoint only resolves points inside the CURRENTLY
      // RENDERED viewport. Any element below the first screenful returned
      // null, which this loop used to silently `continue` past -- counted in
      // measuredCount, never scored in any bucket, no error. That is how
      // "By revenue" (and 7 other elements the same run) vanished without a
      // trace instead of landing in fail or ambiguous.
      const fgParsed = parseRgbLocal(t.color);
      if (!fgParsed) continue;

      // MDF-1253: excludes any grid cluster matching the glyph's own
      // declared ink from the DOMINANT selection -- see sampleDominant's
      // own comment in contrast.ts. Keyed on the pre-composite declared
      // colour (not the post-composite `fg` below, which depends on `bg`
      // and would be circular) -- exact for the overwhelming majority of
      // text (opaque, alpha 1), a reasonable anchor even for translucent
      // text.
      const { rgb: bg, share, outOfBoundsShare } = await sampler.sampleDominant(t.box, { fixedPosition: t.fixedPositionAncestor, clipRect: t.visibleClipRect, excludeForeground: fgParsed.rgb });
      const fg = compositeOver(fgParsed.rgb, fgParsed.alpha, bg);
      const ratio = Math.round(contrastRatioOf(fg, bg) * 100) / 100;
      const requiredRatio = t.isLargeText ? WCAG_LARGE_TEXT_MIN_RATIO : WCAG_NORMAL_TEXT_MIN_RATIO;
      const element: SweepTextElement = {
        kind: 'text',
        tag: t.tag,
        accessibleRole: t.accessibleRole,
        accessibleName: t.accessibleName,
        textSnippet: t.textSnippet,
        isLargeText: t.isLargeText,
        box: t.box,
        color: t.color,
      };
      // `outOfBoundsShare` too high means the box was clipped away by a
      // scrolling ancestor (or otherwise never painted where it was
      // sampled) -- see OUT_OF_BOUNDS_SHARE_CUTOFF's own comment. Reported
      // share is overridden to make that the printed reason, same
      // precedent as the icon loop's `reportedShare` below.
      const boxOutOfBounds = outOfBoundsShare > OUT_OF_BOUNDS_SHARE_CUTOFF;
      const reportedTextShare = boxOutOfBounds ? 1 - outOfBoundsShare : share;
      const reading: SweepReading<SweepTextElement> = { element, ratio, dominantShare: reportedTextShare, foreground: fg, dominantBackground: bg, requiredRatio };
      // MDF-1253: checked BEFORE ambiguous/fail/pass, and takes priority
      // over all three -- see SELF_MEASUREMENT_RATIO_EPSILON's own comment.
      // A ratio this close to 1 is never a real reading of any confidence
      // level; excludeForeground above handles the common case (a real
      // background cluster existed and got picked instead), this is the
      // certain backstop for whatever that selection could not fix (e.g.
      // every sampled point was the glyph's own ink, nothing else to pick).
      if (ratio - 1 <= SELF_MEASUREMENT_RATIO_EPSILON) textBucket.selfMeasured.push(reading);
      else if (share < ambiguousShareCutoff || boxOutOfBounds) textBucket.ambiguous.push(reading);
      else if (ratio < requiredRatio) textBucket.fail.push(reading);
      else textBucket.pass.push(reading);
    }

    const compositeIcons = iconCandidates.filter((ic) => ic.composite);
    const measurableIcons = iconCandidates.filter((ic) => !ic.composite);

    // selfMeasured stays permanently empty here -- MDF-1253 only fixes the
    // text path (sampleDominant). The icon path's own single-cluster
    // self-match is a separate, deliberate, pre-existing design decision
    // (see the `clusters[1] ?? bg` comment a few lines below) that this
    // card does not touch.
    const iconBucket: SweepBucket<SweepIconElement> = { pass: [], fail: [], ambiguous: [], selfMeasured: [] };
    for (const ic of measurableIcons) {
      const clusters = await sampler.sampleClustersOrdered(ic.box, { fixedPosition: ic.fixedPositionAncestor, clipRect: ic.visibleClipRect });
      const boxOutOfBounds = clusters.outOfBoundsShare > OUT_OF_BOUNDS_SHARE_CUTOFF;
      if (clusters.length === 0) continue;
      const bg = clusters[0]!.rgb;
      const share = clusters[0]!.share;
      // Second-most-common cluster as the icon's own ink -- unproven
      // extension, see file header. A single-cluster icon (no second
      // color at all) means the icon's own fill IS the dominant cluster --
      // reported as a direct self-contrast reading (ratio 1.0) rather than
      // skipped, because an icon indistinguishable from its own background
      // is itself a real finding, not a measurement gap.
      const fg = clusters[1]?.rgb ?? bg;
      const ratio = Math.round(contrastRatioOf(fg, bg) * 100) / 100;
      // `inkShare` is how much of the 18-point grid actually landed on
      // `clusters[1]` -- 0 when there was no second cluster at all (the
      // self-comparison case this file's own comment above already names).
      // Either way, too low means "ink" was read off noise, not the icon's
      // real fill -- see MIN_ICON_INK_SHARE's own comment. When that's the
      // binding reason (background share alone would have cleared the
      // cutoff), report the ink share as `dominantShare` instead of the
      // background's, so the printed number actually explains why this
      // reading is ambiguous rather than contradicting it.
      const inkShare = clusters[1]?.share ?? 0;
      const inkUnreliable = inkShare < MIN_ICON_INK_SHARE;
      const reportedShare = boxOutOfBounds ? 1 - clusters.outOfBoundsShare : inkUnreliable && share >= ambiguousShareCutoff ? inkShare : share;
      const element: SweepIconElement = { kind: 'icon', tag: ic.tag, accessibleRole: ic.accessibleRole, accessibleName: ic.accessibleName, box: ic.box };
      const reading: SweepReading<SweepIconElement> = { element, ratio, dominantShare: reportedShare, foreground: fg, dominantBackground: bg, requiredRatio: WCAG_ICON_MIN_RATIO };
      if (share < ambiguousShareCutoff || inkUnreliable || boxOutOfBounds) iconBucket.ambiguous.push(reading);
      else if (ratio < WCAG_ICON_MIN_RATIO) iconBucket.fail.push(reading);
      else iconBucket.pass.push(reading);
    }

    // Hard accounting invariant, not a warning -- found live (2026-10-21):
    // a silent drop (the elementFromPoint bug fixed above) counted an
    // element in measuredCount while scoring it in NO bucket, and up to 30%
    // of a run's sample went missing with no error, in output already
    // quoted as a complete result. Every discovered element must land in
    // exactly one of: scored (pass/fail/ambiguous) or excluded-disabled. A
    // sweep that cannot account for its own sample must refuse to report,
    // because this guard exists precisely to catch causes neither of us has
    // thought of yet, not just the one bug just fixed.
    const textAccountedFor = textBucket.pass.length + textBucket.fail.length + textBucket.ambiguous.length + textBucket.selfMeasured.length + disabled.length;
    if (textAccountedFor !== textCandidates.length) {
      throw new Error(
        `sweepContrast: text accounting mismatch -- discovered ${textCandidates.length} elements but ` +
          `pass(${textBucket.pass.length})+fail(${textBucket.fail.length})+ambiguous(${textBucket.ambiguous.length})+selfMeasured(${textBucket.selfMeasured.length})+excludedDisabled(${disabled.length}) ` +
          `= ${textAccountedFor}, leaving ${textCandidates.length - textAccountedFor} silently unaccounted for.`,
      );
    }
    const iconAccountedFor = iconBucket.pass.length + iconBucket.fail.length + iconBucket.ambiguous.length + iconBucket.selfMeasured.length + compositeIcons.length;
    if (iconAccountedFor !== iconCandidates.length) {
      throw new Error(
        `sweepContrast: icon accounting mismatch -- discovered ${iconCandidates.length} elements but ` +
          `pass(${iconBucket.pass.length})+fail(${iconBucket.fail.length})+ambiguous(${iconBucket.ambiguous.length})+selfMeasured(${iconBucket.selfMeasured.length})+compositeNotMeasured(${compositeIcons.length}) ` +
          `= ${iconAccountedFor}, leaving ${iconCandidates.length - iconAccountedFor} silently unaccounted for.`,
      );
    }

    const compositeGraphics: SweepCompositeGraphic[] = compositeIcons.map((ic) => ({
      kind: 'composite',
      tag: ic.tag,
      accessibleRole: ic.accessibleRole,
      accessibleName: ic.accessibleName,
      box: ic.box,
    }));

    return {
      text: { ...textBucket, excludedDisabledCount: disabled.length, measuredCount: measurableText.length },
      icon: { ...iconBucket, measuredCount: measurableIcons.length, compositeGraphics },
      borderOnlyNotMeasured: true,
    };
  } finally {
    await sampler.close();
  }
}

const APP_NAME = 'web';

/**
 * One NDJSON file per app, truncated once per `playwright test` invocation
 * by global-setup.contrast.ts (not per-test/per-worker — a worker restart
 * after a failed test resets this module's state, so clearing here would
 * either never happen or happen on every restart; global setup runs
 * exactly once regardless). Resolved from this file's own location, not
 * `process.cwd()`, because `pnpm --filter @bmpl/web test:contrast` and a
 * bare `playwright test` run from this directory give that a different
 * value — this path is always `apps/web/contrast-results.ndjson`.
 */
export const SWEEP_RESULTS_NDJSON_PATH = path.resolve(__dirname, '..', '..', 'contrast-results.ndjson');

export interface SweepResultRecord {
  app: string;
  route: string;
  viewport: number;
  elementKind: 'text' | 'icon';
  bucket: 'pass' | 'fail' | 'ambiguous' | 'selfMeasured';
  accessibleRole: string | null;
  accessibleName: string | null;
  ratio: number;
  requiredRatio: number;
  dominantShare: number;
  foreground: RGB;
  dominantBackground: RGB;
}

/**
 * Persists every reading from one sweep -- PASS and AMBIGUOUS included, not
 * only FAIL -- as one line of structured JSON each, appended before the
 * caller runs `assertRatchet`, so a thrown ratchet error can never prevent
 * the write (god, 2026-10-22, MDF-376: this is the data the enforce-step
 * summary reads; "giving FAIL rows the same fields the ambiguous rows
 * already print" closes the exact gap that cost five bad merge
 * verifications -- the real numbers were only reachable by reconstructing
 * them from `gh run view --log`). `foreground`/`dominantBackground` were
 * always computed onto every `SweepReading` -- see that type above -- just
 * never printed by `formatSweepReport`; this writes what already exists,
 * it does not compute anything new.
 */
export function writeSweepResultRecords(result: SweepResult, context: { route: string; viewport: number }): void {
  const records: SweepResultRecord[] = [];
  function pushBucket(elementKind: 'text' | 'icon', bucket: 'pass' | 'fail' | 'ambiguous' | 'selfMeasured', readings: Array<SweepReading<SweepTextElement> | SweepReading<SweepIconElement>>) {
    for (const r of readings) {
      records.push({
        app: APP_NAME,
        route: context.route,
        viewport: context.viewport,
        elementKind,
        bucket,
        accessibleRole: r.element.accessibleRole,
        accessibleName: r.element.accessibleName,
        ratio: r.ratio,
        requiredRatio: r.requiredRatio,
        dominantShare: r.dominantShare,
        foreground: r.foreground,
        dominantBackground: r.dominantBackground,
      });
    }
  }
  pushBucket('text', 'pass', result.text.pass);
  pushBucket('text', 'fail', result.text.fail);
  pushBucket('text', 'ambiguous', result.text.ambiguous);
  pushBucket('text', 'selfMeasured', result.text.selfMeasured);
  pushBucket('icon', 'pass', result.icon.pass);
  pushBucket('icon', 'fail', result.icon.fail);
  pushBucket('icon', 'ambiguous', result.icon.ambiguous);
  pushBucket('icon', 'selfMeasured', result.icon.selfMeasured);
  if (records.length === 0) return;
  fs.appendFileSync(SWEEP_RESULTS_NDJSON_PATH, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/**
 * Mirrors `parseRgb` in `./contrast` (not imported — that one is private to
 * its module). Must carry alpha for the same reason: a declared `color`
 * like `text-white/80` is translucent, and the caller composites it over
 * the real sampled background (via `compositeOver`) before computing a
 * ratio — discarding alpha here silently overstates every such node.
 */
function parseRgbLocal(css: string): { rgb: RGB; alpha: number } | null {
  const m = css.match(/rgba?\(([^)]+)\)/);
  if (!m || m[1] === undefined) return null;
  const [r, g, b, a] = m[1].split(',').map((n) => parseFloat(n));
  if (r === undefined || g === undefined || b === undefined) return null;
  return { rgb: { r, g, b }, alpha: a === undefined ? 1 : a };
}

/**
 * Prints the honesty-first report line every page/role/viewport run needs
 * in job output per the owner's "unverified coverage must be reported
 * honestly" acceptance criterion -- counts first, buckets second, the named
 * uncovered class last, always, not just on failure.
 */
export function formatSweepReport(label: string, result: SweepResult): string {
  const lines = [
    `[contrast] ${label}`,
    `  text: measured=${result.text.measuredCount} pass=${result.text.pass.length} fail=${result.text.fail.length} ambiguous=${result.text.ambiguous.length} selfMeasured=${result.text.selfMeasured.length} excludedDisabled=${result.text.excludedDisabledCount}`,
    `  icon (EXPERIMENTAL METHOD): measured=${result.icon.measuredCount} pass=${result.icon.pass.length} fail=${result.icon.fail.length} ambiguous=${result.icon.ambiguous.length} compositeNotMeasured=${result.icon.compositeGraphics.length}`,
    `  border-only essential graphics: NOT MEASURED`,
  ];
  // MDF-1253: loud on purpose, distinct wording from the ambiguous section
  // below -- "ambiguous" already reads as "fine" to a human skimming this
  // output (Dwight's 4-sample hand-verification, all 4 artifacts), and a
  // self-measurement is a different claim entirely: not "could not resolve
  // a background", but "this number is mathematically impossible, do not
  // trust it even a little." Never scored, never allowlisted -- see
  // SELF_MEASUREMENT_RATIO_EPSILON's own comment.
  if (result.text.selfMeasured.length > 0) {
    lines.push(`  INSTRUMENT FAILURE -- self-measured text (ratio ~1, the sampler measured the glyph against ITSELF -- NOT a violation, NOT ambiguous, NEVER allowlist this):`);
    for (const r of result.text.selfMeasured) {
      lines.push(`    - role=${r.element.accessibleRole ?? '(none)'} name="${r.element.accessibleName ?? '(none)'}" ratio=${r.ratio} fg=rgb(${r.foreground.r},${r.foreground.g},${r.foreground.b}) bg=rgb(${r.dominantBackground.r},${r.dominantBackground.g},${r.dominantBackground.b})`);
    }
  }
  if (result.icon.compositeGraphics.length > 0) {
    lines.push(`  composite graphics (contains its own filled content, not a single fg/bg pair -- NOT MEASURED, not silently dropped):`);
    for (const g of result.icon.compositeGraphics) {
      lines.push(`    - role=${g.accessibleRole ?? '(none)'} name="${g.accessibleName ?? '(none)'}"`);
    }
  }
  // NAMED, same treatment as compositeGraphics above, and for the same
  // reason (god, 2026-10-21): low dominantShare means "sits on a
  // composite/glass surface, cannot resolve a single background colour" --
  // this file's own earlier header comment already said so. The ratchet
  // (contrast-ratchet.ts) deliberately never scores these into a build
  // failure any more -- 4 of 4 independently hand-verified ambiguous
  // readings this run turned out to be artifacts of the glass surface, not
  // real violations (Dwight, 2026-10-21).
  // EVERY ambiguous reading is printed, regardless of which side of its own
  // threshold the ratio falls on (god, 2026-10-21) -- an un-allowlisted
  // ambiguous reading used to be promoted to a build failure ONLY when its
  // ratio already failed (contrast-ratchet.ts's belowThreshold), so an
  // ambiguous reading whose ratio happened to pass was invisible
  // everywhere: not a violation, not text.pass (bucketed ambiguous), not in
  // recordPassNames (reads text.pass only). That is the literal mechanism
  // behind an element going from "discovered and flagged at every width" to
  // "appears nowhere" on nothing more than a colour change that pushed its
  // ratio across the threshold while dominantShare never moved -- see this
  // app's analytics.spec.ts PageHeader-description investigation. The
  // PASS/FAIL side is stated explicitly per reading, not left for a reader
  // to infer from two numbers.
  if (result.text.ambiguous.length > 0) {
    lines.push(`  ambiguous text (low dominantShare -- composite/glass surface, cannot resolve a single background colour -- NOT MEASURED, does NOT fail the build, not silently dropped):`);
    for (const r of result.text.ambiguous) {
      const side = r.ratio >= r.requiredRatio ? 'PASS' : 'FAIL';
      lines.push(`    - role=${r.element.accessibleRole ?? '(none)'} name="${r.element.accessibleName ?? '(none)'}" ratio=${r.ratio} (needs ${r.requiredRatio}) dominantShare=${r.dominantShare} -- ambiguous, ratio would ${side}`);
    }
  }
  if (result.icon.ambiguous.length > 0) {
    lines.push(`  ambiguous icon (EXPERIMENTAL METHOD, same NOT-failing treatment as ambiguous text above):`);
    for (const r of result.icon.ambiguous) {
      const side = r.ratio >= r.requiredRatio ? 'PASS' : 'FAIL';
      lines.push(`    - role=${r.element.accessibleRole ?? '(none)'} name="${r.element.accessibleName ?? '(none)'}" ratio=${r.ratio} (needs ${r.requiredRatio}) dominantShare=${r.dominantShare} -- ambiguous, ratio would ${side}`);
    }
  }
  return lines.join('\n');
}

/**
 * One-shot falsifiable check for the `.bmpl-eyebrow` / `--bmpl-accent`
 * defect (god, 2026-10-21): the sweep's ratio alone is consistent with
 * "#0ea5e9 text on a near-white background" but does not prove it -- an
 * actual rgb(14, 165, 233) reading does, and if the foreground comes back
 * as something else the whole account of this defect is wrong regardless
 * of the ratio. Reads the FIRST `.bmpl-eyebrow` match only (not every one)
 * -- this answers one specific prediction, it is not a new detection
 * mechanism and not a general-purpose instrument like `sweepContrast`.
 */
export async function measureFirstEyebrowForeground(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const el = document.querySelector('.bmpl-eyebrow');
    return el ? getComputedStyle(el).color : null;
  });
}

/**
 * Same one-shot method, pointed at a different question (god, 2026-10-21):
 * MDF-357's store-preview sweep reports TWO readings sharing the accessible
 * name "uat-vendor@bzemarketplace.com" (one outright pass, one ambiguous-
 * would-pass) at very different ratios -- which one is the hardcoded
 * `text-slate-600` line (the actual MDF-357 defect element, predicted
 * rgb(71, 85, 105)) and which is some other, token-driven instance of the
 * same text is not knowable from the ratio alone. Finds every LEAF element
 * (no children) whose trimmed text content exactly matches `text` and
 * returns each one's computed foreground colour, in DOM order.
 */
export async function measureForegroundColorsByText(page: Page, text: string): Promise<string[]> {
  return page.evaluate((target) => {
    const matches = Array.from(document.querySelectorAll('*')).filter(
      (el) => el.children.length === 0 && el.textContent?.trim() === target,
    );
    return matches.map((el) => getComputedStyle(el).color);
  }, text);
}

/**
 * Same method, pointed at the element's OWN declared background rather than
 * its foreground (god, 2026-10-21, the ONE sanctioned exception to "no new
 * instrument work" tonight -- two selectors, existing machinery). Settles
 * finding #1 (desktop header nav links reading ratio ~1.05-1.22): back-
 * solving the measured ratio against `text-blue-100` (#dbeafe) implies the
 * sampler resolved a background at or indistinguishable from pure white, not
 * `bg-belize-navy/95` -- which means the LINK ITSELF may be painting a
 * background over the header's navy locally. This reads that directly,
 * rather than inferring it from the ratio a second time.
 */
export async function measureBackgroundColorsByText(page: Page, text: string): Promise<string[]> {
  return page.evaluate((target) => {
    const matches = Array.from(document.querySelectorAll('*')).filter(
      (el) => el.children.length === 0 && el.textContent?.trim() === target,
    );
    return matches.map((el) => getComputedStyle(el).backgroundColor);
  }, text);
}

/**
 * Third and narrowest exception (god, 2026-10-21): `discoverElements` below
 * already skips any text leaf whose `getBoundingClientRect()` is under 2px
 * in either dimension (see its own `box.width < 2 || box.height < 2` guard)
 * -- a descendant of a `display:none` ancestor (e.g. inside a closed
 * `<details>`) gets an all-zero rect regardless of its own declared
 * `display`, so that guard should already have kept these two elements out
 * of the sweep entirely. They were reported in the FAIL bucket with real
 * ratios anyway. This answers which half of that contradiction is true:
 * zero box -> the existing guard is somehow being bypassed (a discovery
 * bug); non-zero box -> the element really was rendered, and the open
 * question moves to what pixel `clusterAt` sampled there, not whether the
 * element existed. Same leaf-selection rule as `discoverElements` and the
 * two colour prints above, so this measures the identical node.
 */
export async function measureBoxSizeByText(page: Page, text: string): Promise<Array<{ width: number; height: number }>> {
  return page.evaluate((target) => {
    const matches = Array.from(document.querySelectorAll('*')).filter(
      (el) => el.children.length === 0 && el.textContent?.trim() === target,
    );
    return matches.map((el) => {
      const box = el.getBoundingClientRect();
      return { width: box.width, height: box.height };
    });
  }, text);
}
