import { expect } from '@playwright/test';
import { defineRealEstateContrastSpec, SEED, seeText, firstLinkHref } from '../support/realestate-contrast';

/**
 * Real Estate contrast coverage (god, 2026-11-29): every page where the
 * dark-on-dark text defect appeared was a page with no contrast spec. The
 * content precondition below makes an UNSEEDED database FAIL this spec
 * instead of sweeping an empty page. Fixtures: seed-uat-roles.ts
 * (seedRealEstate). A violation found here is FIXED, never baselined.
 */
defineRealEstateContrastSpec({
  route: '/properties/[slug]',
  label: "Real Estate listing detail (map, video, amenities)",
  contentSelector: "iframe[src*=\"youtube-nocookie\"]",
  contentMin: 1,
  resolve: async (page) => {
      return firstLinkHref(page, '/properties?q=House', '/properties/', ['/properties/compare', '/properties/agents/', '/properties/agencies/']);
  },
  expectContent: async (page) => {
    await seeText(page, SEED.houseTitle);
    await seeText(page, 'Swimming pool');
    await expect(page.locator('.leaflet-container').first(), 'detail map').toBeVisible({ timeout: 25_000 });
    await expect(page.locator('iframe[src*="youtube-nocookie"]').first(), 'video embed').toBeAttached();
  },
});
