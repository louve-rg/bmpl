import { z } from 'zod';
import {
  DISTRICTS,
  CURRENCIES,
  LISTING_PURPOSES,
  PROPERTY_TYPES,
  FURNISHINGS,
  TENURES,
  LOCATION_VISIBILITIES,
  RENTAL_PERIODS,
  AREA_UNITS,
  AGENT_SPECIALTIES,
  PROPERTY_DOCUMENT_KINDS,
  PROPERTY_ENQUIRY_TYPES,
  VIEWING_REQUEST_STATUSES,
  PROPERTY_REPORT_REASONS,
  belizeCalendarDate,
  ABSOLUTE_MONEY_CEILING_MINOR,
} from '@bmpl/shared';

const CONTROL = new RegExp('[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F]', 'g');
const clean = (s: string) => s.replace(CONTROL, '').trim();
const text = (min: number, max: number) => z.string().transform(clean).pipe(z.string().min(min).max(max));
const optText = (max: number) => z.string().transform(clean).pipe(z.string().max(max)).transform((s) => (s === '' ? null : s)).nullable().optional();
const cuid = z.string().cuid2().or(z.string().cuid());
const district = z.enum(DISTRICTS);
const moneyMinor = z.coerce.number().int().min(0).max(ABSOLUTE_MONEY_CEILING_MINOR);
const count = z.coerce.number().int().min(0).max(1000);
const area = z.coerce.number().min(0).max(100_000_000);
/** MDF-1719: priceMin/priceMax arrive in whole dollars, not minor units
 *  (see the controller's `Math.round(n.priceMax * 100)` conversion below
 *  them) — same ceiling as `moneyMinor` above, expressed in the field's
 *  own unit. */
const PRICE_FILTER_MAX_DOLLARS = ABSOLUTE_MONEY_CEILING_MINOR / 100;

/**
 * GET /properties' numeric query params. Raw query values arrive as strings (or absent);
 * a non-numeric value must be a 400 here, never reach `Number()`/`BigInt()` downstream and
 * crash as a 500 (`BigInt(NaN)` throws). Each field keeps its own bound and message so the
 * error names the exact param that was wrong.
 *
 * MDF-1719: `priceMin`/`priceMax` used to have no upper bound at all. An
 * absurdly long digit string (e.g. twenty 9s) passes `nonnegative()` —
 * `Number()` on a string that long is `Infinity`, and `Infinity >= 0` is
 * true — then reaches `property-discovery.service.ts`'s
 * `BigInt(query.priceMax)`, which throws `RangeError: Infinity ... is not
 * an integer` with nothing catching it: a real 500, not a 400. The `.max()`
 * below refuses it here, as a validation error, before `Number()`'s own
 * behavior at that scale can matter at all.
 */
export const propertySearchNumericParamsSchema = z.object({
  priceMin: z.coerce.number({ invalid_type_error: 'priceMin must be a number.' }).nonnegative('priceMin cannot be negative.').max(PRICE_FILTER_MAX_DOLLARS, 'priceMin is too large.').optional(),
  priceMax: z.coerce.number({ invalid_type_error: 'priceMax must be a number.' }).nonnegative('priceMax cannot be negative.').max(PRICE_FILTER_MAX_DOLLARS, 'priceMax is too large.').optional(),
  bedrooms: z.coerce.number({ invalid_type_error: 'bedrooms must be a number.' }).int('bedrooms must be a whole number.').nonnegative('bedrooms cannot be negative.').optional(),
  bathrooms: z.coerce.number({ invalid_type_error: 'bathrooms must be a number.' }).int('bathrooms must be a whole number.').nonnegative('bathrooms cannot be negative.').optional(),
  minPropertySize: z.coerce.number({ invalid_type_error: 'minPropertySize must be a number.' }).positive('minPropertySize must be greater than zero.').optional(),
  minLandSize: z.coerce.number({ invalid_type_error: 'minLandSize must be a number.' }).positive('minLandSize must be greater than zero.').optional(),
});
export type PropertySearchNumericParams = z.infer<typeof propertySearchNumericParamsSchema>;

