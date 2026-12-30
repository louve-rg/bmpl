'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api, type ApiError } from '../../../lib/api';
import { adminCrumbs } from '../../../lib/admin-nav';
import { legAssignMode } from '../../../lib/leg-assign';
import { legNeedsCarrier, legState, manualAssignmentIsStale, MANUAL_ASSIGNMENT_STALE_HOURS } from '../../../lib/leg-state';
import { LegAssignModal } from '../../../components/logistics/LegAssignModal';
import { relativeTime } from '../../../lib/notifications';
import { Alert, Badge, Button, Card, EmptyState, Field, LoadingRow, PageHeader, Select } from '../../../components/ui';
import { bzd as money } from '../../../lib/money';

/**
 * The logistics operations board.
 *
 * CLOSE-21: this comment used to claim the list was "sorted by needs a human
 * first... exceptions come first, then anything whose courier leg ran out of
 * drivers, then the rest". It was wrong — `listForOps`'s own `orderBy` is
 * exactly `[{ exceptionAt: desc nulls last }, { createdAt: desc }]`; there is
 * no ordering on `dispatchExhaustedAt`/`dispatchUnavailableAt`/`needsDriver`
 * at all. A sort only pushes a stranded shipment nearer the top of a list
 * that can still paginate it away under enough exceptions — against the
 * actual requirement (an administrator can clearly identify what needs
 * attention), the "Needs a driver" filter below is what does that: it puts
 * every stranded shipment on one page instead of merely ranking it higher.
 */

interface OpsLeg {
  id: string;
  sequence: number;
  kind: string;
  mode: string;
  status: string;
  courierStatus: string | null;
  from: string;
  to: string;
  operator: string | null;
  /**
   * TERM-DEPARTED-LEG-FORGETS-THE-CARRIER-THAT-CLEARED-IT: read ONLY to
   * decide whether a carrier is on record at all, never rendered as the
   * display label — `operator` above stays the single human-readable string
   * (MDF-500's own comment on the API side: a provider org id must never be
   * blended into that label, since the org may only be PROPOSED, awaiting
   * the carrier's own accept/reject, not yet a confirmed assignment). A leg
   * can carry this with `operator` still null — formal operator assignment
   * deliberately does not also set a carrierName string — and that leg has
   * already been assigned by a human; it is not what `legNeedsCarrier` exists
   * to catch.
   */
  operatedByProviderId: string | null;
  /**
   * MDF-849: the LEG's own district — where a driver has to be to take it,
   * never a candidate driver's own declared home district (that is a
   * per-driver field LegAssignModal shows separately, labelled "home").
   * Optional for the same cross-deploy reason as the other newer fields on
   * this interface.
   */
  district?: string | null;
  needsDriver: boolean;
  /**
   * CLOSE-20: the discriminant behind the flat `needsDriver` boolean above.
   * Optional and possibly absent even when present in the type — this field
   * is new on an already-live response shape, so a deploy where the backend
   * branch adding it hasn't landed yet simply omits the key. Every read of
   * it below falls through to the unchanged `needsDriver`-only behavior when
   * it's missing, so this board renders correctly either way.
   */
  needsDriverReason?: 'EXHAUSTED' | 'UNAVAILABLE' | null;
  /**
   * WS-F2-TERMINAL-HOURS/REQ10-ADMIN-RENDER: true only while this leg is
   * deferred waiting on a terminal's operating hours (or a party's own
   * availability window) — deliberately NOT folded into needsDriver/
   * needsDriverReason above: the sweeper is already re-evaluating this leg
   * every 20s and will dispatch it the instant the terminal reopens, so it
   * reads as "waiting, will self-correct" rather than "assign one by hand".
   * Optional for the same cross-deploy reason as needsDriverReason.
   */
  awaitingReopening?: boolean;
  /**
   * MDF-1709: true only for a LINE_HAUL leg that has arrived at its
   * destination terminal but whose custody handoff has not yet been
   * recorded — unlike `awaitingReopening`, nothing retries this
   * automatically, so it reads as an alarm needing a human. Optional for
   * the same cross-deploy reason as the other newer fields on this
   * interface. See `legAwaitingHandoff` (`@bmpl/shared`) for the exact rule.
   */
  awaitingHandoff?: boolean;
  /**
   * DISPATCH-2/MDF-624: the raw instant this leg was manually assigned and
   * is still waiting for the driver to accept — null for every other state
   * (automatic offer, already accepted, never assigned, or any closed leg).
   * A human assignment deliberately never expires on its own (`assignManual`
   * sets `offerExpiresAt: null` on purpose), which is exactly why a 3-day-
   * silent one looks identical to a 1-minute-old one without this. The API
   * gives a timestamp, not an `isStale` flag, on purpose — "too long" is a
   * UI judgement (see `MANUAL_ASSIGNMENT_STALE_HOURS` in lib/leg-state.ts),
   * not a backend truth. Optional for the same cross-deploy reason as needsDriverReason.
   */
  manualAssignmentPendingSince?: string | null;
}

