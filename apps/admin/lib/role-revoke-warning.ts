import { ROLE_DEFINITIONS, type RoleCode } from '@bmpl/shared';

export interface HeldRoleLite {
  roleCode: RoleCode;
  status: string;
}

/**
 * Labels of the OTHER roles this account holds that revoking CUSTOMER can leave
 * half-working: approved, non-admin, not CUSTOMER itself. (Verified live by QA
 * for job seeker and delivery driver; by code for passenger-driver,
 * passenger-provider and carrier surfaces: many APIs are keyed on CUSTOMER
 * while the sidebar groups are keyed on the specific role.)
 */
export function rolesAtRiskOfCustomerRevoke(roles: readonly HeldRoleLite[]): string[] {
  return roles
    .filter((r) => r.roleCode !== 'CUSTOMER' && r.status === 'APPROVED' && !ROLE_DEFINITIONS[r.roleCode]?.isAdminRole)
    .map((r) => ROLE_DEFINITIONS[r.roleCode]?.label ?? r.roleCode);
}

/**
 * The warning shown before a CUSTOMER revoke, or null when there is nothing to
 * warn about. It is a WARNING, not a block: the admin may have a good reason,
 * and the copy must not suggest the action is forbidden.
 */
export function customerRevokeWarning(roles: readonly HeldRoleLite[]): string | null {
  const atRisk = rolesAtRiskOfCustomerRevoke(roles);
  if (atRisk.length === 0) return null;
  return [
    `This account also holds: ${atRisk.join(', ')}.`,
    'Several features of those workspaces are built on the Customer role. If you revoke Customer, those workspaces may still appear in the person’s menu but some pages can fail to load or show incomplete screens.',
    'You can still go ahead if that is what you intend. Continue to revoke Customer?',
  ].join('\n\n');
}
