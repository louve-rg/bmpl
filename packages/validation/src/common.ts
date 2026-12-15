import { z } from 'zod';
import { DISTRICTS, ROLE_CODES, ROLE_STATUSES } from '@bmpl/shared';

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(254)
  .email('Enter a valid email address.');

/**
 * Password policy: min 10 chars, at least one letter and one number.
 * Deliberately strong but not hostile; server-enforced.
 */
export const passwordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters.')
  .max(128, 'Password must be at most 128 characters.')
  .regex(/[A-Za-z]/, 'Password must contain a letter.')
  .regex(/[0-9]/, 'Password must contain a number.');

/** Belize phone numbers: accepts +501 international or local 7-digit forms. */
export const phoneSchema = z
  .string()
  .trim()
  .regex(/^(\+?501[- ]?)?\d{3}[- ]?\d{4}$/, 'Enter a valid Belize phone number.');

export const districtSchema = z.enum(DISTRICTS);
export const roleCodeSchema = z.enum(ROLE_CODES);
export const roleStatusSchema = z.enum(ROLE_STATUSES);

export const cuidSchema = z.string().cuid2().or(z.string().cuid());
export const uuidSchema = z.string().uuid();

/**
 * Operational ceiling for a single transactional money amount, in minor units
 * (BZD cents): BZD 1,000,000.00 (MDF-1719). Before this constant,
 * `marketplace.ts`'s `moneyMinorSchema`, `shipping.ts`'s courier-leg and
 * delivery-quote prices, and `passenger.ts`'s base fare each wrote the same
 * `100_000_000` literal independently — one person raising or lowering it
 * for one of them would have no way to know the others existed, let alone
 * that they were meant to match. This is the one shared value for amounts
 * that move real value through the platform (a price, a fare, a wallet
 * transfer) — it is deliberately NOT used for `adminTestCreditSchema`'s
 * `ADMIN_TEST_CREDIT_MAX_MINOR` or `walletTopUpSchema`'s single-request cap
 * in `admin.ts`/`marketplace.ts`, which are each their own smaller,
 * intentionally-documented policy, nor for `realestate.ts`/`marketing.ts`'s
 * listing-price fields, which describe a property or a budget rather than
 * moving money through the wallet ledger.
 */
export const PLATFORM_MONEY_CEILING_MINOR = 100_000_000;

/** HH:MM 24-hour time. Shared by vendor and hub opening hours — one format,
 *  not two that could quietly drift apart. */
export const timeOfDaySchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM time.');

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type Pagination = z.infer<typeof paginationSchema>;

/**
 * A query-string boolean that respects the word "false".
 *
 * `z.coerce.boolean()` runs JavaScript's `Boolean()`, and `Boolean('false')`
 * is TRUE — so `?inStock=false` would parse as `inStock: true`, the opposite
 * of what the client asked for, with no error. Any filter read from a query
 * string or route param must use this instead of `z.coerce.boolean()`.
 */
export const queryBooleanSchema = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')
  .or(z.boolean());

/**
 * Is there enough here for a driver to FIND the place?
 *
 * Two ways to answer "where", and either one alone is complete:
 *
 *   - written down — a street they can read and ask after; or
 *   - pinned — a coordinate their phone can navigate to.
 *
 * Demanding BOTH is what made "drop a pin" pointless: a customer who had shown
 * us their exact doorstep was still told the address was missing. In Belize the
 * pin is frequently the better of the two — "behind the old bridge" is a real
 * address and a useless navigation target — so refusing it refused the good
 * answer.
 *
 * NOT part of this question: the town and the district. Those are still
 * required in their own right wherever a delivery is priced, because they are
 * what decides the fee, which drivers are matched, and — for a shipment —
 * whether a road courier can make the trip at all. A pin does not imply them:
 * accepting one that did would let a mis-dropped pin silently re-price an order
 * or plan a road journey across water.
 *
 * One helper because checkout, shipment booking and the browser form all ask the
 * same question, and three copies of it is how they come to disagree.
 */
export function isLocatable(v: { street?: string | null; latitude?: number | null; longitude?: number | null }): boolean {
  return !!v.street?.trim() || (v.latitude != null && v.longitude != null);
}

/**
 * A free-text field that normalises blank to absent (MDF-485/MDF-533, owner
 * ruling): a browser form that trims-then-sends can produce `''` for a field
 * the user never filled in, which is a different wire value from the field
 * being omitted — but at every API boundary that cares whether the value is
 * "there", blank and omitted must mean the same thing. Collapsing a blank or
 * whitespace-only string to `undefined` here, once, is what makes that true
 * for every caller, rather than leaving each schema to get it right on its own.
 */
export const optionalTrimmedText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : undefined));
