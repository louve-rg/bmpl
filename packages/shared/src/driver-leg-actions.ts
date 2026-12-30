/**
 * Which control a driver is offered on one shipment courier leg — the single
 * home for that rule. The phone (apps/mobile) imports it from here.
 *
 * SUPERSEDES the copies in apps/web (app/dashboard/driver/shipping/[id]/
 * page.tsx `actionFor`, lib/driver-shipping-job.ts `isExceptionBlocked`,
 * `showsOwnHandoffCode`, `reportIssueState`'s window). Those are going away;
 * the web switchover is tracked separately. Do not edit them to stay in step
 * with this file — switch them to import from here.
 *
 * Pure and framework-free. The API stays authoritative and refuses any
 * transition this gets wrong; this only decides which control to offer.
 */

export type DriverLegKind = 'FIRST_MILE' | 'LAST_MILE';

/** The leg's own status (PENDING/READY/IN_PROGRESS/EXCEPTION); absent on an older API deploy. */
export function isExceptionBlocked(job: { legStatus?: string | null }): boolean {
  return job.legStatus === 'EXCEPTION';
}

/**
 * The two terminal-counter moments where the courier SHOWS their own code
 * (FIRST_MILE at ARRIVING: handing a parcel TO a hub; LAST_MILE at
 * DRIVER_ACCEPTED: collecting one FROM a hub) instead of asking someone else
 * for one. A door end's code belongs to whoever is physically there.
 */
export function showsOwnHandoffCode(jobKind: string, status: string): boolean {
  return (
    (jobKind === 'FIRST_MILE' && status === 'ARRIVING') ||
    (jobKind === 'LAST_MILE' && status === 'DRIVER_ACCEPTED')
  );
}

export type DriverLegActionPath = 'accept' | 'pickup' | 'in-transit' | 'arriving' | 'handoff';

export interface DriverLegAction {
  /** POST /driver/shipping-jobs/:id/<path> */
  path: DriverLegActionPath;
  /** Collection (pickup) or handover (handoff) code the driver must type. */
  needsCode: boolean;
  /** Handoff only: who took the parcel. */
  needsReceivedBy: boolean;
}

export interface DriverLegActionInput {
  jobKind: DriverLegKind;
  /** The driver-facing courier status (ASSIGNED, DRIVER_ACCEPTED, ...). */
  status: string;
  legStatus?: string | null;
  requiresPickupPin?: boolean;
}

/**
 * The next action the driver's own screen can perform, or null when the next
 * step belongs to someone else (terminal staff), the leg is finished, or an
 * open exception blocks progression.
 */
export function driverLegAction(job: DriverLegActionInput): DriverLegAction | null {
  if (isExceptionBlocked(job)) return null;
  switch (job.status) {
    case 'ASSIGNED':
      return { path: 'accept', needsCode: false, needsReceivedBy: false };
    case 'DRIVER_ACCEPTED':
      if (job.jobKind === 'LAST_MILE') return null;
      return { path: 'pickup', needsCode: job.requiresPickupPin ?? false, needsReceivedBy: false };
    case 'PICKUP_CONFIRMED':
      return { path: 'in-transit', needsCode: false, needsReceivedBy: false };
    case 'IN_TRANSIT':
      return { path: 'arriving', needsCode: false, needsReceivedBy: false };
    case 'ARRIVING':
      if (job.jobKind === 'FIRST_MILE') return null;
      return { path: 'handoff', needsCode: true, needsReceivedBy: true };
    default:
      return null;
  }
}

/**
 * Every courier status a driver may report a problem from, once they have
 * accepted the job. The one list: the API enforces it and the web and mobile
 * buttons follow it (MDF-1844). A positive allow-list. `ASSIGNED` is absent
 * because a driver who was only offered the job declines it instead;
 * `DRIVER_ACCEPTED` is a failed collection.
 */
export const REPORTABLE_COURIER_STATUSES = ['DRIVER_ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING'] as const;
const REPORTABLE_STATUSES: ReadonlySet<string> = new Set(REPORTABLE_COURIER_STATUSES);

export function canReportLegIssue(job: { status: string; legStatus?: string | null }): boolean {
  return !isExceptionBlocked(job) && REPORTABLE_STATUSES.has(job.status);
}

/** A driver can only pass on a leg they have not yet accepted. */
export function canDeclineLeg(job: { status: string; legStatus?: string | null }): boolean {
  return job.status === 'ASSIGNED' && !isExceptionBlocked(job);
}

/** True while the only thing left is a terminal-staff action: a screen should poll for it. */
export function isAwaitingTerminalStaff(job: DriverLegActionInput): boolean {
  return (
    !isExceptionBlocked(job) && driverLegAction(job) === null && showsOwnHandoffCode(job.jobKind, job.status)
  );
}
