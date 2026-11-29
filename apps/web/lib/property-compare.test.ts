import { describe, it, expect } from 'vitest';
import { parseCompareSlugs, toggleSlug, COMPARE_MAX } from './property-compare';

describe('property compare selection', () => {
  it('parses, de-duplicates and caps slugs', () => {
    expect(parseCompareSlugs('a, b,a,,c,d,e,f')).toEqual(['a', 'b', 'c', 'd']);
    expect(parseCompareSlugs(undefined)).toEqual([]);
  });
  it('toggles and refuses beyond the cap', () => {
    let l: string[] = [];
    for (const s of ['a', 'b', 'c', 'd']) l = toggleSlug(l, s).list;
    expect(l).toHaveLength(COMPARE_MAX);
    expect(toggleSlug(l, 'e')).toEqual({ list: l, full: true });
    expect(toggleSlug(l, 'a').list).toEqual(['b', 'c', 'd']);
  });
});
