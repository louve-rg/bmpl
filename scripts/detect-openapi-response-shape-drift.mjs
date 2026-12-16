#!/usr/bin/env node
/**
 * detect-openapi-response-shape-drift (MDF-757) — does a documented 200/201
 * response's declared TOP-LEVEL keys still match what the code actually
 * returns?
 *
 * EVERY OTHER CHECKER UNDER docs/openapi/ (detect-{marketplace,shipping,
 * account,terminal}-openapi-route-drift.mjs) answers "does this route
 * exist in both places?" — none of them read a response body at all, and
 * every one says so explicitly in its own header. That is a real, named gap:
 * "Repo drift checks" is a REQUIRED CI check, and PR #1127 changed six
 * response SHAPES (admin/vendor analytics + settlements) while every one of
 * those route-presence checks stayed green, because none of them were ever
 * asked the question. This script is the first one that is.
 *
 *   node scripts/detect-openapi-response-shape-drift.mjs
 *   node scripts/detect-openapi-response-shape-drift.mjs --json
 *
 * Read-only: it never edits a spec or a controller, and never runs git.
 *
 * ============================= HONEST SCOPE =============================
 *
 * WHAT THIS CHECKS: for every `"200"`/`"201"` response, in every path+method
 * operation, in every docs/openapi/*.yaml file, THAT DECLARES ITS SHAPE AS
 * ONE OF:
 *   (a) `schema: { $ref: '#/components/schemas/Name' }`                — object
 *   (b) `schema: { type: array, items: { $ref: '#/.../Name' } }`       — array
 *   (c) `schema: { type: object, properties: { ... } }` (no $ref)      — object
 *   (d) `schema: { type: array, items: { type: object, properties: {...} } }` — array
 * — it resolves `Name`'s (or the inline schema's) declared `properties:`
 * keys, resolves the matching real route in apps/api/src, and — ONLY when
 * that route's handler is a PURE SINGLE-STATEMENT PASSTHROUGH
 * (`methodName(...) { return this.<prop>.<serviceMethod>(...); }`) to a
 * service method whose own top-level `return`(s) resolve — through any
 * number of PURE TAIL DELEGATIONS for free (MDF-1767: a same-class method
 * whose ENTIRE body is one `return this.<nextMethod>(...)` and nothing else
 * contributes no shape of its own, so it IS that next method for shape
 * purposes — `ReviewsService.create` ending in `return this.getById(...)`,
 * which itself ends in `return this.serialize(...)`, is two such relays,
 * chased transparently), plus MAX_EXTRA_HOPS (today: 1) further bare
 * `this.<method>(...)` calls on that SAME class that DO add shape (a `.map()`
 * wrap, or landing on a literal) — to a literal object (`return { a, b, c }`)
 * or an array of one (`rows.map((r) => ({ a, b, c }))`, or
 * `rows.map((r) => this.serialize(r))` if `serialize`'s own return is itself
 * a literal), unwrapping one top-level `Promise.all(...)` around that `.map()`
 * first if present (MDF-1767: `Promise.all(rows.map(...))` is still exactly
 * an array-of-one-literal shape, just awaited explicitly; the `Promise.all`
 * wrapper itself carries no shape information to lose) — compares the two
 * TOP-LEVEL key sets. MDF-1749 added the one extra hop: the checker
 * originally stopped at the FIRST call a service method's return made to
 * another method, which is exactly how 22 real documentation defects
 * (`GET /shipping/hubs` missing `hours`, three `/shipping/provider/profile`
 * routes documenting a field — `activeMembers` — they never return while
 * omitting one — `createdAt` — they always do, and 18 more) sat invisible to
 * this REQUIRED check for as long as the gap existed. MDF-1767 then found
 * that a CHAIN of such calls — each one individually a pure relay, adding
 * no shape of its own — was still spending the same one-hop budget per link,
 * so two relays in a row (one hop too many) stayed UNCHECKABLE for no
 * reason tied to the actual risk the cap exists to bound; see the tail-
 * delegation functions' own comments for why that chain is free while
 * MAX_EXTRA_HOPS itself is not raised. The hop count for anything that DOES
 * add shape is still capped on purpose, not raised further just because it
 * would catch more: see MAX_EXTRA_HOPS's own comment. Nothing deeper than
 * top-level keys either way: a property's own type, required-ness, or
 * nested shape is out of scope, by your own instruction (top-level keys
 * only, if full comparison is not tractable — it is not, see below).
 *
 * MDF-1767 ALSO widened what counts as "a literal object" once a shape has
 * been reached, for a top-level SPREAD inside the `{ ... }` itself — the one
 * case this script previously always refused outright, "its contributed keys
 * cannot be named statically". Two narrow shapes are now read, and nothing
 * else is attempted:
 *   - `...this.<method>(...)`, the WHOLE spread expression and nothing more
 *     — a private helper returning the response's own base shape, spread in
 *     ahead of the literal's own extra keys (`return { ...this.xShape(p),
 *     extra }`). Resolved with the SAME hop-budgeted machinery a bare
 *     `this.<method>()` return already uses; a spread of a call still has to
 *     be interpreted, so it is not free just because it is a spread.
 *   - `...(<cond> ? { k: v } : {})`, the optional-field idiom — a ternary
 *     between two object-literal branches where exactly one is completely
 *     empty. `<cond>` is never interpreted; only one branch can ever run,
 *     but the key is read off whichever side names it. A DELIBERATE CHOICE,
 *     stated here because it was asked for explicitly: a conditionally
 *     present key is counted as PART OF the shape, not excluded and not
 *     specially marked. Reasoning — this script already treats
 *     required-ness as out of scope (previous paragraph): a key that is
 *     SOMETIMES absent at runtime is a runtime variant of the exact same
 *     "not always required" fact a plain optional spec property already
 *     represents, and `properties:` in OpenAPI lists a key's NAME whether or
 *     not it is in `required:`. Treating a conditional key as present is
 *     consistent with ignoring required-ness everywhere else in this file,
 *     not an exception to it. Any other spread shape — a spread of a plain
 *     variable, a spread of a call on something other than `this`, a
 *     ternary where NEITHER or BOTH branches have keys — is still refused
 *     exactly as before; this is not a general spread evaluator.
 *
 * MDF-1767 ALSO fixed a real bug in how a `.map()` callback's BLOCK body
 * (`.map((r) => { const x = ...; return { ... }; })`, as opposed to the
 * parenthesized object-literal form, `.map((r) => ({ ... }))`) was read: a
 * bare `{` right after `=>` is ALWAYS a block in real JS — never an object
 * literal, that ambiguity being exactly why the parenthesized form exists —
 * but before this, both shapes fell into the same "starts with `{`" check,
 * so a block's own preceding statements (a `const` line, say) were misread
 * as object-literal MEMBERS and rejected as "a non-simple property", not
 * because anyone meant to refuse the whole shape, just because nothing told
 * the two apart. A block with exactly one top-level `return` is now read the
 * same way a method's own preceding statements already are everywhere else
 * in this file: they don't change the shape, so only the return's own
 * expression is classified. A block with zero or more-than-one top-level
 * return stays UNCHECKABLE, with its own named reason, rather than guessing
 * which one is "the" shape.
 *
 * MDF-1767 ALSO fixed a real, live bug in the SPEC-side schema index
 * (`buildSchemasIndex`) that this widening exposed, not introduced: a named
 * schema combining `allOf: [{ $ref: Base }]` with its OWN sibling
 * `properties:` (e.g. `ProviderAffiliation: { allOf: [{ $ref: Affiliation
 * }], properties: { driver: { type: object, ... } } }`) has no `type:
 * object` line of its own, so the index's search fell through to the FIRST
 * `type: object` line found ANYWHERE in the schema's body — here, the
 * NESTED one belonging to `driver`'s own inline sub-schema — and treated
 * that as proof the whole thing was a resolvable object, extracting only
 * `driver` (the sibling block's one key) while the allOf-referenced base
 * schema's real fields were silently never read at all. This was invisible
 * as long as the CODE side was also unresolvable (nothing to compare against
 * yet) — the moment this PR's handler-side widening could finally see far
 * enough to compare, it surfaced as 5 of 8 new MISMATCHes, all comparing a
 * real, full key set against a false, partial one. This is a correctness fix
 * to that EXISTING "needs a literal `type: object` line" rule — which this
 * file already intended to refuse an allOf composition outright, see
 * buildSchemasIndex's own comment — not a widening of allOf support itself,
 * which MDF-1768 (below) later did.
 *
 * NOT RESOLVED, DELIBERATELY, BY MDF-1767 (each stays UNCHECKABLE, with a
 * reason, rather than being forced): a bare-variable return (e.g.
 * `return items;`) even when the variable carries an explicit TS type
 * annotation naming its shape — resolving that safely would mean parsing TS
 * type-literal syntax (optional `?:` markers, unions, nested object types),
 * a materially different and larger parsing job than the object/array-
 * literal parsing this script already does, for a small fraction of the
 * UNCHECKABLE total; and a route whose handler proxies to a method on a
 * constructor-injected service OTHER than the controller's own
 * `this.<prop>.<serviceMethod>` — resolving that means following the
 * injected type into a different file and repeating the same resolution
 * there, which multiplies the surface this script has to trust being
 * right. Both were named and measured, not silently skipped — see the
 * MDF-1767 PR description for the counts.
 *
 * MDF-1768 fixed the two spec-SIDE limits left over once MDF-1767 had
 * widened the handler side as far as it reasonably could — both found by
 * Angela while writing MDF-1765 batch 1, and both deliberately left
 * unfixed at the time because this card was not yet open:
 *   - `extractPropertiesKeys` anchored `properties:` to the START of its
 *     own line. True for every block-style schema and operation this file
 *     had read until now, but never true for an inline (non-$ref) schema
 *     whose `properties:` sits mid-line — either because the WHOLE
 *     operation is written in flow style (every route in
 *     docs/openapi/marketplace.yaml is), or because just one response's
 *     own `schema:` value is flow-valued inside an otherwise block-style
 *     operation (`docs/openapi/account.yaml`'s `DELETE /me`, `schema: {
 *     type: object, properties: { ok: { type: boolean } } }` on one line,
 *     is exactly this second case). A flow-style value is necessarily
 *     itself written in flow — YAML cannot open an indented block inside
 *     one physical/logical line — so the fix only ever needed to add the
 *     brace form, never duplicate the indented-block form already handled.
 *   - `buildSchemasIndex` refused EVERY direct-child `allOf:` schema
 *     outright, regardless of whether it could actually be resolved safely.
 *     `AdminReviewRow` (`allOf: [{ $ref: Review }]` plus its OWN sibling
 *     `properties:`) and the more common shape in this repo —
 *     `TerminalInviteWithDelivery`, `TerminalCompanyDetail`, and others —
 *     where the SECOND allOf member itself carries `type: object` plus
 *     `properties:` — both now resolve to the UNION of every member's
 *     keys: each `$ref` member recursively resolved the same way (through
 *     as many allOf links as a given schema actually chains), each inline
 *     member's own `properties:`, and the schema's own sibling
 *     `properties:` if any. If ANY `$ref` member fails to resolve as an
 *     object, the WHOLE schema stays UNCHECKABLE — a partial union would
 *     compare the code against a confidently wrong, truncated key set,
 *     which is worse than admitting it could not be read; see
 *     `buildSchemasIndex`'s own comment for why this is the stated
 *     boundary, not a convenience.
 * A bug in the first draft of the allOf fix is also worth naming here, not
 * just in the PR body: resolving which allOf member is a `$ref` by
 * searching its whole text for `$ref:` ANYWHERE — rather than only at that
 * member's own top level — wrongly treated a $ref belonging to one of a
 * member's OWN properties (`OwnProductListItem`'s extension member has
 * `stock: { $ref: OwnProductStock }` — `stock` is a property name, not a
 * spread) as the member's own base reference, and silently unioned in the
 * WRONG schema's fields three routes over. Caught before this ever shipped
 * by diffing every newly-resolved route against the pre-fix baseline, not
 * by trusting the aggregate count; see `memberDirectRef`'s own comment.
 *
 * WHAT THIS DELIBERATELY DOES NOT CHECK, AND WHY:
 *   - Free-text shape descriptions, e.g. marketplace.yaml's
 *     `/admin/analytics/overview` writes its shape as PROSE inside
 *     `description: "{ gmvMinor, paidOrders, ... }"`, not a real `schema:`.
 *     This is, concretely, the #1127 example you named. I chose not to
 *     parse prose: a hand-rolled parser for "text that merely LOOKS like an
 *     object" over free-form English is exactly the kind of false precision
 *     this repo's other checkers refuse to offer (see e.g. the
 *     UNPARSEABLE-ROUTE convention — never silently guess). The honest fix
 *     for THAT gap is to give those specific responses a real `schema:`
 *     block, which would then make them checkable by this script with no
 *     further work — a documentation change, not a parser improvement. I
 *     did not make that change myself: it touches response bodies I was
 *     not asked to rewrite, on a card scoped to writing the checker. A
 *     response in this state is still recorded as UNCHECKABLE, with the
 *     reason naming the prose/no-schema cause — never dropped before
 *     anything counts it, same as every other UNCHECKABLE cause below.
 *   - `oneOf`/`anyOf`/`allOf` responses, or a YAML block sequence (`- `) in
 *     a response schema — these express a genuine multi-shape contract a
 *     flat key-set comparison cannot represent honestly. Reported as
 *     UNCHECKABLE, not guessed at.
 *   - Any response whose handler is not a pure one-hop passthrough: a
 *     controller method that builds its own response object, composes two
 *     service calls, or whose service method's return — after following at
 *     most MAX_EXTRA_HOPS further bare `this.<method>(...)` calls on that
 *     same class — is still anything other than a literal object or
 *     `.map()` of one (a spread, a ternary, a call that is not bare `this.
 *     method(...)`, a call past the hop budget, a class instance) is
 *     UNCHECKABLE. This IS most of the surface — see the measured counts
 *     below — because most handlers in this codebase are not that simple.
 *     A narrower, correct check on a real subset beats a parser that
 *     silently assumes shapes it never actually read.
 *   - Property TYPES, nesting, optionality, non-2xx responses, request
 *     bodies, and every other OpenAPI field — key NAMES only.
 *
 * UNCHECKABLE is reported and counted, never folded into OK or DRIFT — a
 * checker that passes a route it never actually inspected is worse than one
 * that admits it did not look (same principle as this family's own
 * UNPARSEABLE-ROUTE/UNKNOWN exit code 2 elsewhere).
 *
 * WIRED INTO CI as the "OpenAPI response shape drift" job in
 * .github/workflows/ci.yml, and REQUIRED in GitHub branch protection on
 * main — confirmed via `gh api repos/louve-rg/bmpl/branches/main/protection`
 * (2026-12-14), which lists it among main's required status checks. A real
 * mismatch here fails the merge gate like any other required check.
 *
 * Exit codes:
 *   0  OK      zero MISMATCH among everything this script could check
 *   1  DRIFT   at least one checkable response's top-level keys disagree
 *              between the spec and the code
 *   2  UNKNOWN  a spec file or apps/api/src could not be read/walked at all
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const asJson = args.includes('--json');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC_DIR = path.join(REPO_ROOT, 'docs/openapi');
const SEARCH_ROOT = path.join(REPO_ROOT, 'apps/api/src');
const SKIP_DIRS = new Set(['node_modules', '.turbo', 'dist', '.git']);
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function rel(p) {
  return path.relative(REPO_ROOT, p).replace(/\\/g, '/');
}

// ----------------------------------------------------------------- generic

/** Index of the character matching `str[openIdx]` (one of `{[(`), skipping
 *  over quoted/template string content (with backslash escapes). -1 if the
 *  string ends unbalanced. */
