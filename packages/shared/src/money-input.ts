/**
 * Shared guard for a money amount a person typed into a BML input — see
 * MDF-1164 (Send Money) and MDF-1165 (the other eight sites that had no
 * guard at all). `Number(...)` alone happily parses scientific notation
 * ("1e3" -> 1000), hex ("0x10" -> 16), a leading "+", and more than two
 * decimal places — none of that is a BZ$ amount a person actually typed, so
 * the raw string is checked against this shape before `Number()` ever sees
 * it. The pattern is anchored and allows no whitespace anywhere, so a
 * leading, trailing or internal space is rejected rather than silently
 * trimmed away inside this function — a caller that wants to tolerate a
 * copy-pasted stray space trims it itself, visibly, before calling.
 */
export const MONEY_INPUT_PATTERN = /^\d+(\.\d{1,2})?$/;

/**
 * MDF-1706/MDF-1730: the outer safety ceiling for ANY money amount on this
 * platform, in minor units (BZD cents) — $1,000,000,000.00. Not a
 * commercial price cap: real estate listings already allow exactly this
 * figure (`packages/validation/src/realestate.ts`'s `moneyMinor`), so this
 * is the one number large enough to never reject a legitimate amount
 * anywhere on the platform today, while still keeping every value many
 * orders of magnitude inside `Number.MAX_SAFE_INTEGER`
 * (9,007,199,254,740,991). Most domains (marketplace, fares, courier
 * fees, wallet transfers) already enforce their own, materially tighter
 * `PLATFORM_MONEY_CEILING_MINOR` ($1,000,000, `packages/validation/src/
 * common.ts`) server-side — this is only the backstop for a raw typed
 * input with no domain-specific cap of its own, client or server.
 */
export const ABSOLUTE_MONEY_CEILING_MINOR = 100_000_000_000;

/** True only for a string of this exact shape: digits, an optional single
 *  decimal point, up to two decimal places. Nothing else. */
export function isMoneyInputShapeValid(raw: string): boolean {
  return MONEY_INPUT_PATTERN.test(raw);
}

/**
 * Parses a money amount a person typed into integer minor units (BZD
 * cents). Returns `null` for an empty field (nothing entered — distinct
 * from a malformed one, since a field left blank is not a rejected value),
 * for anything that fails `isMoneyInputShapeValid` — including scientific
 * notation, hex, a leading "+", more than two decimals, and any
 * whitespace — and for a shape-valid amount whose minor-unit value would
 * exceed `ABSOLUTE_MONEY_CEILING_MINOR` (MDF-1706: `isMoneyInputShapeValid`
 * alone never rejects an absurdly long digit string, e.g. twenty 9s, and
 * `Number.isFinite()` lets it through too — it is finite, just far past
 * `Number.MAX_SAFE_INTEGER`, so the minor value this function returned was
 * silently imprecise). Never returns `NaN` or a non-finite value.
 */
export function parseMoneyInputMinor(raw: string): number | null {
  if (raw.trim() === '') return null;
  if (!isMoneyInputShapeValid(raw)) return null;
  const minor = Math.round(Number(raw) * 100);
  if (!Number.isFinite(minor) || minor > ABSOLUTE_MONEY_CEILING_MINOR) return null;
  return minor;
}
