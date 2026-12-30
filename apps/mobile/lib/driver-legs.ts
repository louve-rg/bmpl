/**
 * Driver shipment-leg view types and phone-side helpers. Pure — no React
 * Native, no network. The leg RULES (which action applies, exception blocking,
 * own-code moments, report/decline windows) live in @bmpl/shared
 * (driver-leg-actions.ts) and are imported here, never restated. Render only
 * what the API returns: nothing here estimates or invents a time, distance,
 * status or amount.
 */

import {
  DELIVERY_PIN_MAX_ATTEMPTS,
  formatBZD,
  canDeclineLeg,
  canReportLegIssue,
  driverLegAction,
  isAwaitingTerminalStaff,
  isExceptionBlocked,
  showsOwnHandoffCode,
  type DriverLegAction,
  type DriverLegActionPath,
  type HubHoursStatusView,
} from '@bmpl/shared';
import { formatPrice } from './marketplace';

/** MDF-1776: the shared shape (apps/api/apps/web's own HubHoursStatus mirror
 *  it exactly) — never redeclared field-by-field here. */
export type HubHoursStatus = HubHoursStatusView;

export type LegKind = 'FIRST_MILE' | 'LAST_MILE';
export type JobKind = 'MARKETPLACE' | 'DIRECT' | LegKind;
export type JobView = 'available' | 'assigned' | 'active' | 'completed';
export const JOB_VIEWS: readonly JobView[] = ['assigned', 'active', 'available', 'completed'];
export const VIEW_LABELS: Record<JobView, string> = {
  assigned: 'Assigned',
  active: 'Active',
  available: 'Offered',
  completed: 'Completed',
};

export interface ListPlace {
  name: string | null;
  area: string | null;
  kind?: 'ADDRESS' | 'HUB';
  address?: string | null;
  /** MDF-1776: additive, same cross-deploy reasoning as `kind` above. */
  hours?: HubHoursStatus | null;
}

/** One row of GET /driver/jobs (both kinds of work arrive in one list). */
export interface JobSummary {
  id: string;
  kind: JobKind;
  kindLabel: string;
  reference: string;
  pickup: ListPlace;
  dropoff: ListPlace;
  load: string;
  status: string;
  statusLabel: string;
  view: JobView | null;
  feeMinor: number;
  /** The fee's own currency. Null (or absent on an older API) for a shipment leg: none is reachable yet (MDF-1758). */
  currency?: string | null;
  /** When an unanswered offer lapses; null once accepted, and for work with no deadline. */
  offerExpiresAt?: string | null;
  availabilityWindows?: Array<{ role: 'SENDER' | 'RECIPIENT'; startTime: string; endTime: string }>;
  /** Present only on work nobody holds. `youPassed` marks a job this driver declined and may still take. */
  claim?: { claimPath: string; dispatchExhaustedAt?: string | null; youPassed?: boolean };
}

export interface LegPlace {
  kind: 'ADDRESS' | 'HUB';
  name: string | null;
  phone: string | null;
  address: string | null;
  area: string | null;
  instructions: string | null;
  navigationUrl: string | null;
  /** MDF-1776: a terminal's opening hours. Always null for an ADDRESS end. */
  hours?: HubHoursStatus | null;
}

/** GET /driver/shipping-jobs/:id */
export interface LegJob {
  id: string;
  jobKind: LegKind;
  reference: string;
  status: string;
  statusLabel: string;
  nextActionLabel: string | null;
  modeLabel: string;
  addressUnlocked: boolean;
  contactUnlocked?: boolean;
  pickup: LegPlace | null;
  dropoff: LegPlace | null;
  parcel: { description: string | null; pieces: number; weightGrams: number | null };
  feeMinor: number;
  /** Short-lived signed URLs. Absent on an older API. */
  pickupPhotoUrls?: string[];
  handoffCodeHeldBy: string;
  pinAttemptsRemaining: number;
  legStatus?: string | null;
  requiresPickupPin?: boolean;
  availabilityWindows?: Array<{ role: 'SENDER' | 'RECIPIENT'; startTime: string; endTime: string }>;
}

/** Button wording is the phone's own; WHICH action applies comes from @bmpl/shared. */
const ACTION_LABELS: Record<DriverLegActionPath, string> = {
  accept: 'Accept job',
  pickup: 'Confirm pickup',
  'in-transit': 'Start trip',
  arriving: "I've arrived",
  handoff: 'Complete handover',
};

export type LegAction = DriverLegAction & { label: string };

export function legAction(job: LegJob): LegAction | null {
  const a = driverLegAction(job);
  return a ? { ...a, label: ACTION_LABELS[a.path] } : null;
}

export const canReportIssue = (job: LegJob): boolean => canReportLegIssue(job);
export const canDecline = (job: LegJob): boolean => canDeclineLeg(job);
export const awaitingTerminalStaff = (job: LegJob): boolean => isAwaitingTerminalStaff(job);
export { isExceptionBlocked, showsOwnHandoffCode };

/* Input checks only catch an empty field before a round trip on a weak link.
 * Code format and length are validated by the server (packages/validation). */
export function checkAction(action: LegAction, code: string, receivedBy: string): string | null {
  if (action.needsCode && !code.trim()) {
    return action.needsReceivedBy ? 'Enter the handover code.' : 'Enter the collection code.';
  }
  if (action.needsReceivedBy && !receivedBy.trim()) return 'Enter who took the parcel.';
  return null;
}

