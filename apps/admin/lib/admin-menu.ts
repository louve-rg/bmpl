/**
 * The admin side menu, and which entries a signed-in admin is offered.
 *
 * Menu visibility is NOT authorization: the API's PermissionsGuard still decides every
 * request. This only stops the menu offering an entry whose landing screen the account
 * cannot load (it would open onto a refusal). It never grants anything.
 *
 * The requirement lives ON the entry. When you add a screen, set `permission` to the
 * permission its landing route needs (any one of `permissions` if several would do); an
 * entry with neither is shown to every admin. Add it when the landing route is guarded by
 * a permission that some admin role (e.g. SUPPORT_AGENT) does not hold.
 */
export interface NavItem {
  label: string;
  href: string;
  icon: string;
  /** Shown only to accounts holding this permission. */
  permission?: string;
  /** Shown only to accounts holding at least one of these. */
  permissions?: readonly string[];
}

export const ADMIN_NAV: NavItem[] = [
  { label: 'Overview', href: '/dashboard', icon: 'M4 13h6V4H4v9Zm0 7h6v-5H4v5Zm10 0h6V11h-6v9Zm0-16v5h6V4h-6Z' },
  { label: 'Operations', href: '/dashboard/ops', icon: 'M10.3 3.2 9.9 5a7 7 0 0 0-1.7 1l-1.8-.6-1.7 3 1.4 1.2a7 7 0 0 0 0 2l-1.4 1.2 1.7 3 1.8-.6a7 7 0 0 0 1.7 1l.4 1.8h3.4l.4-1.8a7 7 0 0 0 1.7-1l1.8.6 1.7-3-1.4-1.2a7 7 0 0 0 0-2l1.4-1.2-1.7-3-1.8.6a7 7 0 0 0-1.7-1l-.4-1.8h-3.4ZM12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6Z', permission: 'ops.read' },
  { label: 'Notifications', href: '/dashboard/notifications', icon: 'M12 3a6 6 0 0 0-6 6v3l-2 3h16l-2-3V9a6 6 0 0 0-6-6ZM9 19a3 3 0 0 0 6 0' },
  { label: 'Support', href: '/dashboard/support', icon: 'M4 5h16v10H7l-3 3V5Z' },
  { label: 'Reviews', href: '/dashboard/reviews', icon: 'M12 3l2.6 5.3 5.9.9-4.2 4.1 1 5.8-5.3-2.8-5.3 2.8 1-5.8L3.5 9.2l5.9-.9L12 3Z' },
  { label: 'Belize Connect', href: '/dashboard/jobs', icon: 'M4 7h16v12H4zM9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M4 12h16' },
  { label: 'Real Estate', href: '/dashboard/properties', icon: 'M4 11l8-6 8 6M6 10v9h12v-9M10 19v-5h4v5' },
  { label: 'Marketing', href: '/dashboard/marketing', icon: 'M3 11v2a1 1 0 0 0 1 1h3l4 4V6L7 10H4a1 1 0 0 0-1 1Zm13-3a5 5 0 0 1 0 8M18 5a9 9 0 0 1 0 14' },
  { label: 'Applications', href: '/dashboard/applications', icon: 'M6 3h9l4 4v14H6V3Zm9 0v4h4M9 12h6M9 16h6' },
  { label: 'Profile Photos', href: '/dashboard/avatars', icon: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 8a7 7 0 0 1 14 0M3 3h4M3 3v4M21 3h-4M21 3v4M3 21h4M3 21v-4M21 21h-4M21 21v-4', permission: 'avatars.moderate' },
  { label: 'Users', href: '/dashboard/users', icon: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-6 8a6 6 0 0 1 12 0M17 11a3 3 0 0 0 0-6M22 19a6 6 0 0 0-4-5.7' },
  { label: 'Vendors', href: '/dashboard/vendors', icon: 'M4 8h16l-1 3H5L4 8Zm1 3v9h14v-9M9 20v-5h6v5' },
  { label: 'Drivers', href: '/dashboard/drivers', icon: 'M3 7h11v9H3z M14 10h4l3 3v3h-7' },
  { label: 'Dispatch', href: '/dashboard/dispatch', icon: 'M3 7h11v9H3z M14 10h4l3 3v3h-7' },
  { label: 'Logistics', href: '/dashboard/logistics', icon: 'M3 8h11v8H3zM14 11h4l3 3v2h-7zM6.5 19a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm11 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z' },
  { label: 'Passengers', href: '/dashboard/passengers', icon: 'M16 11a4 4 0 1 0-8 0M4 21a8 8 0 0 1 16 0M12 3v4' },
  { label: 'Products', href: '/dashboard/products', icon: 'M4 7l8-4 8 4-8 4-8-4Zm0 0v10l8 4 8-4V7' },
  { label: 'Orders', href: '/dashboard/orders', icon: 'M6 3h12l1 4H5l1-4Zm-1 4v13h14V7M9 11h6' },
  { label: 'Payments', href: '/dashboard/payments', icon: 'M3 6h18v12H3zM3 10h18' },
  { label: 'Wallet', href: '/dashboard/wallet', icon: 'M3 7h18v12H3zM17 12h2M3 10h14a2 2 0 0 1 2 2' },
  { label: 'Settlements', href: '/dashboard/settlements', icon: 'M3 6h18v12H3z M3 10h18' },
  { label: 'Analytics', href: '/dashboard/analytics', icon: 'M4 20V4M4 20h16M8 20v-6M13 20V9M18 20v-9', permission: 'analytics.read' },
  { label: 'Categories', href: '/dashboard/categories', icon: 'M4 5h7v7H4zM13 5h7v7h-7zM4 14h7v5H4zM13 14h7v5h-7z', permission: 'categories.manage' },
  { label: 'Audit Log', href: '/dashboard/audit', icon: 'M5 4h11l3 3v13H5zM9 12l2 2 4-4' },
];

/**
 * `held` is the /me adminPermissions list, or null while it is loading / if it could not be
 * loaded. When it is unknown every entry is offered: the menu must not hide things on a
 * transient failure, and the API refuses what the account cannot do either way.
 */
export function isMenuEntryVisible(item: NavItem, held: readonly string[] | null): boolean {
  const needs = item.permissions ?? (item.permission ? [item.permission] : null);
  if (!needs || held === null) return true;
  return needs.some((p) => held.includes(p));
}
