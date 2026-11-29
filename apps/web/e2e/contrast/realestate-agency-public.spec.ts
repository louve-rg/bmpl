import { defineRealEstateContrastSpec, SEED, seeText } from '../support/realestate-contrast';

/**
 * Real Estate contrast coverage (god, 2026-11-29): every page where the
 * dark-on-dark text defect appeared was a page with no contrast spec. The
 * content precondition below makes an UNSEEDED database FAIL this spec
 * instead of sweeping an empty page. Fixtures: seed-uat-roles.ts
 * (seedRealEstate). A violation found here is FIXED, never baselined.
 *
 * Reached by its slug directly (the slug is derived from the seeded agency
 * name): no public path links a listing to this agency today -- the API has
 * no way to attach an agent profile to an agency (RealEstateAgentProfile.
 * agencyId is never written), so the listing grid on this page is
 * legitimately EMPTY by construction, not by an unseeded database. The
 * agency profile itself (name, description, contact) IS seeded and asserted.
 */
defineRealEstateContrastSpec({
  route: '/properties/agencies/[slug] (empty state)',
  label: 'Real Estate public agency page (profile seeded; listing grid empty by construction)',
  emptyStateByDesign: {
    text: 'No active listings',
    unexpectedContent: 'main a[href^="/properties/"]:not([href^="/properties/agencies"]):not([href^="/properties/agents"]):not([href="/properties/compare"])',
  },
  resolve: async () => '/properties/agencies/uat-walkthrough-realty',
  expectContent: async (page) => {
    await seeText(page, SEED.agencyName);
  },
  minTextElements: 15,
});
