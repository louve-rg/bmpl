# apps/admin

The repo-wide rules are in the root [`CLAUDE.md`](../../CLAUDE.md).

## Icons come from Lucide

- New icons are imported from `lucide-react`. Do not hand-write a new inline `<svg>` icon.
- Existing hand-written SVGs are replaced surface by surface, when that surface is
  being touched for another reason. No big-bang replacement: it risks visual
  regressions for no gain to the user.
- No AI-generated, emoji or 3D icons.
- Keep the default 24px grid and 2px stroke. Size with `h-*`/`w-*` classes. A large
  decorative placeholder may lower `strokeWidth` so it does not look heavy.
- An icon beside text is `aria-hidden`. If the icon alone carried the meaning, keep
  that meaning in text (`aria-label` on the control, or `sr-only` text).
- Visual regression diffs from a conversion are reviewed one by one. A baseline is
  not updated only to make a check pass.
