import { defineRealEstateContrastSpec, SEED, seeText } from '../support/realestate-contrast';

/**
 * Real Estate contrast coverage (god, 2026-11-29): every page where the
 * dark-on-dark text defect appeared was a page with no contrast spec. The
 * content precondition below makes an UNSEEDED database FAIL this spec
 * instead of sweeping an empty page. Fixtures: seed-uat-roles.ts
 * (seedRealEstate). A violation found here is FIXED, never baselined.
 */
defineRealEstateContrastSpec({
  route: '/properties/compare',
  label: "Real Estate compare, two seeded listings",
  contentSelector: "a:has-text(\"UAT Walkthrough\")",
  contentMin: 2,
  resolve: async (page) => {
      await page.goto('/properties');
      await seeText(page, SEED.houseTitle);
      const hrefs = await page.$$eval('a[href^="/properties/"]', (as) => as.map((a) => a.getAttribute('href') ?? ''));
      const slugs = [...new Set(hrefs.filter((h) => h.split('/').length === 3 && !['/properties/compare', '/properties/agents', '/properties/agencies'].includes(h)))].slice(0, 2).map((h) => h.split('/')[2]);
      if (slugs.length < 2) throw new Error('Need two seeded published listings on /properties to compare.');
      return `/properties/compare?slugs=${slugs.join(',')}`;
  },
  expectContent: async (page) => {
    await seeText(page, SEED.houseTitle);
    await seeText(page, SEED.flatTitle);
    await seeText(page, 'Floor area');
    await seeText(page, 'Swimming pool');
  },
});
