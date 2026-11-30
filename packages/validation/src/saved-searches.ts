import { z } from 'zod';

/**
 * Saved searches (Belize Connect jobs + Real Estate homes). A saved search stores the
 * same flat query keys the public GET /jobs and GET /properties accept, so a client can
 * replay it unchanged. Each kind has its own WHITELIST of keys: an unknown key is
 * rejected (never silently stored), and values are bounded scalars only.
 */
const scalar = z.union([z.string().trim().max(120), z.number().finite(), z.boolean()]);
const f = scalar.optional();

/** Keys accepted by GET /jobs (page is deliberately excluded: a saved search has no page). */
export const jobSearchFiltersSchema = z
  .object({
    q: f, category: f, district: f, city: f, employmentType: f, workArrangement: f, remote: f,
    salaryMin: f, salaryMax: f, experienceLevel: f, educationLevel: f, postedWithinDays: f,
    closingSoon: f, deadlineBefore: f, sort: f,
  })
  .strict();

/** Keys accepted by GET /properties (page, includeSold and agent/agency scoping excluded). */
export const propertySearchFiltersSchema = z
  .object({
    q: f, purpose: f, propertyType: f, district: f, locality: f, priceMin: f, priceMax: f,
    bedrooms: f, bathrooms: f, minPropertySize: f, minLandSize: f, areaUnit: f, furnishing: f, amenities: f,
    availableNow: f, reference: f, parking: f, currency: f, sort: f,
  })
  .strict();

const name = z.string().trim().min(1, 'Give this search a name.').max(80);

export const createSavedSearchSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('JOBS'), name, filters: jobSearchFiltersSchema, alertsEnabled: z.boolean().optional() }),
  z.object({ kind: z.literal('PROPERTIES'), name, filters: propertySearchFiltersSchema, alertsEnabled: z.boolean().optional() }),
]);
export type CreateSavedSearchInput = z.infer<typeof createSavedSearchSchema>;

/** The kind of an existing search cannot change, so `filters` is checked against its kind in the service. */
export const updateSavedSearchSchema = z
  .object({ name: name.optional(), filters: z.record(z.string(), scalar).optional(), alertsEnabled: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');
export type UpdateSavedSearchInput = z.infer<typeof updateSavedSearchSchema>;
