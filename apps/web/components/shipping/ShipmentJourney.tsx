'use client';

import Link from 'next/link';
import {
  etaLine,
  formatTransitTime,
  headlineFor,
  hubHoursSummary,
  legEtaNote,
  legPhase,
  shippingMoney,
  showsEta,
  type HubHoursStatus,
  type ShipmentLegView,
  type ShipmentView,
} from '../../lib/shipping';
import { useLiveHubHours } from '../../lib/use-live-hub-hours';
import { DriverCard } from '../DeliveryTracker';

/**
 * One journey, told once.
 *
 * A parcel going Placencia → San Pedro is a collection, a flight, and a
 * delivery, and the customer paid for all three at once. So the headline is a
 * single status and the price is a single number; the legs sit underneath as an
 * explanation, not as something to reason about. A parcel resting at an airstrip
 * overnight is much easier to accept when you can see why it is there.
 *
 * Built to be read on a phone held in one hand — the stepper is a vertical rail,
 * not a horizontal one that would either overflow or shrink into illegibility at
 * 320px.
 */

const MODE_ICON: Record<string, string> = { LAND: '🚚', AIR: '✈️', SEA: '⛴️' };

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString('en-BZ', { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * BMPL-289/290: one link per leg, straight into the existing inbox
 * (/dashboard/messages already deep-links and preselects via ?c=) — never a
 * single "contact your courier" button for the whole shipment. A first-mile
 * and a last-mile driver hold separate threads and cannot see each other's;
 * picking one for a combined button would quietly contradict that.
 */
function messageCourierLabel(kind: ShipmentLegView['kind']): string {
  if (kind === 'FIRST_MILE') return 'Message your courier about pickup';
  if (kind === 'LAST_MILE') return 'Message your courier about delivery';
  return 'Message your courier';
}

/**
 * HUB-HOURS-NO-CONSUMER: display/report only — never gates anything here
 * either. Renders nothing for `configured: false` (hubHoursSummary's own
 * rule); CLAUDE.md sec 5 forbids inventing a status for a hub nobody has
 * entered hours for.
 */
function HubHours({ hours, onRefresh }: { hours: HubHoursStatus | null; onRefresh?: () => unknown }) {
  const live = useLiveHubHours(hours, onRefresh);
  const summary = hubHoursSummary(live.hours, live.stale, live.selfUpdating);
  if (!summary) return null;
  return (
    <p className={`mt-1 text-xs font-medium ${summary.tone === 'open' ? 'text-emerald-700' : 'text-amber-700'}`}>
      {summary.text}
      {summary.reason && <span className="ml-1 font-normal text-slate-500">({summary.reason})</span>}
    </p>
  );
}

function LegRow({ leg, isLast, onRefreshHours }: { leg: ShipmentLegView; isLast: boolean; onRefreshHours?: () => unknown }) {
  const phase = legPhase(leg);
  const dot =
    phase === 'done'
      ? 'bg-emerald-500 border-emerald-500'
      : phase === 'current'
        ? 'bg-white border-belize-blue ring-4 ring-belize-blue/15'
        : phase === 'stopped'
          ? 'bg-amber-500 border-amber-500'
          : 'bg-white border-slate-300';

  return (
    <li className="relative flex gap-3 pb-6 last:pb-0">
      {/* The rail. Drawn behind the dot so a completed leg reads as one line. */}
      {!isLast && (
        <span
          aria-hidden
          className={`absolute left-[7px] top-4 bottom-0 w-0.5 ${phase === 'done' ? 'bg-emerald-400' : 'bg-slate-200'}`}
        />
      )}
      <span aria-hidden className={`relative mt-1 h-4 w-4 shrink-0 rounded-full border-2 ${dot}`} />

      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-base leading-none" aria-hidden>
            {MODE_ICON[leg.mode] ?? '📦'}
          </span>
          <p className={`text-sm font-medium ${phase === 'upcoming' ? 'text-slate-500' : 'text-slate-900'}`}>
            {leg.description ?? leg.modeLabel}
          </p>
        </div>

        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
          {leg.carrier && <span>with {leg.carrier}</span>}
          {formatTransitTime(leg.durationMinutes) && <span>about {formatTransitTime(leg.durationMinutes)}</span>}
          {leg.scheduleNote && <span>{leg.scheduleNote}</span>}
        </div>

        {/* Who is actually showing up, once dispatch has picked someone
            (BMPL-180). Same card the marketplace delivery tracker already
            uses — a customer opening the door checks the face, not a leg
            number. */}
        {(leg.courier || leg.courierVehicle) && (
          <div className="mt-2">
            <DriverCard driver={leg.courier} vehicle={leg.courierVehicle} />
          </div>
        )}

        {/* Only once a driver has accepted and a thread actually exists — a
            null conversationId means nobody to message yet, so nothing renders. */}
        {leg.conversationId && (
          <Link
            href={`/dashboard/messages?c=${leg.conversationId}`}
            className="mt-2 inline-flex min-h-[36px] items-center gap-1.5 text-sm font-medium text-belize-blue hover:underline"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="h-4 w-4" aria-hidden>
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z" />
            </svg>
            {messageCourierLabel(leg.kind)}
          </Link>
        )}

        {/* What actually happened, once it has. */}
        {leg.completedAt && leg.handoffReceivedByName && (
          <p className="mt-1 text-xs text-emerald-700">Handed over to {leg.handoffReceivedByName}</p>
        )}
        {/* BMPL-178/352 (Edward req 2): the courier's own pickup-evidence
            photo(s) for THIS leg — never a sibling leg's. Absent means
            nothing attached yet, same as empty; never rendered as a
            placeholder that would reveal a photo exists before it does. */}
        {leg.pickupPhotoUrls && leg.pickupPhotoUrls.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            {leg.pickupPhotoUrls.map((url, i) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={i}
                src={url}
                alt={`Pickup photo ${i + 1}`}
                className="h-16 w-16 rounded-bmpl-md border border-slate-200 object-cover"
              />
            ))}
          </div>
        )}
        {leg.exceptionReason && (
          <p className="mt-1 rounded-bmpl-md bg-amber-50 px-2 py-1 text-xs text-amber-800">{leg.exceptionReason}</p>
        )}
        {legEtaNote(leg) && <p className="mt-1 text-xs text-slate-500">{legEtaNote(leg)}</p>}
        {leg.destinationHub?.instructions && phase === 'current' && (
          <p className="mt-1 text-xs text-slate-600">{leg.destinationHub.instructions}</p>
        )}
        {/* HUB-HOURS-NO-CONSUMER: only for the leg actually in progress, same
            scoping as the instructions line above — a future or completed
            leg's hub hours are not something this customer needs mid-journey. */}
        {phase === 'current' && <HubHours hours={leg.originHub?.hours ?? null} onRefresh={onRefreshHours} />}
        {phase === 'current' && <HubHours hours={leg.destinationHub?.hours ?? null} onRefresh={onRefreshHours} />}
      </div>
    </li>
  );
}