interface OpsRow {
  id: string;
  reference: string;
  serviceLabel: string;
  status: string;
  statusLabel: string;
  isTest: boolean;
  customer: string | null;
  origin: string | null;
  destination: string | null;
  totalMinor: number;
  exceptionReason: string | null;
  needsAttention: boolean;
  needsDriver: boolean;
  createdAt: string;
  legs: OpsLeg[];
}

const STATUSES = [
  'AWAITING_PICKUP', 'FIRST_MILE', 'AT_ORIGIN_HUB', 'IN_TRANSIT',
  'AT_DESTINATION_HUB', 'OUT_FOR_DELIVERY', 'AWAITING_COLLECTION',
  'DELIVERED', 'EXCEPTION', 'RETURNED', 'REROUTED', 'CANCELLED',
];


const PAGE_SIZE = 20;

export default function LogisticsOpsPage() {
  const [rows, setRows] = useState<OpsRow[]>([]);
  const [status, setStatus] = useState('');
  const [includeTest, setIncludeTest] = useState(false);
  // CLOSE-21: a FILTER, not a sort — ticking this restricts the board to
  // shipments with at least one EXHAUSTED-or-UNAVAILABLE leg, same `AND`
  // alongside status/includeTest the backend already combines its filters
  // with. Unchecked (the default) is today's fully unfiltered behavior —
  // the param is additive and simply omitted, same pattern as includeTest.
  const [needsDriverOnly, setNeedsDriverOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [assigning, setAssigning] = useState<{ leg: OpsLeg; mode: 'assign' | 'reassign' } | null>(null);
  const [hiddenSimulation, setHiddenSimulation] = useState(0);
  const [canOperate, setCanOperate] = useState(false);

  // Assigning/reassigning a courier leg needs logistics.operate — the same
  // permission LegAssignModal's own writes require, so the trigger below and
  // the form it opens can never disagree. /me returns the same grant rows
  // the PermissionsGuard evaluates; on any doubt it stays hidden: fail
  // closed. This board only ever needed logistics.read to load (BMPL-270).
  useEffect(() => {
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => setCanOperate((me.adminPermissions ?? []).includes('logistics.operate')))
      .catch(() => setCanOperate(false));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (status) qs.set('status', status);
      if (includeTest) qs.set('includeTest', 'true');
      if (needsDriverOnly) qs.set('needsDriver', 'true');
      const res = await api.get<{ rows: OpsRow[]; total: number }>(`/admin/logistics/shipments?${qs}`);
      // The page on screen can empty under the operator (a shipment leaves the
      // filter). Step back rather than call a non-empty board empty.
      if (res.rows.length === 0 && res.total > 0 && page > 1) {
        setPage(Math.ceil(res.total / PAGE_SIZE));
        return;
      }
      setRows(res.rows);
      setTotal(res.total);
      setErr(null);
      // An empty board with the simulation filter on can be hiding the very
      // shipment somebody is walking through UAT with. One cheap count answers
      // "is there really nothing?" honestly instead of leaving it ambiguous.
      if (res.rows.length === 0 && !includeTest && !needsDriverOnly) {
        const withTest = await api.get<{ total: number }>(
          `/admin/logistics/shipments?${new URLSearchParams({ ...(status ? { status } : {}), includeTest: 'true', pageSize: '1' })}`,
        );
        setHiddenSimulation(Math.max(0, withTest.total - res.total));
      } else {
        setHiddenSimulation(0);
      }
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not load shipments.');
    } finally {
      setLoading(false);
    }
  }, [status, includeTest, needsDriverOnly, page]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <PageHeader
        breadcrumbs={adminCrumbs('Logistics')}
        title="Logistics"
        description="Multi-leg shipments across Belize. Local marketplace deliveries live under Dispatch."
        actions={
          <div className="flex flex-wrap gap-2">
            <Link href="/dashboard/logistics/handoff-desk" className="rounded-bmpl-md border border-slate-300 px-3 py-2 text-sm font-medium">
              Handoff desk
            </Link>
            <Link href="/dashboard/logistics/hubs" className="rounded-bmpl-md border border-slate-300 px-3 py-2 text-sm font-medium">
              Terminals
            </Link>
            <Link href="/dashboard/logistics/terminal-companies" className="rounded-bmpl-md border border-slate-300 px-3 py-2 text-sm font-medium">
              Terminal companies
            </Link>
            <Link href="/dashboard/logistics/routes" className="rounded-bmpl-md border border-slate-300 px-3 py-2 text-sm font-medium">
              Routes
            </Link>
            <Link href="/dashboard/logistics/courier-lanes" className="rounded-bmpl-md border border-slate-300 px-3 py-2 text-sm font-medium">
              Courier lanes
            </Link>
            <Link href="/dashboard/logistics/providers" className="rounded-bmpl-md border border-slate-300 px-3 py-2 text-sm font-medium">
              Carriers
            </Link>
          </div>
        }
      />

      <Card className="mt-4 p-3">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Status">
            <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
              <option value="">All</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s.replace(/_/g, ' ').toLowerCase()}
                </option>
              ))}
            </Select>
          </Field>
          <label className="flex min-h-[40px] items-center gap-2 text-sm text-[color:var(--bmpl-text-muted-strong)]">
            <input type="checkbox" checked={includeTest} onChange={(e) => { setIncludeTest(e.target.checked); setPage(1); }} />
            {/* Off by default so the board reflects real work. */}
            Include simulation shipments
          </label>
          <label className="flex min-h-[40px] items-center gap-2 text-sm text-[color:var(--bmpl-text-muted-strong)]">
            <input type="checkbox" checked={needsDriverOnly} onChange={(e) => { setNeedsDriverOnly(e.target.checked); setPage(1); }} />
            {/* A VIEW, not a ranking — this selects which shipments show up,
                it does not claim the rest of the board is ordered by urgency. */}
            Only shipments needing a driver
          </label>
          <Button onClick={() => void load()} variant="outline">
            Refresh
          </Button>
        </div>
      </Card>

      {loading && <LoadingRow className="mt-6" />}
      {err && <Alert tone="warning" className="mt-4">{err}</Alert>}
      {!loading && !err && rows.length === 0 && (
        <div className="mt-6">
          <EmptyState
            title={needsDriverOnly ? 'Nothing needs a driver right now' : 'No shipments'}
            description={
              needsDriverOnly
                ? 'No shipment currently has a leg that ran out of drivers or has none available.'
                : hiddenSimulation > 0
                  ? `Nothing matches those filters — but ${hiddenSimulation} simulation shipment${hiddenSimulation === 1 ? ' is' : 's are'} hidden by "Include simulation shipments".`
                  : 'Nothing matches those filters.'
            }
            action={
              needsDriverOnly ? undefined : hiddenSimulation > 0 ? (
                <Button variant="outline" onClick={() => { setIncludeTest(true); setPage(1); }}>
                  Show simulation shipments
                </Button>
              ) : undefined
            }
          />
        </div>
      )}

      <div className="mt-4 space-y-3">
        {rows.map((s) => {
        const needsCarrier = s.legs.some(legNeedsCarrier);
        // CLOSE-20: the shipment-level `needsDriver` boolean is still an
        // aggregate across legs with no reason of its own (Pam's contract —
        // a reason is a per-leg concept), but every leg that set it DOES
        // carry a reason once this field exists, so whether EXHAUSTED is
        // among them is still derivable here with no new data path. Where
        // the field is absent entirely (old deploy), `driverReasons` is
        // empty and this falls back to treating `needsDriver` as exhaustion,
        // exactly the card's pre-CLOSE-20 behavior.
        const driverReasons = s.legs.map((l) => l.needsDriverReason).filter((r): r is 'EXHAUSTED' | 'UNAVAILABLE' => !!r);
        const hasExhausted = driverReasons.includes('EXHAUSTED') || (s.needsDriver && driverReasons.length === 0);
        const hasUnavailableOnly = s.needsDriver && !hasExhausted;
        // MDF-624: a stale manual assignment is its own condition, distinct
        // from needsDriver/needsDriverReason — the dispatch engine is not
        // short a driver here, a human already assigned one and is simply
        // still waiting to hear back.
        const pendingManualLegs = s.legs.filter((l): l is OpsLeg & { manualAssignmentPendingSince: string } => !!l.manualAssignmentPendingSince);
        const hasStaleManual = pendingManualLegs.some((l) => manualAssignmentIsStale(l.manualAssignmentPendingSince));
        // REQ10-ADMIN-RENDER: a SEPARATE state from needsDriver above — a
        // deferred leg does not need an operator to assign one by hand, the
        // sweeper is already retrying it, so this never contributes to
        // hasExhausted/hasUnavailableOnly and gets its own, non-alarm card
        // treatment (same sky tone as hasUnavailableOnly below, never the
        // amber "needs assigning by hand" tone).
        const hasAwaitingReopening = s.legs.some((l) => l.awaitingReopening);
        return (
          <Card
            key={s.id}
            className={`p-4 ${
              s.needsAttention
                ? 'border-amber-300 bg-amber-50/40'
                : hasExhausted || needsCarrier || hasStaleManual
                  ? 'border-amber-200'
                  : hasUnavailableOnly || hasAwaitingReopening
                    ? 'border-sky-200'
                    : ''
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Link href={`/dashboard/logistics/${encodeURIComponent(s.reference)}`} className="font-mono text-sm font-semibold text-[color:var(--bmpl-link)] hover:underline">
                    {s.reference}
                  </Link>
                  <Badge tone={s.needsAttention ? 'warning' : 'info'}>{s.statusLabel}</Badge>
                  <Badge tone="neutral">{s.serviceLabel}</Badge>
                  {s.isTest && <Badge tone="neutral">Simulation</Badge>}
                </div>
                <p className="mt-1 break-words text-sm text-[color:var(--bmpl-text-muted-strong)]">
                  {[s.origin, s.destination].filter(Boolean).join(' → ') || '—'}
                </p>
                {s.customer && <p className="mt-0.5 text-xs text-[color:var(--bmpl-text-muted)]">{s.customer}</p>}
                {s.exceptionReason && (
                  <p className="mt-1 break-words text-sm font-medium text-amber-800">{s.exceptionReason}</p>
                )}
                {hasExhausted && !s.needsAttention && (
                  <p className="mt-1 text-sm font-medium text-amber-800">
                    A courier leg ran out of drivers — it needs assigning by hand.
                  </p>
                )}
                {hasUnavailableOnly && !s.needsAttention && (
                  <p className="mt-1 text-sm font-medium text-sky-800">
                    No driver is currently online for a courier leg. It may resolve on its own, or you can assign one by hand.
                  </p>
                )}
                {needsCarrier && !s.needsAttention && (
                  <p className="mt-1 text-sm font-medium text-amber-800">
                    A transport leg has no carrier assigned yet — it needs assigning by hand.
                  </p>
                )}
                {hasStaleManual && !s.needsAttention && (
                  <p className="mt-1 text-sm font-medium text-amber-800">
                    A manually assigned leg has gone {MANUAL_ASSIGNMENT_STALE_HOURS}+ hours without the driver accepting — see below.
                  </p>
                )}
                {hasAwaitingReopening && !s.needsAttention && (
                  <p className="mt-1 text-sm font-medium text-sky-800">
                    A courier leg is waiting for its terminal to reopen — it will be offered to a driver automatically, no action needed.
                  </p>
                )}
              </div>
              <p className="shrink-0 text-sm font-semibold tabular-nums text-[color:var(--bmpl-text)]">{money(s.totalMinor)}</p>
            </div>

            {/* The legs inline: an operator scanning the board should not have to
                open a shipment to see which step is stuck. */}
            <ol className="mt-3 flex flex-wrap gap-2">
              {s.legs.map((leg) => {
                const state = legState(leg);
                const mode = legAssignMode(s.legs, leg);
                return (
                  <li key={leg.id} className="rounded-bmpl-md border border-slate-200 bg-white px-2 py-1 text-xs">
                    <span className="font-medium text-slate-700">
                      {leg.sequence}. {leg.from} → {leg.to}
                    </span>
                    <Badge tone={state.tone} className="ml-1.5">
                      {state.label}
                    </Badge>
                    {leg.operator && <span className="ml-1.5 text-slate-500">{leg.operator}</span>}
                    {leg.manualAssignmentPendingSince && (
                      <Badge tone={manualAssignmentIsStale(leg.manualAssignmentPendingSince) ? 'warning' : 'info'} className="ml-1.5">
                        Awaiting driver · assigned {relativeTime(leg.manualAssignmentPendingSince)}
                      </Badge>
                    )}
                    {canOperate && mode && (
                      <button
                        type="button"
                        onClick={() => setAssigning({ leg, mode })}
                        className="ml-1.5 font-medium text-belize-blue hover:underline"
                      >
                        {mode === 'assign' ? 'Assign driver' : 'Reassign'}
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          </Card>
        );
        })}
      </div>

      {!loading && !err && rows.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-[color:var(--bmpl-text-muted-strong)]">
          <span>
            Showing {(page - 1) * PAGE_SIZE + 1}–{(page - 1) * PAGE_SIZE + rows.length} of {total}
          </span>
          <div className="flex gap-2">
            {page > 1 && (
              <Button size="sm" variant="outline" onClick={() => setPage((p) => p - 1)}>
                Previous
              </Button>
            )}
            {page * PAGE_SIZE < total && (
              <Button size="sm" variant="outline" onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            )}
          </div>
        </div>
      )}

      {assigning && (
        <LegAssignModal
          legId={assigning.leg.id}
          mode={assigning.mode}
          currentOperator={assigning.leg.operator}
          legDistrict={assigning.leg.district}
          onClose={() => setAssigning(null)}
          onDone={() => {
            setAssigning(null);
            void load();
          }}
        />
      )}
    </div>
  );
}
