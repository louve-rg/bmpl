import type { AreaUnit } from './realestate';

/**
 * Exact square-metre value of one of each listing area unit. These are DEFINITIONS, not
 * estimates: the international foot is exactly 0.3048 m (so a square foot is 0.09290304 m2),
 * an acre is exactly 43,560 square feet (4046.8564224 m2) and a hectare is exactly 10,000 m2.
 * This is fixed mathematics, unlike currency: there is no rate, so nothing here is a
 * business judgement.
 */
export const SQUARE_METRES_PER_AREA_UNIT: Record<AreaUnit, number> = {
  SQ_FT: 0.09290304,
  SQ_M: 1,
  ACRE: 4046.8564224,
  HECTARE: 10000,
};

/**
 * Convert an area from one unit to another, rounded DOWN to 6 decimals. Rounding down
 * makes a "minimum size" threshold inclusive at its boundary (floating-point error must
 * never push an exactly-equal listing out of the results).
 */
export function convertAreaFloor(value: number, from: AreaUnit, to: AreaUnit): number {
  const converted = (value * SQUARE_METRES_PER_AREA_UNIT[from]) / SQUARE_METRES_PER_AREA_UNIT[to];
  return Math.floor(converted * 1e6) / 1e6;
}
