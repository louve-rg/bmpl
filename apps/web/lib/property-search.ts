/**
 * The API requires `areaUnit` with a size minimum and scopes a price range by
 * `currency` (default: all currencies, which would compare BZ$ with US$ numbers).
 * So: a price range always carries a currency (BZD unless chosen), a size minimum
 * always carries a unit (sq ft unless chosen), and neither is sent when unused.
 * No conversion is ever done here.
 */
export function normalizeSearch(input: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    const t = v?.trim();
    if (t) out[k] = t;
  }
  const hasPrice = Boolean(out.priceMin || out.priceMax);
  const hasSize = Boolean(out.minPropertySize || out.minLandSize);
  if (hasPrice) out.currency = out.currency === 'USD' ? 'USD' : 'BZD';
  else delete out.currency;
  if (hasSize) out.areaUnit = out.areaUnit || 'SQ_FT';
  else delete out.areaUnit;
  return out;
}
