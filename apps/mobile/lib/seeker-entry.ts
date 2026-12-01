import { ROLE_DEFINITIONS } from '@bmpl/shared';
import type { ApiClient } from './http';
import type { NavUser } from './nav';

/**
 * The seeker entry layer. Web has public discovery routes (/properties, /jobs) that sit OUTSIDE
 * its role-gated dashboard menu, so a seeker browses holding no role at all. The mobile tabs
 * are gated like web's menu (`visibleSections`, deliberately unchanged), so without this a
 * customer-only account had no way in. These are navigation entries only: each opens a screen
 * that already exists, and the API (open to CUSTOMER, which every account holds) stays the
 * authority on every request. Tab screens of hidden sections stay registered (`href: null`),
 * so `/realestate` and `/connect` resolve for anyone.
 */
export interface SeekerEntry {
  label: string;
  href: string;
}

export const DISCOVERY_ENTRIES: readonly SeekerEntry[] = [
  { label: 'Browse properties', href: '/realestate' },
  { label: 'Saved properties', href: '/property-seeker/saved' },
  { label: 'Saved searches', href: '/property-seeker/saved-searches' },
  { label: 'My inquiries', href: '/property-seeker/enquiries' },
  { label: 'My viewings', href: '/property-seeker/viewings' },
  { label: 'Recently viewed', href: '/property-seeker/recent' },
  { label: 'Browse jobs', href: '/connect' },
];

/**
 * Offer the Belize Connect opt-in only to someone with NO Job Seeker role row at all (an
 * existing one, in any status, makes the API refuse: "already have ... or a pending request",
 * and a revoked one never comes back by asking), and only while the role needs no approval.
 */
export function canOptInToBelizeConnect(me: Pick<NavUser, 'roles'>): boolean {
  return !ROLE_DEFINITIONS.JOB_SEEKER.requiresApproval && !me.roles.some((r) => r.roleCode === 'JOB_SEEKER');
}

export const BELIZE_CONNECT_OPT_IN_NOTE = ROLE_DEFINITIONS.JOB_SEEKER.description;

/** The call web's My Roles page makes for a role with no documents (POST /roles/applications). */
export const optInToBelizeConnect = (api: Pick<ApiClient, 'post'>) =>
  api.post<unknown>('/roles/applications', { roleCode: 'JOB_SEEKER', documentKeys: [] });
