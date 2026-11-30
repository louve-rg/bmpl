import { defineRealEstateContrastSpec, SEED, seeText, firstLinkHref } from '../support/realestate-contrast';

/**
 * Real Estate contrast coverage (god, 2026-11-29): every page where the
 * dark-on-dark text defect appeared was a page with no contrast spec. The
 * content precondition below makes an UNSEEDED database FAIL this spec
 * instead of sweeping an empty page. Fixtures: seed-uat-roles.ts
 * (seedRealEstate). A violation found here is FIXED, never baselined.
 */
defineRealEstateContrastSpec({
  route: '/properties/agents/[slug]',
  label: "Real Estate public agent page",
  contentSelector: "a:has-text(\"UAT Walkthrough\")",
  contentMin: 1,
  resolve: async (page) => {
      const detail = await firstLinkHref(page, '/properties?q=House', '/properties/', ['/properties/compare', '/properties/agents/', '/properties/agencies/']);
      return firstLinkHref(page, detail, '/properties/agents/');
  },
  expectContent: async (page) => {
    await seeText(page, SEED.agentName);
  },
  minTextElements: 20,
});
