/**
 * Which side-menu entries a signed-in admin is offered.
 *
 * Menu visibility is NOT authorization: the API's PermissionsGuard still decides every
 * request. This only stops the menu offering an entry whose landing screen the account
 * cannot load (it would open onto a refusal). It never grants anything.
 *
 * `MENU_REQUIRES` lists the entries whose landing route needs a specific permission that
 * some admin roles do not hold (e.g. SUPPORT_AGENT). An entry listed here shows only when
 * the viewer holds at least one of its permissions. An entry NOT listed is always shown,
 * so adding a gate here can only hide an entry from accounts that lack the permission and
 * can never change what any other account sees.
 */
export const MENU_REQUIRES: Record<string, readonly string[]> = {
  '/dashboard/ops': ['ops.read'], // ops.controller: every route
  '/dashboard/avatars': ['avatars.moderate'], // the queue GET (no read-only permission exists)
  '/dashboard/analytics': ['analytics.read'], // deliberately not for support (revenue-sensitive)
  '/dashboard/categories': ['categories.manage'], // every route incl. the list GET (no read permission exists)
};

/**
 * `held` is the /me adminPermissions list, or null while it is loading / if it could not be
 * loaded. When it is unknown every entry is offered: the menu must not hide things on a
 * transient failure, and the API refuses what the account cannot do either way.
 */
export function isMenuEntryVisible(href: string, held: readonly string[] | null): boolean {
  const needs = MENU_REQUIRES[href];
  if (!needs || held === null) return true;
  return needs.some((p) => held.includes(p));
}