// ===========================================================================
// Profiles
// ===========================================================================
export const upsertPropertyOwnerProfileSchema = z.object({
  legalName: text(2, 160),
  displayName: optText(120),
  phone: optText(40),
  email: z.string().email().max(200).nullable().optional(),
  district: district.nullable().optional(),
  contactPreference: z.enum(['EMAIL', 'PHONE', 'MESSAGE']).nullable().optional(),
});
export type UpsertPropertyOwnerProfileInput = z.infer<typeof upsertPropertyOwnerProfileSchema>;

export const upsertAgentProfileSchema = z.object({
  displayName: text(2, 160),
  legalName: optText(160),
  bio: optText(4000),
  phone: optText(40),
  email: z.string().email().max(200).nullable().optional(),
  website: z.string().trim().url().max(200).nullable().optional().or(z.literal('').transform(() => null)),
  serviceDistricts: z.array(district).max(6).optional(),
  specialties: z.array(z.enum(AGENT_SPECIALTIES)).max(8).optional(),
  yearsExperience: z.coerce.number().int().min(0).max(80).nullable().optional(),
});
export type UpsertAgentProfileInput = z.infer<typeof upsertAgentProfileSchema>;

export const upsertAgencyProfileSchema = z.object({
  name: text(2, 160),
  legalName: optText(200),
  description: optText(4000),
  contactEmail: z.string().email().max(200),
  contactPhone: optText(40),
  website: z.string().trim().url().max(200).nullable().optional().or(z.literal('').transform(() => null)),
  district: district.nullable().optional(),
  addressLine1: optText(200),
  city: optText(120),
});
export type UpsertAgencyProfileInput = z.infer<typeof upsertAgencyProfileSchema>;

/** An agency manager invites an agent by profile id OR slug (exactly one). */
export const inviteAgencyAgentSchema = z
  .object({ agentProfileId: z.string().trim().min(1).max(64).optional(), agentSlug: z.string().trim().min(1).max(160).optional() })
  .strict()
  .refine((v) => Number(!!v.agentProfileId) + Number(!!v.agentSlug) === 1, 'Give exactly one of agentProfileId or agentSlug.');
export type InviteAgencyAgentInput = z.infer<typeof inviteAgencyAgentSchema>;

// ===========================================================================
// Listings
// ===========================================================================
const listingCore = {
  purpose: z.enum(LISTING_PURPOSES),
  propertyType: z.enum(PROPERTY_TYPES),
  title: text(4, 180),
  description: text(20, 16000),
  priceMinor: moneyMinor,
  /** What priceMinor is denominated in. Omitted means unchanged (BZD on a new listing). Never converted. */
  currency: z.enum(CURRENCIES).optional(),
  rentalPeriod: z.enum(RENTAL_PERIODS).nullable().optional(),
  negotiable: z.boolean().optional(),
  district: district.nullable().optional(),
  locality: optText(160),
  generalAddress: optText(300),
  exactAddress: optText(300),
  latitude: z.coerce.number().min(-90).max(90).nullable().optional(),
  longitude: z.coerce.number().min(-180).max(180).nullable().optional(),
  locationVisibility: z.enum(LOCATION_VISIBILITIES).optional(),
  bedrooms: count.nullable().optional(),
  bathrooms: count.nullable().optional(),
  halfBathrooms: count.nullable().optional(),
  parkingSpaces: count.nullable().optional(),
  propertySize: area.nullable().optional(),
  landSize: area.nullable().optional(),
  areaUnit: z.enum(AREA_UNITS).nullable().optional(),
  yearBuilt: z.coerce.number().int().min(1800).max(2100).nullable().optional(),
  furnishing: z.enum(FURNISHINGS).nullable().optional(),
  tenure: z.enum(TENURES).nullable().optional(),
  petPolicy: optText(200),
  availabilityDate: z.coerce.date().nullable().optional(),
  leaseTerm: optText(200),
  condition: optText(200),
  videoUrl: z.string().trim().url().max(500).nullable().optional().or(z.literal('').transform(() => null)),
  amenities: z.array(text(1, 80)).max(50).optional(),
  utilities: z.array(text(1, 80)).max(30).optional(),
};
/** For a rental, a rental period is required. */
const rentalRefine = (v: { purpose?: string; rentalPeriod?: unknown }) => v.purpose !== 'FOR_RENT' || !!v.rentalPeriod;
export const createPropertySchema = z.object(listingCore).refine(rentalRefine, { message: 'A rental listing needs a rental period.', path: ['rentalPeriod'] });
export type CreatePropertyInput = z.infer<typeof createPropertySchema>;
export const updatePropertySchema = z.object(listingCore).partial().refine((v) => Object.keys(v).length > 0, { message: 'No fields to update.' });
export type UpdatePropertyInput = z.infer<typeof updatePropertySchema>;