function findMatchingClose(str, openIdx) {
  const pairs = { '{': '}', '[': ']', '(': ')' };
  const open = str[openIdx];
  const close = pairs[open];
  if (!close) return -1;
  let depth = 0;
  let i = openIdx;
  let quote = null;
  for (; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits `str` on top-level commas only (depth 0 across `{[(`, never inside
 *  a quote). */
function splitTopLevel(str) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** The key name of one top-level object-literal / flow-mapping segment, e.g.
 *  `productId` -> 'productId', `series: [...]` -> 'series'. Returns null for
 *  anything not a simple `key` or `key: value` pair (a spread, a computed or
 *  method-shorthand property, anything we cannot name with confidence). */
function keyOf(segment) {
  const s = segment.trim();
  if (s.startsWith('...')) return null; // spread — unnameable, caller must bail
  const colon = (() => {
    // first top-level ':' — reuse splitTopLevel's depth tracking by scanning directly
    let depth = 0;
    let quote = null;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (quote) {
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '{' || ch === '[' || ch === '(') depth += 1;
      else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
      else if (ch === ':' && depth === 0) return i;
    }
    return -1;
  })();
  const name = colon === -1 ? s : s.slice(0, colon).trim();
  if (!IDENT_RE.test(name)) return null;
  return name;
}

function walkTsFiles(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function toOpenApiPath(prefix, subpath) {
  const p = (prefix ?? '').replace(/^\/+|\/+$/g, '');
  const s = (subpath ?? '').replace(/^\/+|\/+$/g, '');
  const combined = [p, s].filter((x) => x.length > 0).join('/');
  return '/' + combined.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

// ------------------------------------------------------------- spec side

function listSpecFiles() {
  let names;
  try {
    names = readdirSync(SPEC_DIR).filter((f) => f.endsWith('.yaml'));
  } catch {
    return null;
  }
  return names.map((f) => path.join(SPEC_DIR, f));
}

/** Every `  /path:` -> `    method:` operation in one spec file, with the
 *  raw line range of that operation's body (flow, one line; or block,
 *  several), so the caller can look for its own `responses:` within it. */
function parseOperations(lines) {
  const ops = [];
  const pathKeyRe = /^ {2}(\/\S*):\s*$/;
  const methodKeyRe = /^( {4})(get|post|put|patch|delete):(.*)$/;
  let currentPath = null;
  for (let i = 0; i < lines.length; i += 1) {
    const pathMatch = pathKeyRe.exec(lines[i]);
    if (pathMatch) {
      currentPath = pathMatch[1];
      continue;
    }
    if (!currentPath) continue;
    const m = methodKeyRe.exec(lines[i]);
    if (!m) continue;
    const [, indent, method, rest] = m;
    const flow = rest.trim().length > 0;
    let end = i;
    if (!flow) {
      // block style: everything more indented than the method key, until a
      // line at or below its own indent (the next operation or path key)
      let j = i + 1;
      while (j < lines.length) {
        const line = lines[j];
        if (line.trim().length === 0) {
          j += 1;
          continue;
        }
        const lineIndent = line.match(/^ */)[0].length;
        if (lineIndent <= indent.length) break;
        j += 1;
      }
      end = j - 1;
    }
    ops.push({ method: method.toUpperCase(), path: currentPath, startLine: i, endLine: end, flow });
  }
  return ops;
}

/** Given text that starts at (or before) a "200"/"201" key's own flow-style
 *  value (`"200": { ... }`), finds that value and brace-matches it.
 *  Newline-agnostic: findMatchingClose only tracks braces/quotes, never line
 *  breaks, so a flow value spanning more than one physical line (legal
 *  YAML, just rare here) is handled the same way as one that is not. Shared
 *  by every place a 200/201's flow value needs extracting (MDF-1773): a
 *  fully-flow operation, a flow-valued `responses:` inside an otherwise
 *  block operation, and a flow-valued individual response code inside an
 *  otherwise block `responses:`. */
function extractFlowResponseCode(text) {
  for (const code of ['"200"', '"201"']) {
    const codeIdx = text.indexOf(code + ':');
    if (codeIdx === -1) continue;
    const valueBraceStart = text.indexOf('{', codeIdx);
    if (valueBraceStart === -1) continue;
    const valueBraceEnd = findMatchingClose(text, valueBraceStart);
    if (valueBraceEnd === -1) continue;
    return text.slice(valueBraceStart + 1, valueBraceEnd);
  }
  return null;
}

/** Extract the raw lines of the "200" or "201" response sub-block within one
 *  operation's own line range. Handles a flow one-liner (the whole operation
 *  is `method: { ... }` on a single line), a block-style `responses:` ->
 *  `"200":` -> ... nested structure, and (MDF-1773) the two ways those
 *  styles mix within an otherwise block-style operation: a `responses:` key
 *  given a fully flow-style value, and an individual "200"/"201" key given a
 *  flow-style value on its own line. YAML allows mixing block and flow per
 *  key freely, and this repo's authors do, routinely — the original parser
 *  assumed one style held uniformly at each level, so either mix made the
 *  response vanish ENTIRELY (not UNCHECKABLE, just absent, with zero trace
 *  in a REQUIRED check) instead of being read. Confirmed on main before this
 *  fix: 49 of 596 real 200/201 responses were silently invisible this way,
 *  including routes with a fully resolvable schema (e.g. POST /checkout's
 *  201, `$ref: '#/components/schemas/Order'`) that this gate had never once
 *  examined. */
function extractResponseBlock(lines, op) {
  if (op.flow) {
    const line = lines[op.startLine];
    const colonIdx = line.indexOf(':');
    const rest = line.slice(colonIdx + 1);
    const respIdx = rest.indexOf('responses:');
    if (respIdx === -1) return null;
    const braceStart = rest.indexOf('{', respIdx);
    if (braceStart === -1) return null;
    const braceEnd = findMatchingClose(rest, braceStart);
    if (braceEnd === -1) return null;
    const responsesText = rest.slice(braceStart + 1, braceEnd);
    const found = extractFlowResponseCode(responsesText);
    return found === null ? null : { joined: found, rawLines: null };
  }
  // block style
  const opLines = lines.slice(op.startLine, op.endLine + 1);
  const respRe = /^(\s*)responses:\s*$/;
  const respFlowRe = /^\s*responses:\s*\{/;
  let respIdx = -1;
  let respIndent = 0;
  for (let i = 0; i < opLines.length; i += 1) {
    const m = respRe.exec(opLines[i]);
    if (m) {
      respIdx = i;
      respIndent = m[1].length;
      break;
    }
    if (respFlowRe.test(opLines[i])) {
      const found = extractFlowResponseCode(opLines.slice(i).join('\n'));
      return found === null ? null : { joined: found, rawLines: null };
    }
  }
  if (respIdx === -1) return null;
  for (const code of ['"200"', "'200'", '"201"', "'201'"]) {
    const codeRe = new RegExp(`^\\s{${respIndent + 2}}${code.replace(/'/g, "['\"]")}:\\s*$`);
    const codeFlowRe = new RegExp(`^\\s{${respIndent + 2}}${code.replace(/'/g, "['\"]")}:\\s*\\{`);
    for (let i = respIdx + 1; i < opLines.length; i += 1) {
      if (codeRe.test(opLines[i])) {
        const codeIndent = respIndent + 2;
        let j = i + 1;
        while (j < opLines.length) {
          const line = opLines[j];
          if (line.trim().length === 0) {
            j += 1;
            continue;
          }
          const lineIndent = line.match(/^ */)[0].length;
          if (lineIndent <= codeIndent) break;
          j += 1;
        }
        return { joined: opLines.slice(i + 1, j).join('\n'), rawLines: opLines.slice(i + 1, j) };
      }
      if (codeFlowRe.test(opLines[i])) {
        const found = extractFlowResponseCode(opLines.slice(i).join('\n'));
        return found === null ? null : { joined: found, rawLines: null };
      }
    }
  }
  return null;
}

/** Extracts the property-name list of a `properties:` key, wherever it is
 *  found in `blockLines` — same-line flow mapping (`properties: { a, b }`)
 *  or a multi-line indented block (one property per line, each possibly
 *  flow-valued). Returns null if no `properties:` key is found at all. */
function extractPropertiesKeys(blockLines) {
  if (!blockLines) return null;
  const propRe = /^(\s*)properties:(.*)$/;
  for (let i = 0; i < blockLines.length; i += 1) {
    const m = propRe.exec(blockLines[i]);
    if (!m) continue;
    const [, indent, rest] = m;
    if (rest.trim().length > 0) {
      const braceStart = rest.indexOf('{');
      if (braceStart === -1) return null;
      const braceEnd = findMatchingClose(rest, braceStart);
      if (braceEnd === -1) return null;
      const inner = rest.slice(braceStart + 1, braceEnd);
      const keys = splitTopLevel(inner).map(keyOf);
      return keys.every((k) => k !== null) ? keys : null;
    }
    const childIndent = indent.length + 2;
    const keys = [];
    for (let j = i + 1; j < blockLines.length; j += 1) {
      const line = blockLines[j];
      if (line.trim().length === 0) continue;
      const lineIndent = line.match(/^ */)[0].length;
      if (lineIndent <= indent.length) break;
      if (lineIndent !== childIndent) continue; // a deeper nested field — not our concern
      const keyMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*):/.exec(line);
      if (keyMatch) keys.push(keyMatch[1]);
    }
    return keys.length > 0 ? keys : null;
  }
  // MDF-1768: the loop above anchors `properties:` to the START of its own
  // line — true for every block-style schema/response this file read until
  // now, but never true for a FLOW-style route (every operation in
  // docs/openapi/marketplace.yaml is written as one flow mapping per
  // method), where an inline (non-$ref) schema's `properties:` sits mid-
  // line, e.g. `schema: { type: object, properties: { a: ..., b: ... } } }`.
  // Confirmed live: GET /vendor/products/{productId}/variants (line 1669)
  // declares its shape exactly this way and was UNCHECKABLE ("no $ref and
  // no inline properties: found") purely because of this anchor, not
  // because the shape was actually unreadable. A flow-style value is
  // necessarily itself written in flow — YAML cannot open an indented block
  // inside one physical/logical line — so this fallback only ever needs the
  // brace form; the indented-block form is already owned by the loop above,
  // and this never fires for it (that loop returns before falling through
  // whenever it finds a `properties:` key at all, flow or block).
  const joined = blockLines.join('\n');
  const idx = joined.indexOf('properties:');
  if (idx === -1) return null;
  const after = joined.slice(idx + 'properties:'.length);
  const trimmed = after.replace(/^\s+/, '');
  if (!trimmed.startsWith('{')) return null; // mid-line but not flow-valued — not a shape we can read
  const braceStart = idx + 'properties:'.length + (after.length - trimmed.length);
  const braceEnd = findMatchingClose(joined, braceStart);
  if (braceEnd === -1) return null;
  const inner = joined.slice(braceStart + 1, braceEnd);
  const keys = splitTopLevel(inner).map(keyOf);
  return keys.every((k) => k !== null) && keys.length > 0 ? keys : null;
}

/** Finds a key at EXACTLY `indent` spaces in `body` — a direct child of
 *  whatever schema/member body this is, never a key nested deeper inside
 *  some other direct child's own value. Returns null if absent, else
 *  `{ startLine, endLine, flow, rest }`: for a flow value (`key: { ... }`
 *  or `key: [ ... ]` on the same line) `flow` is true and `rest` is that
 *  trimmed inline text; for a block value, `flow` is false and the value's
 *  own lines are `body.slice(startLine + 1, endLine)`. */
function findDirectChildKey(body, indent, keyName) {
  const re = new RegExp(`^ {${indent}}${keyName}:(.*)$`);
  for (let i = 0; i < body.length; i += 1) {
    const m = re.exec(body[i]);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest.length > 0) return { startLine: i, endLine: i + 1, flow: true, rest };
    let j = i + 1;
    while (j < body.length) {
      const l = body[j];
      if (l.trim().length === 0) {
        j += 1;
        continue;
      }
      const li = l.match(/^ */)[0].length;
      if (li <= indent) break;
      j += 1;
    }
    return { startLine: i, endLine: j, flow: false, rest: '' };
  }
  return null;
}

/** Splits a direct-child `allOf:`'s own value (as found by
 *  findDirectChildKey) into one line-array per member, each re-indented so
 *  `extractPropertiesKeys`/a `$ref` regex can read it exactly as if it were
 *  a schema body of its own: a flow value (`allOf: [ { $ref: ... }, { ... }
 *  ]`, this repo's more common form for a simple base+nothing composition)
 *  splits on top-level commas inside the brackets, one member per flow
 *  mapping, each handed back as a single-line array; a block value
 *  (`allOf:` / `  - $ref: ...` / `  - type: object` / `    properties:
 *  ...`, used wherever the extension member itself needs multiple lines)
 *  splits on `- ` list items at the value's own indent, re-indenting each
 *  item's first line to match its own continuation lines so the member
 *  reads as one consistent body. */
function splitAllOfMembers(allOfInfo) {
  if (allOfInfo.flow) {
    const rest = allOfInfo.rest;
    if (!rest.startsWith('[')) return [];
    const bracketEnd = findMatchingClose(rest, 0);
    if (bracketEnd === -1) return [];
    const inner = rest.slice(1, bracketEnd);
    return splitTopLevel(inner).map((m) => [m]);
  }
  const valueLines = allOfInfo.value;
  const seqIndent = allOfInfo.seqIndent;
  const members = [];
  let i = 0;
  while (i < valueLines.length) {
    const line = valueLines[i];
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }
    const lineIndent = line.match(/^ */)[0].length;
    if (lineIndent !== seqIndent || line.slice(lineIndent, lineIndent + 2) !== '- ') {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < valueLines.length) {
      const l = valueLines[j];
      if (l.trim().length === 0) {
        j += 1;
        continue;
      }
      const li = l.match(/^ */)[0].length;
      if (li <= seqIndent) break;
      j += 1;
    }
    const firstLineContent = line.slice(lineIndent + 2);
    const memberLines = [' '.repeat(lineIndent + 2) + firstLineContent, ...valueLines.slice(i + 1, j)];
    members.push(memberLines);
    i = j;
  }
  return members;
}

/** Whether `memberLines` (one allOf member, as `splitAllOfMembers` hands it
 *  back) IS a `$ref` to another schema -- its OWN direct value, never a
 *  `$ref` belonging to one of ITS OWN properties one level deeper (e.g. the
 *  extension member `{ type: object, properties: { stock: { $ref:
 *  OwnProductStock } } }` has a `$ref` in its text, but the MEMBER itself is
 *  not a ref — `stock` is, and `stock` is a single property name, not a
 *  spread-in of OwnProductStock's own fields). An unanchored search for
 *  `$ref:` anywhere in the member's text would wrongly treat `stock`'s
 *  nested ref as the whole member's base reference and union in
 *  OwnProductStock's fields at the TOP level — caught before this ever
 *  shipped by diffing against the baseline (see PR body) and tracing
 *  `GET /vendor/products`'s false `[available, unlimited]` mismatch back to
 *  exactly this. Returns the referenced schema name, or null. */
function memberDirectRef(memberLines) {
  const first = memberLines[0];
  const firstIndent = first.match(/^ */)[0].length;
  const firstTrimmed = first.trim();
  if (firstTrimmed.startsWith('{')) {
    const braceEnd = findMatchingClose(firstTrimmed, 0);
    if (braceEnd === -1) return null;
    const inner = firstTrimmed.slice(1, braceEnd);
    for (const seg of splitTopLevel(inner)) {
      const rm = /^\$ref:\s*["']#\/components\/schemas\/(\w+)["']/.exec(seg.trim());
      if (rm) return rm[1];
    }
    return null;
  }
  for (const line of memberLines) {
    if (line.trim().length === 0) continue;
    const lineIndent = line.match(/^ */)[0].length;
    if (lineIndent !== firstIndent) continue; // a deeper nested property's own $ref — not this member's
    const rm = /^\$ref:\s*["']#\/components\/schemas\/(\w+)["']/.exec(line.trim());
    if (rm) return rm[1];
  }
  return null;
}

/** `components.schemas.<Name>` -> { isObject, keys } for every schema this
 *  spec file declares, built once per file. */
function buildSchemasIndex(lines) {
  const raw = new Map(); // name -> { body, directChildIndent }
  const componentsIdx = lines.findIndex((l) => /^components:\s*$/.test(l));
  if (componentsIdx === -1) return new Map();
  const schemasRe = /^(\s*)schemas:\s*$/;
  let schemasIdx = -1;
  let schemasIndent = 0;
  for (let i = componentsIdx + 1; i < lines.length; i += 1) {
    const m = schemasRe.exec(lines[i]);
    if (m) {
      schemasIdx = i;
      schemasIndent = m[1].length;
      break;
    }
    if (/^\S/.test(lines[i])) break; // left components: entirely
  }
  if (schemasIdx === -1) return new Map();
  const nameIndent = schemasIndent + 2;
  const nameRe = new RegExp(`^ {${nameIndent}}([A-Za-z_][A-Za-z0-9_]*):\\s*$`);
  let i = schemasIdx + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }
    const lineIndent = line.match(/^ */)[0].length;
    if (lineIndent <= schemasIndent) break; // end of schemas:
    const m = nameRe.exec(line);
    if (!m) {
      i += 1;
      continue;
    }
    const name = m[1];
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j];
      if (l.trim().length === 0) {
        j += 1;
        continue;
      }
      const li = l.match(/^ */)[0].length;
      if (li <= nameIndent) break;
      j += 1;
    }
    raw.set(name, { body: lines.slice(i + 1, j), directChildIndent: nameIndent + 2 });
    i = j;
  }

  const resolved = new Map();

  // MDF-1768: a named schema composed as `allOf: [{ $ref: Base }]` plus its
  // OWN sibling `properties:` (`AdminReviewRow`, same shape as
  // ProviderAffiliation/ProviderProfileDirectory before it) — or as `allOf:`
  // with the EXTENSION member itself carrying `type: object`/`properties:`
  // (`TerminalInviteWithDelivery`, `TerminalCompanyDetail`,
  // `RouteScheduleExceptionWriteResult`, the more common form in this repo)
  // — now resolves to the UNION of every member's keys (each `$ref` member
  // recursively resolved the same way, through as many allOf links as the
  // spec actually chains; each inline member's own `properties:`; and the
  // schema's own sibling `properties:`, if any, found at EXACTLY this
  // schema's direct-child indent so it can never be confused with a
  // `properties:` nested one level deeper inside an allOf member). Per the
  // explicit boundary this was built to: a partial union is worse than no
  // resolution at all, because it would compare the code against a
  // confidently wrong, truncated key set — so if ANY `$ref` member fails to
  // resolve as an object (not found, itself unresolvable, a cycle), the
  // WHOLE schema stays UNCHECKABLE, never a partial union. This replaces
  // the MDF-1767 correctness fix immediately below (kept for the
  // no-own-type-line case, which still matters: a BARE allOf member with no
  // recognizable $ref or properties contributes nothing to the union,
  // exactly as it should, rather than being misread as the schema's own
  // type marker).
  function resolveSchema(name, resolving) {
    if (resolved.has(name)) return resolved.get(name);
    if (resolving.has(name)) {
      // a cycle — never actually seen in this repo's specs, but a confident
      // wrong answer here is worse than an honest refusal, same reasoning
      // as every other failure in this function.
      const r = { isObject: false, keys: null };
      resolved.set(name, r);
      return r;
    }
    const info = raw.get(name);
    if (!info) {
      const r = { isObject: false, keys: null };
      resolved.set(name, r);
      return r;
    }
    const { body, directChildIndent } = info;
    const allOfKey = findDirectChildKey(body, directChildIndent, 'allOf');
    if (!allOfKey) {
      // MDF-1767: the `type:` line must be a DIRECT CHILD of the schema name
      // (the same indent as that schema's own `properties:`/`description:`
      // would be) — not just the first `type:` line found anywhere in the
      // body. Before this, a schema with no own type: line (the allOf case,
      // now handled in the branch below) fell through to the first
      // `type: object` found at ANY depth and silently extracted only that
      // nested property's keys. Confirmed as a real, live bug: it surfaced
      // as 5 of 8 new MISMATCHes the moment the handler side of PR #1282
      // could finally see far enough to compare against it.
      const typeKey = findDirectChildKey(body, directChildIndent, 'type');
      const isObject = !!typeKey && typeKey.flow && typeKey.rest === 'object';
      const keys = isObject ? extractPropertiesKeys(body) : null;
      const r = { isObject, keys };
      resolved.set(name, r);
      return r;
    }
    resolving.add(name);
    const allOfInfo = allOfKey.flow
      ? { flow: true, rest: allOfKey.rest }
      : { flow: false, value: body.slice(allOfKey.startLine + 1, allOfKey.endLine), seqIndent: directChildIndent + 2 };
    const members = splitAllOfMembers(allOfInfo);
    const unionKeys = [];
    const seen = new Set();
    let ok = members.length > 0;
    for (const memberLines of members) {
      const refName = memberDirectRef(memberLines);
      if (refName) {
        const refResolved = resolveSchema(refName, resolving);
        if (!refResolved.isObject || !refResolved.keys) {
          ok = false;
          break;
        }
        for (const k of refResolved.keys) {
          if (!seen.has(k)) {
            seen.add(k);
            unionKeys.push(k);
          }
        }
      }
      const memberProps = extractPropertiesKeys(memberLines);
      if (memberProps) {
        for (const k of memberProps) {
          if (!seen.has(k)) {
            seen.add(k);
            unionKeys.push(k);
          }
        }
      }
    }
    if (ok) {
      // the schema's OWN sibling `properties:`, outside the allOf entirely —
      // found at exactly directChildIndent, so this can never pick up a
      // `properties:` that actually belongs to one of the allOf members
      // above (always nested at least one level deeper).
      const siblingKey = findDirectChildKey(body, directChildIndent, 'properties');
      if (siblingKey) {
        const siblingProps = extractPropertiesKeys(body.slice(siblingKey.startLine));
        if (siblingProps) {
          for (const k of siblingProps) {
            if (!seen.has(k)) {
              seen.add(k);
              unionKeys.push(k);
            }
          }
        }
      }
    }
    resolving.delete(name);
    const r = ok && unionKeys.length > 0 ? { isObject: true, keys: unionKeys } : { isObject: false, keys: null };
    resolved.set(name, r);
    return r;
  }

  for (const name of raw.keys()) resolveSchema(name, new Set());
  return resolved;
}

