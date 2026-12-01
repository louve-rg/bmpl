import { canReportLegIssue } from '@bmpl/shared';

/**
 * Pure view logic for the shipping courier's job detail — kept out of the
 * page component so it can be unit-tested without a DOM (same convention as
 * lib/driver-job.ts, the marketplace equivalent).
 */

export interface PickupPhotoDisplay {
  /** Render the thumbnails for whatever is already attached to this leg. */
  showExisting: boolean;
  /**
   * Offer the add-photo control. MDF-55: `confirmPickupPhoto` now MERGES a
   * newly attached key into the leg's existing `handoffPhotoKeys` (deduped,
   * capped at `MAX_PICKUP_PHOTO_KEYS` total) instead of replacing them
   * wholesale — so a photo already being attached is no longer a reason to
   * withhold the control. Hiding "add" once one photo existed was itself the
   * defect (a driver who photographed pickup in an earlier session could
   * never add a second one); this must stay independent of `showExisting`.
   */
  showAdd: boolean;
}

/**
 * How to render the pickup-photo card (BMPL-178/352, Edward req 2; merge
 * behaviour MDF-55) — decided once, pure, so the two independent questions
 * ("is there something to show" and "is there still a reason to let the
 * driver attach another") can't drift between JSX branches.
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
 *
 * Deliberately NOT gated on how many photos are already attached: the
 * server is the one enforcing the 6-photo cap, by refusing the call rather
 * than truncating (see the page's own `addPhoto`) — this function must not
 * pre-emptively hide the control for that, or any other, reason once the
 * leg can still act. A driver at the cap finds out from the server's own
 * refusal, same as any other control here that the server can reject.
 */
export function pickupPhotoSection(
  job: { addressUnlocked: boolean; contactUnlocked?: boolean; pickupPhotoUrls?: string[] },
  canAct: boolean,
): PickupPhotoDisplay {
  if (!(job.contactUnlocked ?? job.addressUnlocked)) {
    return { showExisting: false, showAdd: false };
  }
  return {
    showExisting: !!(job.pickupPhotoUrls && job.pickupPhotoUrls.length > 0),
    showAdd: canAct,
  };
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
