import { describe, expect, it } from 'vitest';
import {
  createCategorySchema,
  createVendorProfileSchema,
  moderationDecisionSchema,
  moneyMinorSchema,
  productSortSchema,
  productStatusSchema,
  slugSchema,
  updateCategorySchema,
  vendorApprovalStatusSchema,
  vendorHoursSchema,
  createProductSchema,
  productQuerySchema,
  productImageConfirmSchema,
  imageReorderSchema,
  createVariantSchema,
  inventoryAdjustSchema,
  inventorySettingsSchema,
  vendorQuerySchema,
  orderAddressSchema,
  savedAddressSchema,
  savedAddressUpdateSchema,
} from './marketplace';
import { timeOfDaySchema } from './common';
import { UNLOCATABLE_ADDRESS_MESSAGE } from '@bmpl/shared';

describe('slugSchema', () => {
  it('accepts valid slugs', () => {
    expect(slugSchema.parse('deshawn-corner-store')).toBe('deshawn-corner-store');
    expect(slugSchema.parse('AB12')).toBe('ab12'); // lowercased
  });

  it('rejects invalid slugs', () => {
    expect(slugSchema.safeParse('-bad').success).toBe(false);
    expect(slugSchema.safeParse('bad-').success).toBe(false);
    expect(slugSchema.safeParse('has space').success).toBe(false);
    expect(slugSchema.safeParse('x').success).toBe(false); // too short
  });
});

describe('moneyMinorSchema', () => {
  it('coerces and validates integer minor units', () => {
    expect(moneyMinorSchema.parse('1999')).toBe(1999);
    expect(moneyMinorSchema.parse(0)).toBe(0);
  });

  it('rejects negatives and non-integers', () => {
    expect(moneyMinorSchema.safeParse(-1).success).toBe(false);
    expect(moneyMinorSchema.safeParse(9.99).success).toBe(false);
  });

  it('accepts the platform money ceiling and rejects one cent over it', () => {
    expect(moneyMinorSchema.safeParse(100_000_000).success).toBe(true);
    expect(moneyMinorSchema.safeParse(100_000_001).success).toBe(false);
  });
});

describe('enum + helper schemas', () => {
  it('validate against the shared vocabularies', () => {
    expect(vendorApprovalStatusSchema.parse('APPROVED')).toBe('APPROVED');
    expect(productStatusSchema.safeParse('PENDING_REVIEW').success).toBe(true);
    expect(productStatusSchema.safeParse('LIVE').success).toBe(false);
    expect(productSortSchema.parse('price_asc')).toBe('price_asc');
  });

  it('timeOfDaySchema enforces HH:MM', () => {
    expect(timeOfDaySchema.parse('09:30')).toBe('09:30');
    expect(timeOfDaySchema.safeParse('9:30').success).toBe(false);
    expect(timeOfDaySchema.safeParse('24:00').success).toBe(false);
  });

  it('moderationDecisionSchema allows an optional note', () => {
    expect(moderationDecisionSchema.parse({})).toEqual({});
    expect(moderationDecisionSchema.parse({ note: 'looks good' })).toEqual({ note: 'looks good' });
  });
});

describe('category schemas (M1)', () => {
  it('createCategorySchema applies sensible defaults', () => {
    const v = createCategorySchema.parse({ name: 'Electronics' });
    expect(v).toMatchObject({ name: 'Electronics', featured: false, isVisible: true, sortOrder: 0 });
  });

  it('createCategorySchema requires a name and validates an explicit slug', () => {
    expect(createCategorySchema.safeParse({ name: '' }).success).toBe(false);
    expect(createCategorySchema.safeParse({ name: 'X', slug: 'Bad Slug' }).success).toBe(false);
    expect(createCategorySchema.parse({ name: 'X', slug: 'good-slug' }).slug).toBe('good-slug');
  });

  it('updateCategorySchema rejects an empty patch but allows partial fields', () => {
    expect(updateCategorySchema.safeParse({}).success).toBe(false);
    expect(updateCategorySchema.parse({ featured: true })).toEqual({ featured: true });
    expect(updateCategorySchema.parse({ parentId: null })).toEqual({ parentId: null });
  });
});