/** Given one response's raw lines/joined text, resolve its declared shape:
 *  { kind: 'OBJECT'|'ARRAY', keys } or { kind: 'UNCHECKABLE', reason }. */
function resolveSpecShape(block, schemasIndex) {
  const joined = block.joined;
  if (/\boneOf\b|\banyOf\b|\ballOf\b/.test(joined)) {
    return { kind: 'UNCHECKABLE', reason: 'oneOf/anyOf/allOf response — multi-shape, not a flat key set' };
  }
  // A `type: array` that appears AFTER this block's own `properties:` key
  // belongs to one NESTED property (e.g. `properties: { routes: { type:
  // array, ... } } }` on an OBJECT response that also happens to carry an
  // array-typed field) — real case this caught: `/shipping/provider/
  // routes/available` and `/shipping/incoming/{reference}/
  // availability-window` are both documented, and described in their own
  // prose, as an OBJECT wrapping an array field, not a bare array. Only a
  // `type: array` found BEFORE the first `properties:` (or with no
  // `properties:` in the block at all, as in a `$ref`-to-array-item
  // response) describes the response's OWN top-level shape.
  const propsIdx = joined.indexOf('properties:');
  const arrayIdx = joined.search(/\btype:\s*array\b/);
  const isArray = arrayIdx !== -1 && (propsIdx === -1 || arrayIdx < propsIdx);
  // Same reasoning as the isArray guard just above, same real case
  // (`/shipping/provider/routes/available`): a `$ref` that appears AFTER
  // this block's own `properties:` belongs to a NESTED property's value
  // (`routes: { items: { $ref: '#/.../ProviderRouteBrief' } }`), not to the
  // response's own top-level schema — using it directly would silently
  // compare the response against the WRONG schema's properties (the array
  // ITEM's shape, not the object actually returned). Only a `$ref` found
  // BEFORE the first `properties:` (or with no `properties:` in the block
  // at all) names the response's own shape.
  const refMatch = /\$ref:\s*["']#\/components\/schemas\/(\w+)["']/.exec(joined);
  const refIsTopLevel = refMatch && (propsIdx === -1 || refMatch.index < propsIdx);
  if (refIsTopLevel) {
    const schema = schemasIndex.get(refMatch[1]);
    if (!schema) return { kind: 'UNCHECKABLE', reason: `$ref '${refMatch[1]}' not found in this file's components.schemas` };
    if (!schema.isObject || !schema.keys) {
      return { kind: 'UNCHECKABLE', reason: `schema '${refMatch[1]}' is not a resolvable type:object with properties:` };
    }
    return { kind: isArray ? 'ARRAY' : 'OBJECT', keys: schema.keys, schemaName: refMatch[1] };
  }
  // no top-level $ref — look for an inline properties: block, in either the whole
  // response block (object case) or scoped the same way (array-of-inline-object
  // is rare enough in this repo's specs that scoping precisely is not worth
  // the extra complexity; treat any inline properties: found as the shape,
  // tagged by whichever of OBJECT/ARRAY the surrounding block declared).
  const keys = extractPropertiesKeys(block.rawLines ?? joined.split('\n'));
  if (keys) return { kind: isArray ? 'ARRAY' : 'OBJECT', keys };
  return { kind: 'UNCHECKABLE', reason: 'no $ref and no inline properties: found — likely a free-text description (prose shape), out of this checker\'s scope' };
}

// ------------------------------------------------------------- code side

const COMMENT_OR_STRING_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/** Replaces every comment with spaces of the same length (preserving offsets
 *  and line numbers). String/template literal CONTENT is left intact — this
 *  script needs to read route-path and class-name string arguments, and
 *  `findMatchingClose`/`splitTopLevel` already skip over quoted content on
 *  their own, so nothing downstream needs strings pre-blanked too.
 *
 *  Matches via COMMENT_OR_STRING_RE and keeps a string match untouched
 *  instead of blanking it. A simpler comment-only regex has no idea a `//`
 *  can start inside a string's own content (e.g. a `'https://...'` URL
 *  literal, common in this codebase's services) and would blank straight
 *  through to end of line whenever one appeared — silently eating any real
 *  code that followed on the same line, not just the string itself. */
function blankComments(src) {
  return src.replace(COMMENT_OR_STRING_RE, (m) => (m[0] === '/' ? ' '.repeat(m.length) : m));
}

/** Replaces every string/template literal AND comment with spaces of the
 *  same length. Only for the few places that do their OWN naive
 *  bracket-depth counting without quote-awareness (`lastTopLevelReturn`'s
 *  scan, `classifyReturnExpr`'s `.map(` search) — a stray `{` or `.map(`
 *  inside a string's actual content would otherwise mislead them. */
function blankAll(src) {
  return src.replace(COMMENT_OR_STRING_RE, (m) => ' '.repeat(m.length));
}

function buildClassIndex(files) {
  const index = new Map(); // className -> { file, text, blanked }
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      continue;
    }
    const blanked = blankComments(text);
    const classRe = /\bexport\s+class\s+(\w+)/g;
    let m;
    while ((m = classRe.exec(blanked))) {
      const braceStart = blanked.indexOf('{', m.index);
      if (braceStart === -1) continue;
      const braceEnd = findMatchingClose(blanked, braceStart);
      if (braceEnd === -1) continue;
      index.set(m[1], { file, text, blanked, bodyStart: braceStart + 1, bodyEnd: braceEnd });
    }
  }
  return index;
}

