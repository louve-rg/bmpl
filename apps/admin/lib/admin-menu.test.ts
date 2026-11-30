import { describe, expect, it } from 'vitest';
import { PERMISSION_BUNDLES } from '@bmpl/shared';
import { ADMIN_NAV, isMenuEntryVisible } from './admin-menu';

const GATED = ADMIN_NAV.filter((i) => i.permission || i.permissions);
const hrefsFor = (held: string[] | null) => ADMIN_NAV.filter((i) => isMenuEntryVisible(i, held)).map((i) => i.href);
const ALL = ADMIN_NAV.map((i) => i.href);

describe('admin menu filtering', () => {
  it('declares its permission on exactly these four entries', () => {
    expect(GATED.map((i) => [i.href, i.permission])).toEqual([
      ['/dashboard/ops', 'ops.read'],
      ['/dashboard/avatars', 'avatars.moderate'],
      ['/dashboard/analytics', 'analytics.read'],
      ['/dashboard/categories', 'categories.manage'],
    ]);
  });

  it('SUPPORT_AGENT loses exactly the four gated entries and nothing else', () => {
    const shown = hrefsFor(PERMISSION_BUNDLES.SUPPORT_AGENT!);
    expect(ALL.filter((h) => !shown.includes(h))).toEqual(GATED.map((i) => i.href));
  });

  it('ADMIN and SUPER_ADMIN see the whole menu, as today', () => {
    expect(hrefsFor(PERMISSION_BUNDLES.ADMIN!)).toEqual(ALL);
    expect(hrefsFor(PERMISSION_BUNDLES.SUPER_ADMIN!)).toEqual(ALL);
  });

  it('a gated entry shows for a holder of its permission and not for someone without it', () => {
    for (const i of GATED) {
      expect(isMenuEntryVisible(i, [i.permission!])).toBe(true);
      expect(isMenuEntryVisible(i, ['users.read'])).toBe(false);
    }
  });

  it('an entry with no declared permission is always offered; a list needs just one', () => {
    for (const i of ADMIN_NAV.filter((x) => !x.permission && !x.permissions)) expect(isMenuEntryVisible(i, [])).toBe(true);
    expect(isMenuEntryVisible({ label: 'x', href: '/x', icon: '', permissions: ['a.read', 'b.read'] }, ['b.read'])).toBe(true);
  });

  it('shows everything while the permissions are unknown (loading or /me failed)', () => {
    expect(hrefsFor(null)).toEqual(ALL);
  });

  it('only declares permissions that exist in the catalog (no new permission, no typo)', () => {
    const all = new Set(Object.values(PERMISSION_BUNDLES).flat());
    for (const i of GATED) for (const p of i.permissions ?? [i.permission!]) expect(all.has(p as never)).toBe(true);
  });
});
