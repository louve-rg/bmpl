import { defineRealEstateContrastSpec, SEED, seeText } from '../support/realestate-contrast';

/**
 * Real Estate contrast coverage (god, 2026-11-29): every page where the
 * dark-on-dark text defect appeared was a page with no contrast spec. The
 * content precondition below makes an UNSEEDED database FAIL this spec
 * instead of sweeping an empty page. Fixtures: seed-uat-roles.ts
 * (seedRealEstate). A violation found here is FIXED, never baselined.
 */
defineRealEstateContrastSpec({
  route: '/properties',
  label: "Real Estate search with seeded results",
  contentSelector: "a:has-text(\"UAT Walkthrough\")",
  contentMin: 2,
  expectContent: async (page) => {
    await seeText(page, SEED.houseTitle);
    await seeText(page, SEED.flatTitle);
  },
});