/** Every `@Controller('<prefix>') export class <Name>` and the method-decorated
 *  routes inside it, found by scanning every class in `classIndex` whose
 *  BLANKED text (right before the class) carries an `@Controller(...)`. No
 *  prefix allowlist — unlike the route-presence family, this script does not
 *  claim "every real route is covered", only "wherever a route happens to
 *  match something documented with a real schema, try to verify it" — see
 *  this script's own header. */
function buildRouteIndex(classIndex) {
  const routes = new Map(); // "METHOD /path" -> { className, methodName }
  const controllerRe = /@Controller\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/g;
  for (const [className, entry] of classIndex) {
    const { blanked, bodyStart, bodyEnd } = entry;
    const classHead = blanked.slice(0, bodyStart);
    controllerRe.lastIndex = 0;
    let lastControllerMatch = null;
    let m;
    while ((m = controllerRe.exec(classHead))) lastControllerMatch = m; // nearest to the class itself
    if (!lastControllerMatch) continue;
    const prefix = lastControllerMatch[1] ?? lastControllerMatch[2] ?? '';
    const body = blanked.slice(bodyStart, bodyEnd);
    const methodDecoRe = /@(Get|Post|Patch|Put|Delete)\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:async\s+)?(\w+)\s*\(/g;
    let mm;
    while ((mm = methodDecoRe.exec(body))) {
      const [, httpMethod, sub1, sub2, methodName] = mm;
      const subpath = sub1 ?? sub2 ?? '';
      const fullPath = toOpenApiPath(prefix, subpath);
      routes.set(`${httpMethod.toUpperCase()} ${fullPath}`, { className, methodName });
    }
  }
  return routes;
}