export function ShipmentJourney({
  shipment,
  onRefreshHours,
  justBooked = false,
}: {
  shipment: ShipmentView;
  onRefreshHours?: () => unknown;
  justBooked?: boolean;
}) {
  // MDF-1040: the API no longer sends the recipient's own delivery code to
  // the sender — `handoffPinIssued` says only that one currently exists.
  // Falls back to the old field's mere presence when `handoffPinIssued` is
  // absent (web shipped before the API caught up), never to its DIGITS.
  const handoffPinIssued = shipment.legs.some((l) => l.handoffPinIssued ?? l.handoffPin != null);
  // SHIPPING-E2E: the sender's own collection code, shown only while a leg
  // still needs to be picked up FROM them — never the driver's to read, since
  // the driver is who the sender is checking against. Same lifecycle as
  // doorCode above: the API nulls this the moment pickup is confirmed.
  const pickupCode = shipment.legs.find((l) => l.pickupPin)?.pickupPin ?? null;
  const collectHub = shipment.status === 'AWAITING_COLLECTION'
    ? [...shipment.legs].reverse().find((l) => l.destinationHub)?.destinationHub ?? null
    : null;

  return (
    <div className="space-y-4">
      {/* One status, one price. Everything else is explanation. */}
      <div className="rounded-bmpl-xl border border-slate-200 bg-white p-4 shadow-bmpl-sm sm:p-5">
        <p className="text-xs uppercase tracking-wide text-slate-500">{shipment.reference}</p>
        <h2 className="mt-1 text-lg font-semibold text-slate-900 sm:text-xl">{headlineFor(shipment)}</h2>
        {shipment.explanation && <p className="mt-2 text-sm text-slate-600">{shipment.explanation}</p>}

        <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
          <div>
            <dt className="text-xs text-slate-500">Total</dt>
            <dd className="font-semibold text-slate-900">{shippingMoney(shipment.quotedTotalMinor)}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">Service</dt>
            <dd className="text-slate-900">{shipment.serviceLabel}</dd>
          </div>
          {/* BMPL-340: shown whenever there is still something to arrive —
              UNKNOWN included, since that is itself an honest answer, not
              nothing to say. Hidden once delivered or cancelled, same as the
              recipient's own view — by then there is nothing left to estimate. */}
          {showsEta(shipment.status) && (
            <div className="col-span-2">
              <dt className="text-xs text-slate-500">Arrival</dt>
              <dd className="text-slate-900">{etaLine(shipment.eta, formatDate(shipment.eta?.estimatedArrivalAt ?? null))}</dd>
            </div>
          )}
        </dl>
      </div>

      {/* The pickup code. Shown only while a leg still needs to be collected
          FROM the sender — gone the moment pickup is confirmed, same rule as
          the door code below. The driver never sees this: it exists so the
          sender can confirm it's the right driver, not the other way round. */}
      {pickupCode && (
        <div className="rounded-bmpl-xl border border-blue-300 bg-blue-50 p-4">
          {justBooked && (
            <p role="status" className="mb-2 text-sm text-slate-700">
              Shipment booked. The driver will need a code from you at collection. It is here on this shipment page; later, open it from All shipments.
            </p>
          )}
          <p className="text-sm font-medium text-slate-900">Your pickup code</p>
          <p className="mt-1 font-mono text-3xl font-bold tracking-[0.3em] text-belize-blue">{pickupCode}</p>
          <p className="mt-2 text-xs text-slate-600">
            Read this to the driver when they collect the parcel from you.
          </p>
          <p className="mt-1 text-xs text-slate-600">
            The code can change, so read it from this page at the time rather than from a copy you saved earlier.
          </p>
        </div>
      )}

      {/* MDF-1040: existence only, never the code — it is the RECIPIENT's
          proof that the parcel reached them, and the sender holding the
          digits would let the delivery check be satisfied by a driver who
          never actually got there. The recipient gets their own copy
          through their own account, or by requesting it on their tracking
          link — never by the sender reading it out. */}
      {handoffPinIssued && (
        <div className="rounded-bmpl-xl border border-blue-300 bg-blue-50 p-4">
          <p className="text-sm font-medium text-slate-900">Your recipient has a delivery code</p>
          <p className="mt-2 text-xs text-slate-600">
            The driver will ask for it when they hand over the parcel. It is not shown here — your recipient gets it
            from their own tracking link or account.
          </p>
        </div>
      )}

      {collectHub && (
        <div className="rounded-bmpl-xl border border-emerald-200 bg-emerald-50 p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">Ready to collect</p>
          <p className="mt-1 break-words text-base font-semibold text-emerald-900">{collectHub.name}</p>
          {collectHub.city && <p className="mt-0.5 break-words text-sm text-emerald-800">{collectHub.city}</p>}
          {collectHub.instructions && (
            // Opening hours and which counter, as the operator configured them.
            // A parcel "ready to collect" from a place you cannot find is not
            // ready for anything.
            <p className="mt-2 break-words text-sm text-emerald-800">{collectHub.instructions}</p>
          )}
          {/* HUB-HOURS-NO-CONSUMER: the single most useful place for this —
              a customer told "ready to collect" needs to know whether the
              counter is actually open right now, and when it reopens if not. */}
          <HubHours hours={collectHub.hours} onRefresh={onRefreshHours} />
          {collectHub.latitude != null && collectHub.longitude != null && (
            <a
              href={`https://www.google.com/maps/dir/?api=1&destination=${collectHub.latitude},${collectHub.longitude}`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-3 inline-flex min-h-[44px] items-center rounded-bmpl-md bg-emerald-700 px-4 text-sm font-semibold text-white"
            >
              Directions
            </a>
          )}
        </div>
      )}

      <div className="rounded-bmpl-xl border border-slate-200 bg-white p-4 shadow-bmpl-sm sm:p-5">
        <h3 className="text-sm font-semibold text-slate-900">The journey</h3>
        <ol className="mt-4">
          {shipment.legs.map((leg, i) => (
            <LegRow key={leg.id} leg={leg} isLast={i === shipment.legs.length - 1} onRefreshHours={onRefreshHours} />
          ))}
        </ol>
      </div>

      {shipment.custody.length > 0 && (
        // data-theme="light" resets the adaptive-token scope for this
        // details panel. It's a literal bg-white root with nothing resetting
        // the scope locally, so the custody timestamp below
        // (--bmpl-text-muted-strong, line 244) was resolving the glass value
        // against this opaque light panel -- 1.05:1.
        <details data-theme="light" className="rounded-bmpl-xl border border-slate-200 bg-white p-4 shadow-bmpl-sm sm:p-5">
          {/* Collapsed by default: most people want the headline, and the ones
              who want the full chain really want it. */}
          {/* min-h-11: measured at 20px in the mobile pass, which is half a
              thumb. The flex wrapper keeps the text vertically centred in the
              taller target rather than pinned to the top of it. */}
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-semibold text-slate-900">
            Who has handled it ({shipment.custody.length})
          </summary>
          <ul className="mt-3 space-y-2 text-xs text-slate-600">
            {shipment.custody.map((c) => (
              <li key={c.id} className="flex flex-wrap gap-x-2">
                <span className="font-medium text-slate-800">{c.actorLabel ?? c.toHolder.toLowerCase()}</span>
                <span>{c.note}</span>
                <time dateTime={c.occurredAt} className="text-[color:var(--bmpl-text-muted-strong)]">
                  {new Date(c.occurredAt).toLocaleString('en-BZ', { dateStyle: 'medium', timeStyle: 'short' })}
                </time>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
