import { describe, expect, it } from 'vitest';
import { SECTION_ROLES, type RoleCode } from '@bmpl/shared';
import { NAV_SECTIONS, sectionAction, visibleSections, type NavUser } from './nav';

const user = (roles: Array<[RoleCode, string]>, activeRole: RoleCode | null = null): NavUser => ({
  id: 'u1',
  activeRole,
  roles: roles.map(([roleCode, status]) => ({ roleCode, status })),
});
const ids = (me: NavUser | null) => visibleSections(me).map((s) => s.id);

describe('visibleSections', () => {
  it('shows nothing when signed out', () => {
    expect(ids(null)).toEqual([]);
  });

  it('shows only what the approved roles surface', () => {
    expect(ids(user([['CUSTOMER', 'APPROVED']]))).toEqual(['customer']);
  });

  it('one role never suppresses another: a customer who is also an approved driver sees both, whichever is active', () => {
    const roles: Array<[RoleCode, string]> = [
      ['CUSTOMER', 'APPROVED'],
      ['DELIVERY_DRIVER', 'APPROVED'],
    ];
    expect(ids(user(roles, 'CUSTOMER'))).toEqual(['customer', 'driver']);
    expect(ids(user(roles, 'DELIVERY_DRIVER'))).toEqual(['customer', 'driver']);
  });

  it.each(['PENDING', 'MORE_INFO_REQUIRED', 'REJECTED', 'SUSPENDED', 'REVOKED'])(
    'a %s role does not surface its section',
    (status) => {
      expect(ids(user([['CUSTOMER', 'APPROVED'], ['DELIVERY_DRIVER', status]]))).toEqual(['customer']);
    },
  );

  it('an unrecognised status is never treated as approved', () => {
    expect(ids(user([['DELIVERY_DRIVER', 'approved'], ['JOB_SEEKER', 'WHATEVER']]))).toEqual([]);
  });

  it('either of a sections roles surfaces it (real estate: owner or agent)', () => {
    expect(ids(user([['PROPERTY_OWNER', 'APPROVED']]))).toEqual(['realestate']);
    expect(ids(user([['REAL_ESTATE_AGENT', 'APPROVED']]))).toEqual(['realestate']);
  });

  it('keeps declaration order', () => {
    const all = NAV_SECTIONS.flatMap((s) => s.requires).map((r): [RoleCode, string] => [r, 'APPROVED']);
    expect(ids(user(all))).toEqual(NAV_SECTIONS.map((s) => s.id));
  });
});

describe('NAV_SECTIONS', () => {
  it('every section declares at least one role (an empty list would mean nobody, not everybody)', () => {
    for (const s of NAV_SECTIONS) expect(s.requires.length).toBeGreaterThan(0);
  });
});

describe('driver section is not gated on the ACTIVE role', () => {
  const driver = NAV_SECTIONS.find((s) => s.id === 'driver')!;

  // The API (RolesGuard) grants /driver/jobs and /driver/shipping-jobs to anyone
  // HOLDING an approved DELIVERY_DRIVER role. A stricter gate hid entitled work.
  it.each<[string, RoleCode | null]>([
    ['CUSTOMER', 'CUSTOMER'],
    ['VENDOR', 'VENDOR'],
    ['no active role', null],
    ['DELIVERY_DRIVER', 'DELIVERY_DRIVER'],
  ])('a driver whose active role is %s still sees the driver section and reaches the feed', (_n, active) => {
    const me = user([['CUSTOMER', 'APPROVED'], ['VENDOR', 'APPROVED'], ['DELIVERY_DRIVER', 'APPROVED']], active);
    expect(ids(me)).toContain('driver');
    expect(sectionAction(driver)).toEqual({ kind: 'open', href: '/jobs' });
  });

  it('a section carries no active-role requirement of any kind', () => {
    for (const s of NAV_SECTIONS) expect(Object.keys(s)).not.toContain('needsActiveRole');
  });

  it('a driver role that is not APPROVED still does not surface the section', () => {
    expect(ids(user([['CUSTOMER', 'APPROVED'], ['DELIVERY_DRIVER', 'PENDING']], 'CUSTOMER'))).not.toContain('driver');
  });
});

describe('shared role table', () => {
  it('every section takes its roles from @bmpl/shared SECTION_ROLES, never its own copy', () => {
    for (const s of NAV_SECTIONS) expect(s.requires).toEqual(SECTION_ROLES[s.sectionId]);
  });
});
