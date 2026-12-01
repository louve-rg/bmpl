import type { RoleCode } from './roles';

/**
 * Which roles surface which navigation section — the ONE copy of that rule.
 *
 * Web (`apps/web/lib/dashboard-nav-items.ts`) and mobile (`apps/mobile/lib/nav.ts`)
 * both take their `requires` from here; each keeps only its own presentation
 * (headings, items, order, routes). A section is shown to a user holding ANY of
 * its roles APPROVED, whatever their active role. An empty list means "never
 * shown on roles alone" (Terminal appears only through a staff-membership
 * override), not "everyone".
 *
 * Menu visibility is NOT authorization: the API re-checks every request.
 */
export const SECTION_ROLES = {
  /** Mobile "Shop". Not a web sidebar group; CUSTOMER is granted to every account. */
  customer: ['CUSTOMER'],
  // JOB_SEEKER is a presentation marker, granted the moment someone first saves a
  // job, applies, or writes a profile (`job-seeker.service.ts`) — it is never read
  // for authorization anywhere in apps/api. This entry is deliberately narrower
  // than the job-seeker API's own guard (CUSTOMER, i.e. any signed-in account):
  // it hides the section until someone has engaged, rather than showing it to
  // every vendor, driver and property owner from day one.
  'belize-connect': ['JOB_SEEKER'],
  'real-estate': ['PROPERTY_OWNER', 'REAL_ESTATE_AGENT'],
  driver: ['DELIVERY_DRIVER'],
  'passenger-driver': ['PASSENGER_DRIVER'],
  'passenger-operator': ['PASSENGER_PROVIDER'],
  carrier: ['SHIPPING_PROVIDER'],
  terminal: [],
  vendor: ['VENDOR'],
  employer: ['EMPLOYER'],
  'property-owner': ['PROPERTY_OWNER'],
  'real-estate-agent': ['REAL_ESTATE_AGENT'],
  marketing: ['VENDOR', 'EMPLOYER', 'PROPERTY_OWNER', 'REAL_ESTATE_AGENT'],
} as const satisfies Record<string, readonly RoleCode[]>;

export type RoleSectionId = keyof typeof SECTION_ROLES;

/** The roles that surface a section, as a plain readonly list. */
export function sectionRoles(id: RoleSectionId): readonly RoleCode[] {
  return SECTION_ROLES[id];
}