export function actionBody(action: LegAction, code: string, receivedBy: string): Record<string, string> {
  if (!action.needsCode) return {};
  return {
    pin: code.trim(),
    ...(action.needsReceivedBy ? { receivedByName: receivedBy.trim() } : {}),
  };
}

/**
 * The handover code has a limited number of tries (the server counts and locks). Only the handover has this
 * counter in the job; the pickup code's count is not sent, so nothing is said about it. Null: nothing to say.
 *
 * Fifth wrong code: the API moves the leg to EXCEPTION (the action then disappears), so "locked" is read from the
 * leg being at its handover step (the action it would offer if no issue were open) with the counter at 0 -- on an
 * open issue as well as on a leg that is still live. INFERENCE, not a reason the API gave: nothing in the job says
 * why the issue was opened; the counter only reaches 0 through wrong codes today. A pickup lock is not covered.
 */
export function handoverTries(job: LegJob): { locked: boolean; text: string | null } | null {
  const remaining = job.pinAttemptsRemaining;
  if (legAction({ ...job, legStatus: null })?.path !== 'handoff') return null;
  if (remaining <= 0) return { locked: true, text: null };
  if (isExceptionBlocked(job)) return null;
  if (remaining >= DELIVERY_PIN_MAX_ATTEMPTS) return { locked: false, text: null };
  return { locked: false, text: `${remaining} ${remaining === 1 ? 'try' : 'tries'} left before this handover locks.` };
}

export const checkReason = (reason: string, min: number): string | null =>
  reason.trim().length >= min ? null : `Say what happened (at least ${min} characters).`;

/**
 * Fee as the API gave it, in the currency the API named for it (BZ$ / US$ /
 * the code itself). When the API names none (a shipment leg, MDF-1758) the
 * amount is shown with a bare "$" and no currency is guessed -- same as
 * apps/web/lib/driver-fee.ts. No conversion, no exchange rate.
 */
export const formatFee = (minor: number, currency?: string | null): string =>
  currency ? formatPrice(minor, currency) : `$${formatBZD(minor).replace('BZ$', '')}`;

/** "HH:MM" Belize wall-clock -> "H:MM AM/PM". Never through Date (see apps/web lib/availability-window.ts). */
export function formatClock(hhmm: string): string {
  const [hs, ms] = hhmm.split(':');
  const h = Number(hs ?? 0);
  const m = Number(ms ?? 0);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

export function formatWindow(w: { startTime: string; endTime: string }): string {
  const overnight = w.endTime < w.startTime;
  return `${formatClock(w.startTime)}–${formatClock(w.endTime)}${overnight ? ' (overnight)' : ''}`;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "YYYY-MM-DD" -> "Mon D". Hand-rolled, never through Date (same reason formatClock is above) — Hermes/RN Intl/locale support is unreliable. */
function formatHubNextOpenDate(dateKey: string): string {
  const parts = dateKey.split('-');
  const mo = Number(parts[1] ?? 1);
  const da = Number(parts[2] ?? 1);
  return `${MONTH_ABBR[(mo - 1 + 12) % 12]} ${da}`;
}

export interface HubHoursSummary {
  tone: 'open' | 'closed';
  text: string;
  /** Only ever set from an exception row — never invented here. */
  reason: string | null;
}

/**
 * MDF-1776: mobile's own copy of apps/web lib/shipping.ts's `hubHoursSummary`
 * — the same decision (HUB-HOURS-NO-CONSUMER), Hermes-safe formatting only
 * (hand-rolled clock/date, never Date-locale, same reason `formatClock`
 * above is hand-rolled). Never a second RESOLUTION: open/closed itself still
 * comes from the API's own `HubHoursStatus`, never re-derived here.
 *
 * Returns null for `configured: false` or a missing `hours` — an
 * unconstrained hub has no schedule entered, and reporting a status for one
 * would invent it (root CLAUDE.md sec 5).
 */
export function hubHoursSummary(hours: HubHoursStatus | null | undefined, stale = false, selfUpdating = false): HubHoursSummary | null {
  // The Belize day has changed since this was read: the served times belong to another day. Neutral, never a guess.
  // `selfUpdating`: the screen re-reads the hours on its own (MDF-1783), so never ask the person to refresh by hand.
  if (stale && hours?.configured) return { tone: 'closed', text: selfUpdating ? 'Hours may be out of date · updating' : 'Hours may be out of date · refresh to update', reason: null };
  if (!hours || !hours.configured) return null;
  const reason = hours.isException ? hours.reason : null;
  if (hours.isOpen) {
    return { tone: 'open', text: hours.closeTime ? `Open now · closes ${formatClock(hours.closeTime)}` : 'Open now', reason };
  }
  if (hours.nextOpen) {
    const when = hours.nextOpen.openTime
      ? `${formatHubNextOpenDate(hours.nextOpen.date)} at ${formatClock(hours.nextOpen.openTime)}`
      : formatHubNextOpenDate(hours.nextOpen.date);
    return { tone: 'closed', text: `Closed · next open ${when}`, reason };
  }
  return { tone: 'closed', text: 'Closed', reason };
}