/** Admin moderation actions on a listing. */
export const propertyModerateSchema = z.object({
  action: z.enum(['APPROVE', 'REJECT', 'REQUEST_INFO', 'UNPUBLISH', 'SUSPEND', 'RESTORE', 'ARCHIVE']),
  reason: optText(1000),
});
export type PropertyModerateInput = z.infer<typeof propertyModerateSchema>;

/** Owner-driven status changes (withdraw / under-offer / sold / rented). */
export const propertyOwnerStatusSchema = z.object({
  action: z.enum(['WITHDRAW', 'UNDER_OFFER', 'SOLD', 'RENTED', 'ARCHIVE', 'RESTORE_TO_DRAFT', 'REQUEST_REVIEW']),
  /** What was corrected, for REQUEST_REVIEW. */
  note: optText(1000),
});
export type PropertyOwnerStatusInput = z.infer<typeof propertyOwnerStatusSchema>;

export const propertyImageConfirmSchema = z.object({
  storageKey: z.string().trim().min(1).max(512),
  altText: optText(200),
  caption: optText(300),
  areaLabel: optText(60),
});
export type PropertyImageConfirmInput = z.infer<typeof propertyImageConfirmSchema>;

export const propertyDocumentConfirmSchema = z.object({
  storageKey: z.string().trim().min(1).max(512),
  kind: z.enum(PROPERTY_DOCUMENT_KINDS),
  label: optText(160),
});
export type PropertyDocumentConfirmInput = z.infer<typeof propertyDocumentConfirmSchema>;

/**
 * Owner assigns an approved agent to manage a listing, by profile id OR slug
 * (exactly one) — same shape as `inviteAgencyAgentSchema` above. The id is
 * only ever visible on the agent's own profile page; the public agent
 * directory exposes the slug, which is the identifier an owner can actually
 * find without asking the agent for it first.
 */
export const assignAgentSchema = z
  .object({ agentProfileId: cuid.optional(), agentSlug: z.string().trim().min(1).max(160).optional(), authorizationDocId: cuid.nullable().optional() })
  .strict()
  .refine((v) => Number(!!v.agentProfileId) + Number(!!v.agentSlug) === 1, 'Give exactly one of agentProfileId or agentSlug.');
export type AssignAgentInput = z.infer<typeof assignAgentSchema>;

/** Owner ends an agent assignment (a PENDING invite or the ACCEPTED agent). */
export const revokeAssignmentSchema = z.object({ reason: z.string().trim().max(500).optional() });
export type RevokeAssignmentInput = z.infer<typeof revokeAssignmentSchema>;