/** The text of method `name`'s body (between its own `{` and matching `}`),
 *  found within `entry`'s class (searched on the BLANKED text so a string
 *  containing "methodName(" never matches, but returned from the REAL text
 *  so quotes inside the body are intact for later analysis). Only matches a
 *  declaration that starts a line (optionally indented, optional
 *  async/visibility), never a call site. */
/** The real opening `{` of a function body, searching forward from right
 *  after its parameter list's closing `)`. A naive "next `{`" breaks on a
 *  return-type annotation that itself contains an object-literal TYPE, e.g.
 *  `async requestDeliveryCodeEmail(token: string): Promise<{ requested:
 *  true }> {` — the `{` inside `Promise<{...}>` is not the body, and the
 *  real case this caught (ShipmentService.requestDeliveryCodeEmail) silently
 *  "found" a 17-character fake body (`requested: true`) and reported zero
 *  top-level returns inside it. Skips past any `<...>`/`(...)`/`[...]`
 *  nesting (generics, parameter-type parens, array types) and returns the
 *  first `{` seen while none of those are open. */
function findBodyBrace(blanked, fromIdx) {
  let depth = 0;
  for (let i = fromIdx; i < blanked.length; i += 1) {
    const ch = blanked[i];
    if (ch === '<' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '>' || ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '{' && depth === 0) return i;
  }
  return -1;
}

function extractMethodBody(entry, name) {
  const { blanked, text, bodyStart, bodyEnd } = entry;
  const declRe = new RegExp(`(^|\\n)\\s*(?:public\\s+|private\\s+|protected\\s+|static\\s+|async\\s+)*${name}\\s*\\(`, 'g');
  declRe.lastIndex = bodyStart;
  let m;
  while ((m = declRe.exec(blanked))) {
    if (m.index >= bodyEnd) return null;
    const parenStart = blanked.indexOf('(', m.index + m[0].length - 1);
    if (parenStart === -1) continue;
    const parenEnd = findMatchingClose(blanked, parenStart);
    if (parenEnd === -1) continue;
    const braceStart = findBodyBrace(blanked, parenEnd + 1);
    if (braceStart === -1) continue;
    const braceEnd = findMatchingClose(blanked, braceStart);
    if (braceEnd === -1) return null;
    return { text: text.slice(braceStart + 1, braceEnd), blanked: blanked.slice(braceStart + 1, braceEnd) };
  }
  return null;
}

/** Every top-level (bracket-depth 0 within this body) `return <expr>;` — a
 *  method with ONE may still have more than one if it branches (e.g.
 *  `if (isSender) return payload; ... return { reference, windows };`,
 *  the real case that caught this: ShipmentService.setAvailabilityWindows
 *  returns one of two genuinely different shapes depending on the actor,
 *  and arbitrarily picking "the last one" would silently compare the spec
 *  against only half of the real contract. The caller decides what to do
 *  when more than one comes back with a different shape — this function
 *  only collects them. */
/** How many NESTED FUNCTION bodies (not plain if/for/try/else/switch blocks
 *  — those don't count) enclose position `uptoIndex`. A brace is treated as
 *  a function body's own `{` only when the nearest non-whitespace character
 *  before it is `=>` — this codebase's service methods use arrow callbacks
 *  exclusively for `.map`/`.filter`/`.find`/etc (confirmed by reading every
 *  example this script's own development turned up); a classic `function
 *  (...) {` expression would not be recognized here and would need this
 *  widened if one is ever found inside a method this script resolves. */
function functionDepthAt(blanked, uptoIndex) {
  const stack = [];
  for (let i = 0; i < uptoIndex; i += 1) {
    const ch = blanked[i];
    if (ch === '{') {
      let j = i - 1;
      while (j >= 0 && /\s/.test(blanked[j])) j -= 1;
      stack.push(j >= 1 && blanked[j] === '>' && blanked[j - 1] === '=');
    } else if (ch === '}') {
      stack.pop();
    }
  }
  return stack.filter(Boolean).length;
}

function topLevelReturns(body) {
  const { text } = body;
  const blanked = blankAll(body.blanked); // this loop does its own naive char-by-char depth count with no quote-awareness, unlike findMatchingClose
  const found = [];
  const returnRe = /\breturn\b/g;
  let m;
  while ((m = returnRe.exec(blanked))) {
    // recomputed fresh each time — bodies here are small, so O(n) per
    // return is cheap and avoids a second class of off-by-one bugs from
    // maintaining one running counter across two passes. A `return` inside
    // an if/for/try/else block IS still "top-level" for this purpose (an
    // early branch returning a genuinely different success shape, not a
    // nested callback) — see functionDepthAt's own header; the real case
    // that caught the opposite assumption was
    // ShipmentService.setAvailabilityWindows, which returns one shape for
    // the sender from inside an `if`, and a different one, unconditionally,
    // at the method's own tail.
    if (functionDepthAt(blanked, m.index) !== 0) continue;
    const exprStart = m.index + 6;
    let end = exprStart;
    let ed = 0;
    for (; end < blanked.length; end += 1) {
      const ch = blanked[end];
      if (ch === '{' || ch === '(' || ch === '[') ed += 1;
      else if (ch === '}' || ch === ')' || ch === ']') ed -= 1;
      else if (ch === ';' && ed === 0) break;
    }
    found.push(text.slice(exprStart, end).trim());
  }
  return found;
}

// MDF-1749: how many extra hops, past the controller->service hop
// resolveCodeShape already follows, classifyReturnExpr will chase through a
// bare `this.<method>(...)` call that ADDS SHAPE (a `.map()` wrap, or a
// landing on a literal) before giving up. ONE, deliberately, not more:
// widening coverage is the point, but a cap that keeps growing is a parser
// quietly promising to understand arbitrarily deep code, which is exactly
// the kind of false precision this script's own header refuses to offer
// elsewhere (see WHAT THIS DELIBERATELY DOES NOT CHECK). One hop already
// resolves the common case this codebase actually has — a service method
// whose own return is itself one more call to a same-class helper
// (`rows.map((h) => this.hubOut(h))`, `return this.serialize(s, {...})`) —
// and still refuses anything past that, same as it always has.
//
// MDF-1767: this cap does NOT count a PURE TAIL DELEGATION — see
// resolveSelfMethodReturn below — because a pure relay adds no shape of its
// own to spend a hop understanding. It is still exactly as narrow as before:
// raising this number would let the checker follow a SECOND hop that still
// has to be interpreted (another `.map()`, another literal choice); the tail-
// delegation chase never interprets anything except the final landing
// method's own return, which is still charged against this same cap.
const MAX_EXTRA_HOPS = 1;

/** Resolves a bare `this.<method>(...)` call — the WHOLE expression, no
 *  trailing chain — to its ultimate shape, by chasing PURE TAIL DELEGATIONS
 *  (MDF-1767) for free and then spending at most MAX_EXTRA_HOPS on whatever
 *  method actually adds shape. See resolveSelfMethodReturn for the real
 *  logic; this wrapper only validates the call syntax itself. Returns null
 *  for anything that is not that exact bare-call shape — the caller falls
 *  through to its existing UNCHECKABLE in that case. */
