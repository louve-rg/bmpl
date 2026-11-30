import { describe, expect, it } from 'vitest';
import { PERMISSION_BUNDLES } from '@bmpl/shared';
import { MENU_REQUIRES, isMenuEntryVisible } from './admin-menu';

const GATED = Object.keys(MENU_REQUIRES);
const shown = (role: string) => GATED.filter((h) => isMenuEntryVisible(h, PERMISSION_BUNDLES[role] ?? []));

describe('admin menu filtering', () => {
  it('SUPPORT_AGENT is not offered the four entries it cannot open', () => {
    expect(shown('SUPPORT_AGENT')).toEqual([]);
  });

  it('ADMIN and SUPER_ADMIN keep every entry they have today', () => {
    expect(shown('ADMIN')).toEqual(GATED);
    expect(shown('SUPER_ADMIN')).toEqual(GATED);
  });

  it('each gated entry shows for exactly the accounts holding its permission', () => {
    for (const [href, needs] of Object.entries(MENU_REQUIRES)) {
      expect(isMenuEntryVisible(href, [needs[0]!])).toBe(true);
      expect(isMenuEntryVisible(href, ['users.read'])).toBe(false);
    }
  });

  it('an entry that is not gated is always offered', () => {
    for (const href of ['/dashboard', '/dashboard/users', '/dashboard/support', '/dashboard/audit']) {
      expect(isMenuEntryVisible(href, [])).toBe(true);
    }
  });

  it('shows everything while the permissions are unknown (loading or /me failed)', () => {
    for (const h of GATED) expect(isMenuEntryVisible(h, null)).toBe(true);
  });

  it('only gates entries whose permission exists in the catalog (no new permission, no typo)', () => {
    const all = new Set(Object.values(PERMISSION_BUNDLES).flat());
    for (const needs of Object.values(MENU_REQUIRES)) for (const p of needs) expect(all.has(p as never)).toBe(true);
  });
});
