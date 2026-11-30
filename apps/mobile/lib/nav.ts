/**
 * Role-aware navigation model for the mobile shell. Pure — no React Native.
 *
 * The role CHECK is @bmpl/authorization (`hasAnyApprovedRole`) — the same
 * primitive the API guards call. This file adds only the presentation list:
 * which audience sections exist. WHICH ROLES surface each comes from
 * `SECTION_ROLES` in @bmpl/shared — the same table web's sidebar uses — so the
 * two cannot disagree.
 *
 * Two rules the tests pin:
 *  1. A section is visible when the user holds ANY of its roles APPROVED —
 *     independent of the ACTIVE role. One role's navigation never suppresses
 *     another's: a customer-and-driver sees both.
 *  2. Visibility is NOT authorization. This only decides what is shown; the
 *     API stays authoritative and re-checks every request.
 */
import { hasAnyApprovedRole, type AuthzSubject } from '@bmpl/authorization';
import { ROLE_STATUSES, SECTION_ROLES, type RoleCode, type RoleSectionId, type RoleStatus } from '@bmpl/shared';

export type SectionId = 'customer' | 'driver' | 'connect' | 'realestate';

export interface NavSection {
  id: SectionId;
  title: string;
  /** The shared catalog entry whose roles surface this section. */
  sectionId: RoleSectionId;
  /** Roles that surface this section (always SECTION_ROLES[sectionId], never hand-written). */
  requires: readonly RoleCode[];
  /**
   * The role that must be ACTIVE for this section's API calls to work, when
   * the API needs one (today only the driver feed). The section still shows
   * without it — the screen offers the switch instead of hiding.
   */
  needsActiveRole?: RoleCode;
}

const section = (id: SectionId, title: string, sectionId: RoleSectionId, needsActiveRole?: RoleCode): NavSection => ({
  id,
  title,
  sectionId,
  requires: SECTION_ROLES[sectionId],
  needsActiveRole,
});

export const NAV_SECTIONS: readonly NavSection[] = [
  section('customer', 'Shop', 'customer'),
  section('driver', 'Driver', 'driver', 'DELIVERY_DRIVER'),
  section('connect', 'Belize Connect', 'belize-connect'),
  section('realestate', 'Real Estate', 'real-estate'),
];

/** The slice of `MeView` the shell needs (status is a free-form string on the wire). */
export interface NavUser {
  id: string;
  activeRole: RoleCode | null;
  roles: ReadonlyArray<{ roleCode: RoleCode; status: string }>;
}

function subjectOf(me: NavUser): AuthzSubject {
  const known = ROLE_STATUSES as readonly string[];
  return {
    userId: me.id,
    // An unrecognised status is dropped, never treated as approved.
    roles: me.roles
      .filter((r) => known.includes(r.status))
      .map((r) => ({ roleCode: r.roleCode, status: r.status as RoleStatus })),
    permissions: [],
  };
}

export function visibleSections(me: NavUser | null): NavSection[] {
  if (!me) return [];
  const subject = subjectOf(me);
  return NAV_SECTIONS.filter((s) => s.requires.length > 0 && hasAnyApprovedRole(subject, [...s.requires]));
}

/** True when the section is shown but its API needs a different active role first. */
export function needsRoleSwitch(section: NavSection, me: NavUser): boolean {
  return !!section.needsActiveRole && me.activeRole !== section.needsActiveRole;
}