function tryResolveThisCall(trimmed, ctx) {
  if (!ctx) return null;
  // `await this.<method>(...)` is the same bare call as `this.<method>(...)`
  // — awaiting a promise doesn't change the shape of what it resolves to —
  // but every caller of this file always awaits a hop like this in real
  // code, so stripping the keyword here (once) instead of asking every
  // caller to pre-strip it is what makes the match actually fire.
  const unwrapped = stripAwait(trimmed);
  const m = /^this\.(\w+)\(([\s\S]*)\)$/.exec(unwrapped);
  if (!m) return null;
  // Confirm the matched `(...)` really runs to the END of the expression —
  // `this.x(a).y(b)` would otherwise match too (capturing `a).y(b` as the
  // "arguments"), misreading a real two-call chain as a single bare call.
  const closeIdx = findMatchingClose(unwrapped, unwrapped.indexOf('('));
  if (closeIdx !== unwrapped.length - 1) return null;
  const [, methodName] = m;
  return resolveSelfMethodReturn(methodName, ctx, new Set());
}

/** Strips one leading `await` keyword, the one syntactic difference between
 *  a bare `this.<method>(...)` call and the identical call inside an async
 *  context (every `.map(async (x) => ...)` body in this codebase awaits its
 *  own helper calls, since the array itself is usually wrapped in a single
 *  outer `Promise.all(...)`, already unwrapped elsewhere in this file) —
 *  used everywhere a bare-call shape is matched so `await` never has to be
 *  anticipated by each caller individually. Not a general expression
 *  evaluator: only the one leading keyword, nothing deeper. */
function stripAwait(text) {
  return text.replace(/^await\s+/, '');
}

/** Resolves `this.<methodName>(...)`'s own shape by reading ITS body on the
 *  SAME class (`ctx.selfClassName`) and classifying its top-level return(s).
 *
 *  MDF-1767's tail-delegation chase lives here: a method whose ENTIRE body
 *  has exactly ONE top-level return, and that return is — in its turn —
 *  nothing but another bare `this.<nextMethod>(...)` call (the identical
 *  shape `tryResolveThisCall` already validates) contributes no shape of its
 *  own. For shape purposes "it IS the method it delegates to", so it is
 *  followed and recursed into AT NO HOP COST, however many times this
 *  repeats. `ReviewsService.create` -> `return this.getById(...)` ->
 *  (getById's one return) `return this.serialize(...)` is exactly two such
 *  relays: neither `create` nor `getById` does anything to the shape, only
 *  `serialize`'s own literal return does, and THAT is what finally gets
 *  compared.
 *
 *  Once a method's return is NOT itself a solo bare-call this way — because
 *  it has more than one top-level return, or its one return is a literal, a
 *  `.map()`, or anything else — it is the landing method: MAX_EXTRA_HOPS is
 *  checked here (not before), and if there is still budget, its return(s)
 *  are classified one hop deeper exactly as before MDF-1767. A method with
 *  MULTIPLE top-level returns is never treated as a free relay candidate
 *  even if every branch happens to be a bare call — that one-return
 *  restriction is deliberate, not a parsing limitation: a method that
 *  branches is doing real control-flow work, and the existing
 *  all-branches-must-agree check below is where that belongs, at normal hop
 *  cost, not folded into the free-relay fast path.
 *
 *  `visited` guards a call-graph cycle (two methods relaying to each other).
 *  This should not occur in a real passthrough service; it is cheap
 *  insurance against an infinite loop if it ever does, not a feature. */
function resolveSelfMethodReturn(methodName, ctx, visited) {
  if (visited.has(methodName)) {
    return { kind: 'UNCHECKABLE', reason: `this.${methodName}() forms a self-referential tail-delegation cycle` };
  }
  visited.add(methodName);
  const entry = ctx.classIndex.get(ctx.selfClassName);
  if (!entry) return null;
  const body = extractMethodBody(entry, methodName);
  if (!body) return null;
  const returns = topLevelReturns(body);
  if (returns.length === 0) return null;
  if (returns.length === 1) {
    const soleTrimmed = stripAwait(returns[0].trim().replace(/;\s*$/, ''));
    const relayMatch = /^this\.(\w+)\(([\s\S]*)\)$/.exec(soleTrimmed);
    if (relayMatch) {
      const relayCloseIdx = findMatchingClose(soleTrimmed, soleTrimmed.indexOf('('));
      if (relayCloseIdx === soleTrimmed.length - 1) {
        // Pure tail delegation — no shape contributed, no hop spent.
        return resolveSelfMethodReturn(relayMatch[1], ctx, visited);
      }
    }
  }
  if (ctx.depth >= MAX_EXTRA_HOPS) return null;
  const deeper = { ...ctx, depth: ctx.depth + 1 };
  const classified = returns.map((r) => classifyReturnExpr(r, deeper));
  const first = classified[0];
  const allSame = classified.every((c) => {
    if (c.kind !== first.kind) return false;
    if (c.kind === 'UNCHECKABLE') return true;
    return c.keys.length === first.keys.length && c.keys.every((k) => first.keys.includes(k));
  });
  if (!allSame) {
    return { kind: 'UNCHECKABLE', reason: `followed this.${methodName}(), but it has multiple differently-shaped top-level returns` };
  }
  return first;
}

/** Classifies a returned expression's shape: a literal object's keys, or an
 *  array-of-literal-object's keys via a trailing `.map((...) => (<obj>))`,
 *  `.map((...) => { ...; return <obj>; })` (MDF-1767: any statements before
 *  the return, not just that one statement — see the block-body branch
 *  below), or — one hop further, see tryResolveThisCall above —
 *  `.map((...) => this.<method>(...))`. A top-level spread (`...x`) inside an
 *  object literal is UNCHECKABLE unless it is the one narrow shape
 *  classifyObjectLiteral itself knows how to read (see there). `ctx` carries
 *  the class/hop-budget state tryResolveThisCall needs; resolveCodeShape
 *  seeds it at depth 0. */
