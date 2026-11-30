import { canReportLegIssue } from '@bmpl/shared';

/**
 * Pure view logic for the shipping courier's job detail — kept out of the
 * page component so it can be unit-tested without a DOM (same convention as
 * lib/driver-job.ts, the marketplace equivalent).
 */

export type PickupPhotoSection = 'hidden' | 'existing' | 'addable';

/**
 * Which of the three pickup-photo states to render (BMPL-178/352, Edward
 * req 2) — decided once, pure, so the "only offer 'add' when nothing is
 * attached yet" rule (see the page's own `addPhoto` comment for why a
 * second session cannot safely add to a first, since `confirmPickupPhoto`
 * replaces the stored keys wholesale and the read side never returns the
 * underlying keys back) can't drift between JSX branches.
 *
 * Gated on acceptance, not `addressUnlocked`: since SHIP-B, `addressUnlocked`
 * is structurally always true for a leg's own door from offer time on, so it
 * no longer tracks "has this driver committed to the job" the way it did
 * when this function was written. `contactUnlocked` is the field that still
 * does — it stays acceptance-gated — with `addressUnlocked` as the fallback
 * for an api deploy older than SHIP-B, where `contactUnlocked` is absent and
 * `addressUnlocked` is still the real pre/post-accept gate. There is nothing
 * to photograph at a door you have not committed to yet.
 * `canAct` is whether the leg still has a next action (false once
 * COMPLETED/CANCELLED/EXCEPTION), matching the API's own refusal window on
 * `confirmPickupPhoto`. `pickupPhotoUrls` absent is treated exactly like
 * empty — web and api deploy independently, and a required field read
 * unguarded is how a screen crashes on the api side lagging behind a merge
 * (BMPL-349).
 */
export function pickupPhotoSection(
  job: { addressUnlocked: boolean; contactUnlocked?: boolean; pickupPhotoUrls?: string[] },
  canAct: boolean,
): PickupPhotoSection {
  if (!(job.contactUnlocked ?? job.addressUnlocked)) return 'hidden';
  if (job.pickupPhotoUrls && job.pickupPhotoUrls.length > 0) return 'existing';
  return canAct ? 'addable' : 'hidden';
}

export type ReportIssueState = 'available' | 'reported' | 'unavailable';

/**
 * `reportedThisSession` wins once true, for the rest of the page's life.
 * NOT durable across a reload: the driver job view
 * (ShipmentDriverService#serialize) returns `courierStatus` only, never the
 * leg's separate `status`/`exceptionReason`/`exceptionAt` fields that
 * `flagException` actually writes -- so there is currently no server signal
 * this function could read instead. Flagged in the page's own top comment,
 * not silently worked around.
 */
export function reportIssueState(status: string, reportedThisSession: boolean): ReportIssueState {
  if (reportedThisSession) return 'reported';
  // The reportable window is @bmpl/shared's canReportLegIssue; legStatus is deliberately not passed (callers gate on isExceptionBlocked themselves).
  return canReportLegIssue({ status }) ? 'available' : 'unavailable';
}
