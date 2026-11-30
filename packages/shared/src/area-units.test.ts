import { describe, expect, it } from 'vitest';
import { AREA_UNITS } from './realestate';
import { convertAreaFloor } from './area-units';

describe('convertAreaFloor', () => {
  it('uses the exact definitions', () => {
    expect(convertAreaFloor(1, 'ACRE', 'SQ_FT')).toBe(43560);
    expect(convertAreaFloor(1, 'HECTARE', 'SQ_M')).toBe(10000);
    expect(convertAreaFloor(10000, 'SQ_M', 'HECTARE')).toBe(1);
    expect(convertAreaFloor(1, 'SQ_M', 'SQ_FT')).toBeCloseTo(10.76391, 4);
  });
  it('is the identity within one unit', () => {
    for (const u of AREA_UNITS) expect(convertAreaFloor(123.456, u, u)).toBe(123.456);
  });
  it('never rounds a boundary UP (a listing exactly at the minimum must stay in)', () => {
    // 5 acres is exactly 217,800 sq ft: the converted threshold must not exceed it.
    expect(convertAreaFloor(5, 'ACRE', 'SQ_FT')).toBeLessThanOrEqual(217800);
    expect(convertAreaFloor(2, 'ACRE', 'SQ_FT')).toBeLessThanOrEqual(87120);
  });
});