function classifyReturnExpr(expr, ctx) {
  if (!expr) return { kind: 'UNCHECKABLE', reason: 'no top-level return found' };
  const trimmed = expr.trim().replace(/;\s*$/, '');
  // An object literal is unambiguous regardless of what a NESTED property's
  // own value does (e.g. `{ roles: user.roles.map(r => r.code) }` is still
  // an OBJECT return — the map lives inside one property's value, not at
  // the return's own outermost level). Check this FIRST, before looking for
  // a top-level `.map(`, or a nested map anywhere in the text would be
  // misread as the return itself being an array (a real bug this exact
  // case caught: UsersController.me -> getMe's object literal contains no
  // nested map at all, but a sibling case elsewhere in this codebase would
  // have silently misclassified if this ordering were reversed).
  if (trimmed.startsWith('{')) return classifyObjectLiteral(trimmed, 'OBJECT', ctx);
  // MDF-1767: `Promise.all(rows.map(...))` is still exactly an array-of-one
  // return, just awaited explicitly instead of left as an array of promises
  // — the wrapper itself carries no shape of its own to lose. Unwrap ONLY
  // when the matched `(...)` runs to the literal end of the expression (the
  // same anti-chain guard used everywhere else in this file), then classify
  // the inner expression exactly as if `Promise.all(...)` were never there.
  const promiseAllMatch = /^Promise\.all\(/.exec(trimmed);
  if (promiseAllMatch) {
    const openIdx = trimmed.indexOf('(');
    const closeIdx = findMatchingClose(trimmed, openIdx);
    if (closeIdx === trimmed.length - 1) {
      return classifyReturnExpr(trimmed.slice(openIdx + 1, closeIdx), ctx);
    }
  }
  const blanked = blankAll(trimmed);
  // Anchored at the START of the expression: only a `.map(` that is part of
  // the OUTERMOST call chain (e.g. `rows.map(...)`, `this.x.rows.map(...)`)
  // counts — a `.map(` buried inside a deeper argument would already have
  // been excluded by the object-literal check above in every case that
  // matters here (this repo's passthrough services never return a bare
  // non-object, non-array expression with its own nested `.map(`).
  const mapMatch = /^[\w.$[\]]*\.map\(\s*(?:async\s*)?\(?[^)]*\)?\s*=>\s*/.exec(blanked);
  if (mapMatch) {
    const afterArrow = trimmed.slice(mapMatch[0].length).trim();
    // A `{` directly after `=>`, with NO wrapping paren, is never an object
    // literal — JS itself resolves that ambiguity by always reading a bare
    // `{` there as a BLOCK (the parenthesized form a few lines down is
    // exactly how a real object literal is written to avoid this). Before
    // MDF-1767 both shapes fell into the same "starts with `{`" branch and a
    // block's own statements (a `const` above the `return`, say) were
    // misread as object-literal members and rejected as non-simple
    // properties — not by design, just because nothing told them apart.
    if (afterArrow.startsWith('(') && afterArrow[1] === '{') {
      const objExpr = afterArrow.slice(1);
      const closeIdx = findMatchingClose(objExpr, 0);
      return classifyObjectLiteral(closeIdx !== -1 ? objExpr.slice(0, closeIdx + 1) : objExpr, 'ARRAY', ctx);
    }
    if (afterArrow.startsWith('{')) {
      // MDF-1767 pattern 7: a genuine block body. Statements before the
      // return don't change the shape — same reasoning tryResolveThisCall
      // already relies on for a method's own preceding statements — so only
      // the block's own top-level return(s) matter. More than one
      // differently-reached top-level return, or none at all, stays
      // UNCHECKABLE rather than guessing which one is "the" shape.
      const closeIdx = findMatchingClose(afterArrow, 0);
      const blockText = closeIdx !== -1 ? afterArrow.slice(0, closeIdx + 1) : afterArrow;
      const blockInner = blockText.slice(1, -1);
      const blockReturns = topLevelReturns({ text: blockInner, blanked: blankAll(blockInner) });
      if (blockReturns.length === 0) {
        return { kind: 'UNCHECKABLE', reason: '.map() callback block has no top-level return' };
      }
      if (blockReturns.length > 1) {
        return { kind: 'UNCHECKABLE', reason: '.map() callback block has multiple top-level returns' };
      }
      const resolved = classifyReturnExpr(blockReturns[0], ctx);
      return resolved.kind === 'UNCHECKABLE' ? resolved : { ...resolved, kind: 'ARRAY' };
    }
    const followedArray = tryResolveThisCall(afterArrow.replace(/;\s*$/, '').trim(), ctx);
    if (followedArray) return { ...followedArray, kind: 'ARRAY' };
    return classifyObjectLiteral(afterArrow, 'ARRAY', ctx);
  }
  const followed = tryResolveThisCall(trimmed, ctx);
  if (followed) return followed;
  return { kind: 'UNCHECKABLE', reason: 'return is not a literal object or a top-level .map() of one (a variable, call, or ternary)' };
}

/** Depth-aware scan for the first top-level occurrence of `char` at or after
 *  `from` (same quote/bracket tracking `splitTopLevel` and `keyOf` already
 *  use, factored out because MDF-1767 needed it for a third character —
 *  `?` and `:`, to split a ternary — not just `,`). */
function findTopLevelChar(str, char, from) {
  let depth = 0;
  let quote = null;
  for (let i = from; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    else if (ch === char && depth === 0) return i;
  }
  return -1;
}

/** MDF-1767 pattern 6 — the optional-field idiom: `<cond> ? { k: v } : {}` or
 *  `<cond> ? {} : { k: v }`, a ternary with two object-literal branches where
 *  exactly one is completely empty. Returns the non-empty branch's own text
 *  (braces included), or null if `text` is not exactly this shape. `<cond>`
 *  is never interpreted — only one branch can ever run, but for a STATIC
 *  KEY-SET comparison (this script's only concern; required-ness is
 *  explicitly out of scope, see the header) the key legitimately belongs to
 *  the response's possible shape either way, so it is read off whichever
 *  side names it, deliberately counted as present rather than excluded or
 *  specially marked — see the header's own note on this choice. */
function matchEmptyBranchTernary(text) {
  const qIdx = findTopLevelChar(text, '?', 0);
  if (qIdx === -1 || text[qIdx + 1] === '.') return null; // no top-level '?', or '?.' optional chaining
  const cIdx = findTopLevelChar(text, ':', qIdx + 1);
  if (cIdx === -1) return null;
  const thenBranch = text.slice(qIdx + 1, cIdx).trim();
  const elseBranch = text.slice(cIdx + 1).trim();
  if (thenBranch === '{}' && elseBranch.startsWith('{')) return elseBranch;
  if (elseBranch === '{}' && thenBranch.startsWith('{')) return thenBranch;
  return null;
}

/** Resolves ONE top-level spread segment's contributed keys, for the two
 *  narrow shapes MDF-1767 recognizes. Anything else returns null and the
 *  caller keeps the pre-existing, deliberate "cannot name a spread's keys"
 *  refusal — this is not a general spread evaluator.
 *
 *  PATTERN 6: `...(<cond> ? { k: v } : {})` — see matchEmptyBranchTernary.
 *
 *  PATTERN 5: `...this.<method>(...)`, the WHOLE spread expression and
 *  nothing else — a private helper returning the response's own base shape,
 *  spread in ahead of the literal's own additional keys (the real case:
 *  `return { ...this.xShape(p), extra }`). A spread of a call is not free
 *  just because it is a spread; it is resolved with the SAME hop-budgeted
 *  machinery a bare `this.<method>()` return already uses — `ctx` carries
 *  that state through unchanged, and MAX_EXTRA_HOPS is still what it was. */
function resolveSpreadKeys(segment, ctx) {
  let rest = segment.trim().slice(3).trim(); // strip leading '...'
  if (rest.startsWith('(')) {
    const closeIdx = findMatchingClose(rest, 0);
    if (closeIdx === rest.length - 1) rest = rest.slice(1, closeIdx).trim();
  }
  // `...(await this.xShape(p))` is pattern 5 exactly — a private helper's
  // result spread into the literal — written the only way it CAN be written
  // when the enclosing literal itself lives inside an async callback. Strip
  // the keyword before either shape test below, same reasoning as
  // tryResolveThisCall's own stripAwait call.
  rest = stripAwait(rest);
  const ternaryBranch = matchEmptyBranchTernary(rest);
  if (ternaryBranch !== null) {
    const closeIdx = findMatchingClose(ternaryBranch, 0);
    if (closeIdx !== ternaryBranch.length - 1) return null;
    const resolved = classifyObjectLiteral(ternaryBranch, 'OBJECT', ctx);
    return resolved.kind === 'UNCHECKABLE' ? null : resolved.keys;
  }
  const callMatch = /^this\.(\w+)\(([\s\S]*)\)$/.exec(rest);
  if (callMatch) {
    const closeIdx = findMatchingClose(rest, rest.indexOf('('));
    if (closeIdx === rest.length - 1) {
      // A spread's target gets its OWN fresh one-hop budget (depth: 0),
      // independent of whatever hops were already spent reaching the
      // literal that contains this spread. These are two separate
      // questions -- "how did we get to look at this return at all" vs.
      // "is this specific spread target itself a plain, narrowly resolvable
      // shape" -- and conflating them means a landing method reached via
      // even one legitimate hop (the ordinary case: a tail-delegation chain
      // ending in a non-relay, or any existing .map(this.X()) passthrough)
      // can never also use pattern 5, because the single shared hop would
      // already be spent before the spread is even looked at. Each spread
      // target is still independently, narrowly, syntactically verified
      // (same relay/landing rules, same MAX_EXTRA_HOPS=1 cap applied to IT)
      // -- nothing here widens what counts as resolvable, it only stops one
      // hop from being double-charged against two different indirections.
      const resolved = resolveSelfMethodReturn(callMatch[1], { classIndex: ctx.classIndex, selfClassName: ctx.selfClassName, depth: 0 }, new Set());
      if (resolved && resolved.kind === 'OBJECT') return resolved.keys;
    }
  }
  return null;
}

function classifyObjectLiteral(expr, kind, ctx) {
  const trimmed = expr.trim();
  if (!trimmed.startsWith('{')) return { kind: 'UNCHECKABLE', reason: 'return is not a literal object (a variable, call, or ternary)' };
  // `findMatchingClose` tracks quotes but has no idea `//` starts a comment —
  // a `//` comment containing an apostrophe ("isn't", this codebase's own
  // prose style throughout) reads as an open single-quote with nothing to
  // close it, and the whole scan runs off the end. Comment-blank first;
  // comments never contain a real key, so nothing we need to read is lost.
  const scanOn = blankComments(trimmed);
  const braceEnd = findMatchingClose(scanOn, 0);
  if (braceEnd === -1) return { kind: 'UNCHECKABLE', reason: 'unbalanced object literal (parser gave up)' };
  const inner = scanOn.slice(1, braceEnd);
  const segments = splitTopLevel(inner);
  const ownSegments = [];
  const spreadKeys = [];
  for (const segment of segments) {
    if (!segment.trim().startsWith('...')) {
      ownSegments.push(segment);
      continue;
    }
    const resolved = resolveSpreadKeys(segment, ctx);
    if (resolved === null) {
      return { kind: 'UNCHECKABLE', reason: 'object literal contains a spread — its contributed keys cannot be named statically' };
    }
    spreadKeys.push(...resolved);
  }
  const keys = ownSegments.map(keyOf);
  if (keys.some((k) => k === null)) {
    return { kind: 'UNCHECKABLE', reason: 'object literal has a non-simple property (computed or method-shorthand)' };
  }
  return { kind, keys: [...keys, ...spreadKeys] };
}

/** Resolves the injected-property passthrough shape `this.<prop>.<method>(...)`
 *  for ONE already-extracted return expression — the original, always-free
 *  controller->service hop, unchanged. Returns null (never UNCHECKABLE) when
 *  the expression is not that exact shape, so the caller can fall through to
 *  classifyReturnExpr instead of stopping here.
 *
 *  Deliberately does NOT call resolveSelfMethodReturn here, even though that
 *  function resolves a bare `this.<method>()` call everywhere else in this
 *  file — it always spends one hop interpreting whatever method it lands on
 *  (free only for a SOLE-return pure relay, chased deeper for free; any other
 *  shape, including a landing method with several differently-reached
 *  returns, is classified one hop in). That is correct when it is reached AS
 *  a hop (from inside classifyReturnExpr, already at some depth), but this
 *  controller->service call was never a hop at all — the service method's
 *  OWN return(s), however many, were always classified at depth 0 directly,
 *  same as before this function existed. Routing it through
 *  resolveSelfMethodReturn here charged an extra hop against every route
 *  whose named service method has more than one top-level return, which is
 *  exactly what broke `POST /me/avatar/upload` (UsersService.uploadAvatar,
 *  several branches, one of them a further bare relay that needs the one hop
 *  this would have stolen) on first measurement — caught by diffing this
 *  fix's own before/after route lists for anything that got WORSE, not just
 *  better, and tracing the regression to source before trusting the numbers. */
function tryResolvePropertyPassthrough(returnExpr, controllerEntry, classIndex) {
  const trimmed = stripAwait(returnExpr.trim().replace(/;\s*$/, ''));
  const m = /^this\.(\w+)\.(\w+)\(([^]*)\)$/.exec(trimmed);
  if (!m) return null;
  const closeIdx = findMatchingClose(trimmed, trimmed.indexOf('('));
  if (closeIdx !== trimmed.length - 1) return null; // `this.x.y(a).z(b)` is not this shape
  const [, prop, serviceMethod] = m;
  // Resolve the constructor-injected property's class name:
  // `private readonly <prop>: <ClassName>` anywhere in the controller class.
  const ctorRe = new RegExp(`(?:private|public|protected)\\s+(?:readonly\\s+)?${prop}\\s*:\\s*(\\w+)`);
  const wholeClassText = controllerEntry.blanked.slice(0, controllerEntry.bodyEnd);
  const ctorMatch = ctorRe.exec(wholeClassText);
  const serviceClassName = ctorMatch?.[1];
  if (!serviceClassName) return null;
  const serviceEntry = classIndex.get(serviceClassName);
  if (!serviceEntry) return null;
  const serviceMethodBody = extractMethodBody(serviceEntry, serviceMethod);
  if (!serviceMethodBody) return null;
  const returnExprs = topLevelReturns(serviceMethodBody);
  if (returnExprs.length === 0) return null;
  // depth: 0 — the controller->service hop itself is free; MAX_EXTRA_HOPS is
  // spent only once something a hop DEEPER than this named method needs
  // interpreting (classifyReturnExpr's own tryResolveThisCall fallback
  // already handles that, unchanged, exactly as it did before this function
  // existed — a sole bare-call return still chases for free via the tail-
  // delegation fast path there, same as the reviews create->getById->
  // serialize chain this whole card is built around).
  const ctx = { classIndex, selfClassName: serviceClassName, depth: 0 };
  const classified = returnExprs.map((r) => classifyReturnExpr(r, ctx));
  const first = classified[0];
  const allSame = classified.every((c) => {
    if (c.kind !== first.kind) return false;
    if (c.kind === 'UNCHECKABLE') return true;
    return c.keys.length === first.keys.length && c.keys.every((k) => first.keys.includes(k));
  });
  if (!allSame) {
    return {
      kind: 'UNCHECKABLE',
      reason: `service method '${serviceClassName}.${serviceMethod}' has ${returnExprs.length} top-level returns with DIFFERENT shapes (conditional branches) — comparing against just one would be arbitrary`,
    };
  }
  return first;
}

/** Classifies ONE of a controller handler's own top-level returns (MDF-1767).
 *  Tries the free injected-service hop first (the original passthrough
 *  shape); anything else — a direct literal, a `.map()`, a spread, or a bare
 *  `this.<ownMethod>(...)` delegation into another method on the SAME
 *  controller class (e.g. `register`/`login` -> `this.deliver(...)`, the
 *  controller-side counterpart of the service-side tail-delegation chase) —
 *  falls through to the exact same classifyReturnExpr every service return
 *  already gets, seeded at depth 0 on the CONTROLLER's own class. */
function classifyControllerReturnExpr(returnExpr, controllerEntry, ctx) {
  const propertyHop = tryResolvePropertyPassthrough(returnExpr, controllerEntry, ctx.classIndex);
  if (propertyHop) return propertyHop;
  return classifyReturnExpr(stripAwait(returnExpr.trim().replace(/;\s*$/, '')), ctx);
}

/** Resolves one route's real returned shape (MDF-1767, handler side).
 *
 *  Originally this function itself WAS the strict check — the entire
 *  handler body had to be exactly one statement, `return
 *  this.<prop>.<method>(...)`, or the route was UNCHECKABLE outright. That
 *  rejected routes whose handler does real setup first (an await, a
 *  permission re-check, a `@Res()` header write) and ONLY THEN returns a
 *  shape the resolver already knows how to read — a validation statement, an
 *  authorization check or a side effect before a `return` doesn't change
 *  what gets returned, the same reasoning the service-side tail-delegation
 *  chase and the `.map()` block-body case already rely on. So, exactly like
 *  a service method, only the handler's own top-level return(s) matter now;
 *  everything before them is read for routing/auth purposes elsewhere, not
 *  by this script. Multiple top-level returns must still agree — a handler
 *  with an early-return guard and a different-shaped main path is reported,
 *  not arbitrarily resolved to one of its branches. */
function resolveCodeShape(route, classIndex) {
  const controllerEntry = classIndex.get(route.className);
  if (!controllerEntry) return { kind: 'UNCHECKABLE', reason: `controller class '${route.className}' not found` };
  const handlerBody = extractMethodBody(controllerEntry, route.methodName);
  if (!handlerBody) return { kind: 'UNCHECKABLE', reason: `handler method '${route.methodName}' body not found` };
  const returnExprs = topLevelReturns(handlerBody);
  if (returnExprs.length === 0) return { kind: 'UNCHECKABLE', reason: 'no top-level return found' };
  const ctx = { classIndex, selfClassName: route.className, depth: 0 };
  const classified = returnExprs.map((r) => classifyControllerReturnExpr(r, controllerEntry, ctx));
  const first = classified[0];
  const allSame = classified.every((c) => {
    if (c.kind !== first.kind) return false;
    if (c.kind === 'UNCHECKABLE') return true; // reason text may differ; still "the same" for this purpose
    return c.keys.length === first.keys.length && c.keys.every((k) => first.keys.includes(k));
  });
  if (!allSame) {
    return {
      kind: 'UNCHECKABLE',
      reason: `handler has ${returnExprs.length} top-level returns with DIFFERENT shapes (conditional branches) — comparing against just one would be arbitrary`,
    };
  }
  return first;
}

// --------------------------------------------------------------------- main

function main() {
  const specPaths = listSpecFiles();
  if (!specPaths || specPaths.length === 0) {
    console.error(`UNKNOWN: could not list *.yaml under ${rel(SPEC_DIR)}`);
    process.exitCode = 2;
    return;
  }

  let files;
  try {
    files = walkTsFiles(SEARCH_ROOT);
    if (files.length === 0) throw new Error('empty');
  } catch {
    console.error(`UNKNOWN: could not walk ${rel(SEARCH_ROOT)} for .ts files`);
    process.exitCode = 2;
    return;
  }
  const classIndex = buildClassIndex(files);
  const routeIndex = buildRouteIndex(classIndex);
  if (routeIndex.size === 0) {
    console.error('UNKNOWN: found zero controller routes anywhere under apps/api/src — the parser is almost certainly broken');
    process.exitCode = 2;
    return;
  }

  const results = []; // { spec, method, path, line, status, detail }
  let documentedShapes = 0; // responses whose SPEC side resolved to a real, checkable schema
  let total200Or201Responses = 0; // every 200/201 response block found, resolvable or not

  for (const specPath of specPaths) {
    let src;
    try {
      src = readFileSync(specPath, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      console.error(`UNKNOWN: could not read ${rel(specPath)}`);
      process.exitCode = 2;
      return;
    }
    const lines = src.split('\n');
    const schemasIndex = buildSchemasIndex(lines);
    const ops = parseOperations(lines);
    for (const op of ops) {
      const block = extractResponseBlock(lines, op);
      if (!block) continue; // no 200/201 at all — nothing to check, not counted
      total200Or201Responses += 1;
      const specShape = resolveSpecShape(block, schemasIndex);
      if (specShape.kind === 'UNCHECKABLE') {
        // the SPEC side itself has no resolvable schema (prose description,
        // oneOf/anyOf/allOf, or an unresolvable $ref) — still recorded as
        // UNCHECKABLE, same as every other UNCHECKABLE cause, never silently
        // dropped before anything counts it.
        results.push({ spec: rel(specPath), method: op.method, path: op.path, line: op.startLine + 1, status: 'UNCHECKABLE', detail: specShape.reason });
        continue;
      }
      documentedShapes += 1;
      const route = routeIndex.get(`${op.method} ${op.path}`);
      if (!route) {
        results.push({ spec: rel(specPath), method: op.method, path: op.path, line: op.startLine + 1, status: 'UNCHECKABLE', detail: 'no matching real route found (checked by the route-presence family, not this script)' });
        continue;
      }
      const codeShape = resolveCodeShape(route, classIndex);
      if (codeShape.kind === 'UNCHECKABLE') {
        results.push({ spec: rel(specPath), method: op.method, path: op.path, line: op.startLine + 1, status: 'UNCHECKABLE', detail: codeShape.reason });
        continue;
      }
      if (specShape.kind !== codeShape.kind) {
        results.push({
          spec: rel(specPath), method: op.method, path: op.path, line: op.startLine + 1, status: 'MISMATCH',
          detail: `spec documents ${specShape.kind}, code returns ${codeShape.kind}`,
        });
        continue;
      }
      const specKeys = new Set(specShape.keys);
      const codeKeys = new Set(codeShape.keys);
      const missingFromCode = [...specKeys].filter((k) => !codeKeys.has(k));
      const missingFromSpec = [...codeKeys].filter((k) => !specKeys.has(k));
      if (missingFromCode.length > 0 || missingFromSpec.length > 0) {
        results.push({
          spec: rel(specPath), method: op.method, path: op.path, line: op.startLine + 1, status: 'MISMATCH',
          detail: `documented keys: [${specShape.keys.join(', ')}] | code keys: [${codeShape.keys.join(', ')}]` +
            (missingFromCode.length ? ` | documented but not returned: [${missingFromCode.join(', ')}]` : '') +
            (missingFromSpec.length ? ` | returned but not documented: [${missingFromSpec.join(', ')}]` : ''),
        });
        continue;
      }
      results.push({ spec: rel(specPath), method: op.method, path: op.path, line: op.startLine + 1, status: 'MATCH', detail: '' });
    }
  }

  const mismatches = results.filter((r) => r.status === 'MISMATCH');
  const matches = results.filter((r) => r.status === 'MATCH');
  const uncheckable = results.filter((r) => r.status === 'UNCHECKABLE');
  const drift = mismatches.length > 0;
  const exitCode = drift ? 1 : 0;
  const status = drift ? 'DRIFT' : 'OK';

  const scope =
    'checks ONLY the top-level key set of a 200/201 response declared via a real schema ($ref or inline type:object/properties), ' +
    'against a route whose handler is a pure one-hop passthrough to a service method with a literal object (or array-of-object) return. ' +
    'Free-text/prose shape descriptions, oneOf/anyOf/allOf responses, and any handler more complex than a passthrough are UNCHECKABLE, ' +
    'reported but never counted as drift or as a pass — see this script\'s own header for the full reasoning.';

  const summary = {
    // Renamed from the old `responsesWithADocumentedShape`: that name read
    // like a total of every documented 200/201 response and actually meant
    // "resolved to a real, checkable schema" — a prose-described response
    // IS documented but was never counted here. This field keeps that
    // narrower, resolvable-schema meaning under a name that says so;
    // `total200Or201Responses` below is the true total.
    responsesWithAResolvableSchema: documentedShapes,
    total200Or201Responses,
    matched: matches.length,
    mismatched: mismatches.length,
    uncheckable: uncheckable.length,
  };

  if (asJson) {
    console.log(JSON.stringify({ scope, summary, status, exitCode, mismatches, uncheckable, matches }, null, 2));
  } else {
    console.log('detect-openapi-response-shape-drift (MDF-757)');
    console.log(scope + '\n');
    console.log(
      `200/201 responses found: ${summary.total200Or201Responses} | with a resolvable schema: ${summary.responsesWithAResolvableSchema} | matched: ${summary.matched} | mismatched: ${summary.mismatched} | uncheckable: ${summary.uncheckable}\n`,
    );
    if (mismatches.length > 0) {
      console.log(`MISMATCH — documented shape disagrees with what the code returns, FAILS this check (${mismatches.length}):`);
      for (const r of mismatches) console.log(`  ${r.method} ${r.path}  (${r.spec}:${r.line})\n    ${r.detail}`);
      console.log('');
    }
    if (uncheckable.length > 0) {
      console.log(`UNCHECKABLE — documents a real schema but this script could not verify it, reported but does NOT fail this check (${uncheckable.length}):`);
      for (const r of uncheckable) console.log(`  ${r.method} ${r.path}  (${r.spec}:${r.line}) — ${r.detail}`);
      console.log('');
    }
    console.log(`${status}: ${mismatches.length} mismatch(es), ${matches.length} match(es), ${uncheckable.length} uncheckable`);
    console.log('\nexit ' + exitCode + ' (0 OK, 1 DRIFT -- a checkable response shape disagrees with the code; UNCHECKABLE alone never raises this)');
  }

  process.exitCode = exitCode;
}

main();
