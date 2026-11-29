import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROLE_DEFINITIONS } from '@bmpl/shared';
import { visibleRoleGroups, type HeldRole } from './dashboard-nav';
import { BASE_NAV, ROLE_GROUPS } from './dashboard-nav-items';

/**
 * WS-D guard: nothing in the shared nav may point at a page that does not exist,
 * name a role that does not exist, or leak one role's workspace to another.
 * One module defines the nav (dashboard-nav-items.ts); this pins its contract so
 * work on one role's module cannot silently break another role's menu.
 */
const appDir = path.resolve(__dirname, '..', 'app');
const hasPage = (href: string) => existsSync(path.join(appDir, href, 'page.tsx'));

describe('shared dashboard navigation contract', () => {
  it('every item leads to a real page (no dead sidebar link)', () => {
    const dead = [...BASE_NAV, ...ROLE_GROUPS.flatMap((g) => g.items)].filter((i) => !hasPage(i.href)).map((i) => i.href);
    expect(dead).toEqual([]);
  });

  it('every `requires` names a real role from ROLE_DEFINITIONS', () => {
    const real = new Set(Object.keys(ROLE_DEFINITIONS));
    const bad = ROLE_GROUPS.flatMap((g) => g.requires).filter((c) => !real.has(c));
    expect(bad).toEqual([]);
  });

  it('group headings are unique, and no href is repeated within one menu a role sees', () => {
    const headings = ROLE_GROUPS.map((g) => g.heading);
    expect(new Set(headings).size).toBe(headings.length);
    for (const code of Object.keys(ROLE_DEFINITIONS)) {
      const held: HeldRole[] = [{ roleCode: code as HeldRole['roleCode'], status: 'APPROVED' }];
      const hrefs = [...BASE_NAV, ...visibleRoleGroups(ROLE_GROUPS, held).flatMap((g) => g.items)].map((i) => i.href);
      expect(new Set(hrefs).size, code).toBe(hrefs.length);
    }
  });

  it('each role-specific group is seen only by holders of its roles (a customer sees none)', () => {
    expect(visibleRoleGroups(ROLE_GROUPS, [{ roleCode: 'CUSTOMER', status: 'APPROVED' }])).toEqual([]);
    for (const g of ROLE_GROUPS.filter((x) => x.requires.length > 0)) {
      for (const code of Object.keys(ROLE_DEFINITIONS)) {
        const seen = visibleRoleGroups(ROLE_GROUPS, [{ roleCode: code as HeldRole['roleCode'], status: 'APPROVED' }]).some((x) => x.heading === g.heading);
        expect(seen, `${g.heading} for ${code}`).toBe((g.requires as readonly string[]).includes(code));
      }
    }
  });

  it('a role held with several approvals keeps every one of its own groups (no role replaces another)', () => {
    const all = Object.keys(ROLE_DEFINITIONS).map((c) => ({ roleCode: c as HeldRole['roleCode'], status: 'APPROVED' }));
    const shown = visibleRoleGroups(ROLE_GROUPS, all).map((g) => g.heading);
    expect(shown).toEqual(ROLE_GROUPS.filter((g) => g.requires.length > 0).map((g) => g.heading));
  });
});

/**
 * PUBLIC pages a menu may link to. They are deliberately NOT in the dashboard shell
 * (an anonymous visitor must be able to open them, and the shell redirects to
 * /login), so they are exempt from the shell rule below. Adding to this list is
 * a decision that the page is public; /companies = the public employer directory.
 */
const PUBLIC_PAGES = new Set(['/companies']);

describe('base nav items outside /dashboard keep the sidebar (WS-D D1)', () => {
  it('each one sits under a layout that renders the dashboard shell', () => {
    const outside = [...BASE_NAV, ...ROLE_GROUPS.flatMap((g) => g.items)].filter((i) => !i.href.startsWith('/dashboard') && !PUBLIC_PAGES.has(i.href));
    expect(outside.length).toBeGreaterThan(0);
    const bare = outside
      .filter((i) => {
        const seg = i.href.split('/')[1] ?? '';
        const file = path.join(appDir, seg, 'layout.tsx');
        return !existsSync(file) || !/dashboard\/layout/.test(readFileSync(file, 'utf8'));
      })
      .map((i) => i.href);
    expect(bare).toEqual([]);
  });
});