describe('vendor schemas (M2)', () => {
  it('createVendorProfileSchema requires a name and valid email', () => {
    expect(createVendorProfileSchema.safeParse({ businessName: 'X', contactEmail: 'a@b.co' }).success).toBe(false); // name too short
    expect(createVendorProfileSchema.safeParse({ businessName: 'My Shop', contactEmail: 'nope' }).success).toBe(false);
    const ok = createVendorProfileSchema.parse({ businessName: 'My Shop', contactEmail: 'A@B.CO' });
    expect(ok.contactEmail).toBe('a@b.co');
  });

  it('vendorHoursSchema enforces open<close and unique days', () => {
    expect(
      vendorHoursSchema.safeParse({ hours: [{ dayOfWeek: 1, isClosed: false, openTime: '17:00', closeTime: '09:00' }] }).success,
    ).toBe(false);
    expect(
      vendorHoursSchema.safeParse({
        hours: [
          { dayOfWeek: 1, isClosed: false, openTime: '09:00', closeTime: '17:00' },
          { dayOfWeek: 1, isClosed: true },
        ],
      }).success,
    ).toBe(false); // duplicate day
    expect(
      vendorHoursSchema.safeParse({ hours: [{ dayOfWeek: 2, isClosed: true }] }).success,
    ).toBe(true);
  });
});

describe('product schemas (M4)', () => {
  const base = { title: 'Earbuds', sku: 'WE-1', categoryId: 'clabcabcabcabcabcabcabca', priceMinor: 1000 };

  it('createProductSchema requires core fields and defaults featured=false', () => {
    const ok = createProductSchema.parse(base);
    expect(ok.featured).toBe(false);
    expect(createProductSchema.safeParse({ ...base, title: 'x' }).success).toBe(false); // title min 2
    expect(createProductSchema.safeParse({ title: 'X2', sku: 'S', priceMinor: 10 }).success).toBe(false); // missing category
  });

  it('rejects a sale price above the price', () => {
    expect(createProductSchema.safeParse({ ...base, salePriceMinor: 2000 }).success).toBe(false);
    expect(createProductSchema.safeParse({ ...base, salePriceMinor: 500 }).success).toBe(true);
  });

  it('productQuerySchema applies pagination + sort defaults', () => {
    const q = productQuerySchema.parse({});
    expect(q).toMatchObject({ sort: 'newest', page: 1, pageSize: 24 });
    expect(productQuerySchema.parse({ page: '3', sort: 'price_asc' })).toMatchObject({ page: 3, sort: 'price_asc' });
  });

  it('productQuerySchema coerces filters (price/inStock/featured)', () => {
    const q = productQuerySchema.parse({ priceMin: '1000', priceMax: '5000', inStock: 'true', featured: 'true' });
    expect(q).toMatchObject({ priceMin: 1000, priceMax: 5000, inStock: true, featured: true });
    expect(productQuerySchema.safeParse({ pageSize: '999' }).success).toBe(false); // max 48
  });

  it('productQuerySchema treats the WORD "false" as false for inStock and featured', () => {
    // z.coerce.boolean() would say true here, because Boolean('false') is true.
    expect(productQuerySchema.parse({ inStock: 'false' }).inStock).toBe(false);
    expect(productQuerySchema.parse({ featured: 'false' }).featured).toBe(false);
    expect(productQuerySchema.parse({ inStock: '0' }).inStock).toBe(false);
    expect(productQuerySchema.parse({ featured: '0' }).featured).toBe(false);
  });
});

describe('product image schemas (M5)', () => {
  it('productImageConfirmSchema requires a key, allows optional dims/text', () => {
    expect(productImageConfirmSchema.safeParse({}).success).toBe(false);
    const ok = productImageConfirmSchema.parse({ key: 'vendors/v/products/p/x.png', width: 800, height: 600, altText: 'a' });
    expect(ok.width).toBe(800);
    expect(productImageConfirmSchema.safeParse({ key: 'k', width: -1 }).success).toBe(false);
  });

  it('imageReorderSchema requires a non-empty id list', () => {
    expect(imageReorderSchema.safeParse({ order: [] }).success).toBe(false);
    expect(imageReorderSchema.safeParse({ order: ['clabcabcabcabcabcabcabca'] }).success).toBe(true);
  });
});

