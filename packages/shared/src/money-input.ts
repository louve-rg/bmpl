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

/** True only for a string of this exact shape: digits, an optional single
 *  decimal point, up to two decimal places. Nothing else. */
export function isMoneyInputShapeValid(raw: string): boolean {
  return MONEY_INPUT_PATTERN.test(raw);
}

/**
 * Parses a money amount a person typed into integer minor units (BZD
 * cents). Returns `null` for an empty field (nothing entered — distinct
 * from a malformed one, since a field left blank is not a rejected value)
 * and for anything that fails `isMoneyInputShapeValid` — including
 * scientific notation, hex, a leading "+", more than two decimals, and any
 * whitespace. Never returns `NaN` or a non-finite value.
 */
export function parseMoneyInputMinor(raw: string): number | null {
  if (raw.trim() === '') return null;
  if (!isMoneyInputShapeValid(raw)) return null;
  const minor = Math.round(Number(raw) * 100);
  return Number.isFinite(minor) ? minor : null;
}