// ===========================================================================
// Enquiries / viewing requests / reports
// ===========================================================================
export const createEnquirySchema = z.object({
  listingId: cuid,
  type: z.enum(PROPERTY_ENQUIRY_TYPES).optional(),
  message: text(2, 4000),
  preferredContact: z.enum(['EMAIL', 'PHONE', 'MESSAGE']).nullable().optional(),
  contactPhone: optText(40),
});
export type CreateEnquiryInput = z.infer<typeof createEnquirySchema>;

export const enquiryReplySchema = z.object({ message: text(1, 4000) });
export type EnquiryReplyInput = z.infer<typeof enquiryReplySchema>;

// requestedDate is a CALENDAR DATE (a real client always sends a bare
// YYYY-MM-DD, which z.coerce.date() turns into a UTC-midnight-normalized
// value — the time-of-day lives separately in requestedTime), compared
// directly against belizeCalendarDate(now): the one other side of this file's
// pair of helpers, already shaped to compare against. Deliberately NOT run
// through belizeCalendarDateKey/toBelizeLocal, which assume a real INSTANT
// and would shift a UTC-midnight calendar date onto the PREVIOUS Belize day —
// exactly the trap belize-time.ts's own `belizeMidday` comment warns about,
// and exactly what rejected today's own date in this fix's first draft.
// A bare `>= new Date()` check would separately be wrong in the other
// direction: Belize is fixed UTC-6, so it would reject a legitimate same-day
// request for part of every day (any request made before 06:00 UTC). The
// optional `timezone` field is a display/record hint, not a second clock to
// boundary against — every other "is this in the past" check in this
// codebase (driver day-start, analytics, shipping dates) already boundaries
// on the one real Belize calendar day, and a requester or agent sitting
// outside Belize doesn't change what day it is where the property and the
// viewing are. alternateDate is the same kind of date (a second choice, not a
// second kind of thing) so it gets the identical boundary — but it's optional
// AND nullable, so it's only checked when a value is actually present; null
// and omitted both stay legal. Each refine carries its own `path` so a
// field-level error (web and mobile both render those) lands on the date that
// actually caused it rather than on the request object as a whole.
export const createViewingRequestSchema = z
  .object({
    listingId: cuid,
    requestedDate: z.coerce.date(),
    requestedTime: optText(40),
    timezone: z.string().trim().max(64).optional(),
    alternateDate: z.coerce.date().nullable().optional(),
    alternateTime: optText(40),
    message: optText(2000),
  })
  .refine((v) => v.requestedDate.getTime() >= belizeCalendarDate(new Date()).getTime(), {
    message: 'Choose a viewing date that has not already passed.',
    path: ['requestedDate'],
  })
  .refine((v) => !v.alternateDate || v.alternateDate.getTime() >= belizeCalendarDate(new Date()).getTime(), {
    message: 'Choose an alternate date that has not already passed.',
    path: ['alternateDate'],
  });
export type CreateViewingRequestInput = z.infer<typeof createViewingRequestSchema>;

/** Owner/agent (or requester cancel) viewing transition — validated against the map. */
export const viewingTransitionSchema = z.object({
  status: z.enum(VIEWING_REQUEST_STATUSES),
  confirmedDate: z.coerce.date().nullable().optional(),
  confirmedTime: optText(40),
  note: optText(1000),
  cancellationReason: optText(1000),
});
export type ViewingTransitionInput = z.infer<typeof viewingTransitionSchema>;

export const propertyReportSchema = z.object({ reason: z.enum(PROPERTY_REPORT_REASONS), note: optText(1000) });
export type PropertyReportInput = z.infer<typeof propertyReportSchema>;

export const resolvePropertyReportSchema = z.object({ status: z.enum(['ACTIONED', 'DISMISSED']), note: optText(1000) });
export type ResolvePropertyReportInput = z.infer<typeof resolvePropertyReportSchema>;

/** Admin suspends or restores an agency; the reason is optional and recorded in the audit row. */
export const adminAgencyModerateSchema = z.object({ reason: optText(500) });
export type AdminAgencyModerateInput = z.infer<typeof adminAgencyModerateSchema>;