describe('variant + inventory schemas (M6)', () => {
  it('createVariantSchema needs at least one option value + defaults quantity', () => {
    expect(createVariantSchema.safeParse({ optionValueIds: [] }).success).toBe(false);
    const v = createVariantSchema.parse({ optionValueIds: ['clabcabcabcabcabcabcabca'] });
    expect(v.quantity).toBe(0);
  });

  it('inventoryAdjustSchema rejects zero delta + bad reason', () => {
    expect(inventoryAdjustSchema.safeParse({ delta: 0, reason: 'RESTOCK' }).success).toBe(false);
    expect(inventoryAdjustSchema.safeParse({ delta: 5, reason: 'NONSENSE' }).success).toBe(false);
    expect(inventoryAdjustSchema.parse({ delta: -2, reason: 'CORRECTION' }).delta).toBe(-2);
  });

  it('inventorySettingsSchema requires at least one field', () => {
    expect(inventorySettingsSchema.safeParse({}).success).toBe(false);
    expect(inventorySettingsSchema.parse({ unlimited: true })).toEqual({ unlimited: true });
  });

  it('vendorQuerySchema accepts optional q + district', () => {
    expect(vendorQuerySchema.parse({})).toEqual({});
    expect(vendorQuerySchema.parse({ q: 'shop', district: 'CAYO' })).toMatchObject({ q: 'shop', district: 'CAYO' });
    expect(vendorQuerySchema.safeParse({ district: 'ATLANTIS' }).success).toBe(false);
  });
});

/**
 * A delivery address is written down OR pinned. Either one alone is complete.
 *
 * These tests exist because checkout used to demand both. A customer who
 * dropped a pin on their own doorstep — the most precise thing they can
 * possibly give us — was told the address was missing and could not check out.
 *
 * The town stays required either way. It is not location detail: it prices the
 * delivery and matches the driver, and a pin is not allowed to imply it.
 */
describe('orderAddressSchema — an address is written OR pinned (M10)', () => {
  const BELIZE_CITY = { latitude: 17.4995, longitude: -88.1976 };
  const base = { fullName: 'Edward Flowers', phone: '501-600-1234', city: 'Belize City', district: 'BELIZE' };

  it('accepts a pin with no street address at all', () => {
    const r = orderAddressSchema.safeParse({ ...base, ...BELIZE_CITY });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.addressLine1).toBeUndefined();
      expect(r.data.latitude).toBe(BELIZE_CITY.latitude);
    }
  });

  it('accepts a written address with no pin', () => {
    expect(orderAddressSchema.safeParse({ ...base, addressLine1: '12 Queen Street' }).success).toBe(true);
  });

  it('rejects an address that is neither written nor pinned, and names both ways out', () => {
    const r = orderAddressSchema.safeParse(base);
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues[0]!.message).toBe(UNLOCATABLE_ADDRESS_MESSAGE);
      // Never "address required" at someone who supplied a pin — the message has
      // to say what is actually missing.
      expect(r.error.issues[0]!.message).toContain('drop a pin');
    }
  });

  it('still wants the town, because a pin does not price a delivery', () => {
    expect(orderAddressSchema.safeParse({ ...base, city: '', ...BELIZE_CITY }).success).toBe(false);
  });

  it('still refuses half a pin and a pin outside Belize', () => {
    expect(orderAddressSchema.safeParse({ ...base, latitude: BELIZE_CITY.latitude }).success).toBe(false);
    expect(orderAddressSchema.safeParse({ ...base, latitude: 40.7, longitude: -74 }).success).toBe(false);
  });

  it('still requires a name and a district — a pin does not say who to hand it to', () => {
    expect(orderAddressSchema.safeParse({ ...base, fullName: '', ...BELIZE_CITY }).success).toBe(false);
    const { district: _omitted, ...noDistrict } = base;
    expect(orderAddressSchema.safeParse({ ...noDistrict, ...BELIZE_CITY }).success).toBe(false);
  });

  it('carries a landmark through (MDF-533)', () => {
    const r = orderAddressSchema.safeParse({ ...base, ...BELIZE_CITY, landmark: 'Behind the blue gate' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.landmark).toBe('Behind the blue gate');
  });
});

/**
 * A saved address is written OR pinned, same rule as orderAddressSchema
 * (MDF-485). The update schema is a PATCH — partial by definition — so it is
 * only expected to enforce the pin-pair and Belize-bounds rules; full
 * locatability-after-merge is AddressesService's job, not the schema's.
 */
