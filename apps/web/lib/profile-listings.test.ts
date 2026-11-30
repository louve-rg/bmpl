import { describe, expect, it } from 'vitest';
import { listingsView, parsePageParam, profilePath, rangeLabel } from './profile-listings';
import type { PropertyCard } from './realestate';

const card = (id: string) => ({ id }) as unknown as PropertyCard;

describe('profilePath', () => {
  it('page 1 / none is the bare path, later pages add ?page=', () => {
    expect(profilePath('agents', 'jo-smith')).toBe('/properties/agents/jo-smith');
    expect(profilePath('agents', 'jo-smith', 1)).toBe('/properties/agents/jo-smith');
    expect(profilePath('agencies', 'a b', 3)).toBe('/properties/agencies/a%20b?page=3');
  });
});

describe('parsePageParam', () => {
  it('accepts positive integers, everything else is page 1', () => {
    expect(parsePageParam('2')).toBe(2);
    expect(parsePageParam(['4', '9'])).toBe(4);
    for (const bad of [undefined, '', '0', '-1', '1.5', 'abc', '2x', '99999999999999999999']) {
      expect(parsePageParam(bad)).toBe(1);
    }
  });
});

describe('listingsView', () => {
  it('reads items, not the legacy listings array', () => {
    const v = listingsView({ items: [card('a')], listings: [card('x'), card('y')], total: 130, page: 2, pageSize: 50 });
    expect(v.rows.map((r) => (r as unknown as { id: string }).id)).toEqual(['a']);
    expect(v.total).toBe(130);
    expect(v.totalPages).toBe(3);
    expect(v.counted).toBe(true);
  });
  it('against an API with no paging fields it shows the rows and claims no count', () => {
    const v = listingsView({ listings: [card('x')] });
    expect(v.rows).toHaveLength(1);
    expect(v.counted).toBe(false);
    expect(v.totalPages).toBe(1);
  });
});

describe('rangeLabel', () => {
  const v = (n: number, total: number, page: number) =>
    listingsView({ items: Array.from({ length: n }, (_, i) => card(String(i))), listings: [], total, page, pageSize: 50 });
  it('full strings, not substrings', () => {
    expect(rangeLabel(v(50, 130, 1))).toBe('Showing 1–50 of 130');
    expect(rangeLabel(v(30, 130, 3))).toBe('Showing 101–130 of 130');
    expect(rangeLabel(v(1, 51, 2))).toBe('Showing 51 of 51');
    expect(rangeLabel(v(1, 1, 1))).toBe('Showing 1 of 1');
  });
  it('nothing to say when there are no rows or no total', () => {
    expect(rangeLabel(v(0, 51, 9))).toBeNull();
    expect(rangeLabel(listingsView({ listings: [card('x')] }))).toBeNull();
  });
});
