import { describe, expect, it } from 'vitest';
import { listingsView, parsePageParam, profilePath } from './profile-listings';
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