describe('savedAddressSchema — pin-first Belize addresses (MDF-485)', () => {
  const BELIZE_CITY = { latitude: 17.4995, longitude: -88.1976 };
  const base = { label: 'Home', fullName: 'Edward Flowers', phone: '501-600-1234', city: 'Belize City', district: 'BELIZE' as const };

  it('accepts a pin with no street address at all', () => {
    const r = savedAddressSchema.safeParse({ ...base, ...BELIZE_CITY });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.addressLine1).toBeUndefined();
  });

  it('accepts a written address with no pin', () => {
    expect(savedAddressSchema.safeParse({ ...base, addressLine1: '12 Queen Street' }).success).toBe(true);
  });

  it('rejects an address that is neither written nor pinned', () => {
    const r = savedAddressSchema.safeParse(base);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]!.message).toBe(UNLOCATABLE_ADDRESS_MESSAGE);
  });

  it('still refuses half a pin and a pin outside Belize', () => {
    expect(savedAddressSchema.safeParse({ ...base, latitude: BELIZE_CITY.latitude }).success).toBe(false);
    expect(savedAddressSchema.safeParse({ ...base, latitude: 40.7, longitude: -74 }).success).toBe(false);
  });

  /**
   * MDF-533 (Jim's finding): `toSavedAddressPayload` (apps/web/lib/address.ts)
   * sends `addressLine1` raw-trimmed on both create and edit, with no
   * undefined conversion — a pin-only address posts `""`, never an omitted
   * key. The omitted-field case above is NOT the one production sends; this
   * is. An `.optional()` field does not accept `""` on its own, because an
   * empty string is still a string and still fails a `.min(1)`.
   */
  it('a blank street (not an omitted one) is treated the same as no street at all', () => {
    const r = savedAddressSchema.safeParse({ ...base, addressLine1: '', ...BELIZE_CITY });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.addressLine1).toBeUndefined();
  });

  it('a whitespace-only street is treated the same way', () => {
    const r = savedAddressSchema.safeParse({ ...base, addressLine1: '   ', ...BELIZE_CITY });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.addressLine1).toBeUndefined();
  });

  it('a blank street with no pin is still rejected as unlocatable, not accepted as "blank is fine"', () => {
    const r = savedAddressSchema.safeParse({ ...base, addressLine1: '' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]!.message).toBe(UNLOCATABLE_ADDRESS_MESSAGE);
  });

  it('the update schema normalises a blank street the same way', () => {
    const r = savedAddressUpdateSchema.safeParse({ addressLine1: '', ...BELIZE_CITY });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.addressLine1).toBeUndefined();
  });

  it('accepts a landmark distinct from instructions', () => {
    const r = savedAddressSchema.safeParse({ ...base, ...BELIZE_CITY, landmark: 'Behind the blue gate', instructions: 'Ring twice' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.landmark).toBe('Behind the blue gate');
      expect(r.data.instructions).toBe('Ring twice');
    }
  });

  it('does not accept pinConfirmedAt from the request — it is not a field in the schema at all', () => {
    const r = savedAddressSchema.safeParse({ ...base, addressLine1: '12 Queen Street', pinConfirmedAt: '2020-01-01T00:00:00Z' });
    expect(r.success).toBe(true);
    if (r.success) expect('pinConfirmedAt' in r.data).toBe(false);
  });

  it('the update schema is a partial patch: an empty object is valid on its own', () => {
    expect(savedAddressUpdateSchema.safeParse({}).success).toBe(true);
  });

  it('the update schema still enforces the pin pair and Belize bounds when a pin is present', () => {
    expect(savedAddressUpdateSchema.safeParse({ latitude: BELIZE_CITY.latitude }).success).toBe(false);
    expect(savedAddressUpdateSchema.safeParse({ latitude: 40.7, longitude: -74 }).success).toBe(false);
    expect(savedAddressUpdateSchema.safeParse({ ...BELIZE_CITY }).success).toBe(true);
  });

  /**
   * Owner ruling (MDF-533): the same blank-to-absent normalisation applies to
   * addressLine2, landmark and instructions — toSavedAddressPayload trims all
   * of them, and the API, not the client, is the one place that must be
   * robust to a blank meaning "nothing here" for every caller.
   */
  it('a blank addressLine2, landmark or instructions normalises to absent, not an empty string', () => {
    const r = savedAddressSchema.safeParse({ ...base, addressLine1: '12 Queen Street', addressLine2: '', landmark: '', instructions: '' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.addressLine2).toBeUndefined();
      expect(r.data.landmark).toBeUndefined();
      expect(r.data.instructions).toBeUndefined();
    }
  });
});
