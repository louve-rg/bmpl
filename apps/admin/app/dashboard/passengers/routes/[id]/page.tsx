'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api, type ApiError } from '../../../../../lib/api';
import { adminCrumbs } from '../../../../../lib/admin-nav';
import { moneyOrDash } from '../../../../../lib/money';
import { Alert, Badge, Button, EmptyState, Field, Input, PageHeader, Spinner } from '../../../../../components/ui';
import { RouteFields } from '../_components/RouteFields';
import { StopsEditor } from '../_components/StopsEditor';
import { CancelTripModal } from '../_components/CancelTripModal';
import {
  buildTripPayload,
  buildUpdatePayload,
  districtLabel,
  routeToDraft,
  stopsToDrafts,
  validateStops,
  type FieldErrors,
  type RouteDraft,
  type StopDraft,
} from '../_lib/route-form';

/**
 * One passenger route: the authoring screen.
 *
 * Completes the controller's stated design ("admin reaches across all
 * owners"): open a route, edit it, replace its stops, publish a departure on
 * it, cancel one. The server remains the authority on every rule -- notably
 * that once ANY departure exists (cancelled ones included) the route's
 * endpoints and stops are frozen -- and its refusals are shown verbatim. The
 * frozen state is also stated up front and the inputs are locked, so the
 * operator is not left to discover it by failing a save.
 *
 * Nothing on this screen supplies a default: no town, name, fare, duration or
 * schedule is ever pre-filled from anywhere but the route's own stored values.
 */

interface RouteStop {
  id: string;
  sequence: number;
  district: string;
  city: string;
  name: string | null;
  latitude: number | string | null;
  longitude: number | string | null;
}

interface RouteDetail {
  id: string;
  name: string;
  description: string | null;
  originDistrict: string;
  originCity: string;
  destinationDistrict: string;
  destinationCity: string;
  scheduleNote: string | null;
  durationMinutes: number | null;
  baseFareMinor: number | null;
  isActive: boolean;
  isTest: boolean;
  stops?: RouteStop[];
  provider?: { id: string; businessName: string };
}

interface TripRow {
  id: string;
  reference: string;
  status: string;
  isTest: boolean;
  scheduledDepartureAt: string | null;
  scheduledArrivalAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  driverName: string | null;
  seatsConfirmed?: number;
  seatCapacity: number | null;
}

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-BZ', { dateStyle: 'medium', timeStyle: 'short' }) : '—';

/** A departure that has not begun is the only kind the API will cancel. */
const CANCELLABLE = new Set(['SCHEDULED', 'ASSIGNED']);

export default function PassengerRouteDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;

  const [route, setRoute] = useState<RouteDetail | null>(null);
  const [trips, setTrips] = useState<TripRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tripsError, setTripsError] = useState<string | null>(null);
  const [canModerate, setCanModerate] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setTripsError(null);
    const [r, t] = await Promise.allSettled([
      api.get<RouteDetail>(`/admin/passengers/routes/${id}`),
      api.get<TripRow[]>(`/admin/passengers/trips?routeId=${encodeURIComponent(id)}`),
    ]);
    if (r.status === 'fulfilled') setRoute(r.value);
    else setError((r.reason as ApiError).message ?? 'Could not load this route.');
    if (t.status === 'fulfilled') setTrips(t.value);
    else setTripsError((t.reason as ApiError).message ?? 'Could not load this route’s departures.');
    setLoading(false);
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // passengers.moderate gates every write control here; /me returns the grants
  // the API's own guard evaluates. Fail closed on any doubt.
  useEffect(() => {
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => setCanModerate((me.adminPermissions ?? []).includes('passengers.moderate')))
      .catch(() => setCanModerate(false));
  }, []);

  const crumbs = adminCrumbs(['Passengers', '/dashboard/passengers'], route?.name ?? 'Route');

  if (loading) {
    return (
      <div className="mx-auto max-w-4xl">
        <PageHeader breadcrumbs={crumbs} title="Route" />
        <div className="flex items-center gap-2 text-sm text-slate-500">
          <Spinner /> Loading route…
        </div>
      </div>
    );
  }

  if (error || !route) {
    return (
      <div className="mx-auto max-w-4xl">
        <PageHeader breadcrumbs={crumbs} title="Route" />
        <Alert tone="error">{error ?? 'Route not found.'}</Alert>
        <div className="mt-4 flex gap-2">
          <Button size="sm" variant="outline" onClick={() => { setLoading(true); void load(); }}>
            Try again
          </Button>
          <Link href="/dashboard/passengers" className="self-center text-sm font-medium text-belize-blue hover:underline">
            ← Passengers
          </Link>
        </div>
      </div>
    );
  }

  // Frozen once any departure exists. Unknown (departures failed to load) is
  // treated as NOT frozen for display only -- the server still decides.
  const frozen = (trips?.length ?? 0) > 0;

  return (
    <div className="mx-auto max-w-4xl space-y-8">
      <PageHeader
        breadcrumbs={crumbs}
        title={route.name}
        description={`${route.originCity}, ${districtLabel(route.originDistrict)} → ${route.destinationCity}, ${districtLabel(route.destinationDistrict)}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={route.isActive ? 'success' : 'neutral'}>{route.isActive ? 'Active' : 'Inactive'}</Badge>
            {route.isTest && <Badge tone="neutral">Simulation</Badge>}
            {route.provider && <span className="text-sm text-slate-600">{route.provider.businessName}</span>}
          </div>
        }
      />

      {notice && (
        <Alert tone="success" title={notice}>
          {null}
        </Alert>
      )}

      {frozen && (
        <Alert tone="info" title="This route has departures">
          Departures have been published on this route (cancelled ones count), so its origin, destination and stops can
          no longer change. Fare, name, description, schedule note, duration and active state can. To change the
          geography, deactivate this route and create a new one.
        </Alert>
      )}

      <EditRouteSection
        route={route}
        canModerate={canModerate}
        frozen={frozen}
        onSaved={(msg) => {
          setNotice(msg);
          void load();
        }}
      />

      <StopsSection
        route={route}
        canModerate={canModerate}
        frozen={frozen}
        onSaved={(msg) => {
          setNotice(msg);
          void load();
        }}
      />

      <DeparturesSection
        route={route}
        trips={trips}
        tripsError={tripsError}
        canModerate={canModerate}
        onChanged={(msg) => {
          setNotice(msg);
          void load();
        }}
        onRetry={() => void load()}
      />
    </div>
  );
}

/* ------------------------------------------------------------- edit route */

function EditRouteSection({
  route,
  canModerate,
  frozen,
  onSaved,
}: {
  route: RouteDetail;
  canModerate: boolean;
  frozen: boolean;
  onSaved: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<RouteDraft>(() => routeToDraft(route));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [serverErr, setServerErr] = useState<string | null>(null);

  // Re-seed whenever the server copy changes (after a save or refresh).
  useEffect(() => {
    setDraft(routeToDraft(route));
    setErrors({});
  }, [route]);

  async function save() {
    setServerErr(null);
    const built = buildUpdatePayload(route, draft);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await api.patch(`/admin/passengers/routes/${route.id}`, built.payload);
      onSaved('Route saved.');
    } catch (e) {
      setServerErr((e as ApiError).message ?? 'Could not save this route.');
    } finally {
      setBusy(false);
    }
  }

  async function setActive(next: boolean) {
    setServerErr(null);
    setBusy(true);
    try {
      await api.patch(`/admin/passengers/routes/${route.id}`, { isActive: next });
      onSaved(next ? 'Route reactivated.' : 'Route deactivated.');
    } catch (e) {
      setServerErr((e as ApiError).message ?? 'Could not change this route’s state.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="route-details-h">
      <h2 id="route-details-h" className="mb-3 text-base font-semibold text-belize-navy">
        Route details
      </h2>
      <div className="rounded-bmpl-xl border border-slate-200 bg-white p-5">
        {!canModerate ? (
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <ReadRow label="Description" value={route.description} />
            <ReadRow label="Schedule note" value={route.scheduleNote} />
            <ReadRow label="Duration" value={route.durationMinutes != null ? `${route.durationMinutes} min` : null} />
            <ReadRow
              label="Fare"
              value={route.baseFareMinor != null && route.baseFareMinor > 0 ? `BZ${moneyOrDash(route.baseFareMinor)}` : 'Not configured — departures cannot be booked'}
            />
          </dl>
        ) : (
          <>
            <RouteFields draft={draft} onChange={setDraft} errors={errors} lockEndpoints={frozen} />
            {errors._form && (
              <p className="mt-3 text-sm text-slate-600" role="status">
                {errors._form}
              </p>
            )}
            {serverErr && (
              <Alert tone="error" className="mt-4">
                {serverErr}
              </Alert>
            )}
            <div className="mt-5 flex flex-wrap justify-between gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void setActive(!route.isActive)}>
                {route.isActive ? 'Deactivate route' : 'Reactivate route'}
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void save()}>
                {busy ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function ReadRow({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-slate-800">{value || '—'}</dd>
    </div>
  );
}

/* ------------------------------------------------------------------ stops */

function StopsSection({
  route,
  canModerate,
  frozen,
  onSaved,
}: {
  route: RouteDetail;
  canModerate: boolean;
  frozen: boolean;
  onSaved: (msg: string) => void;
}) {
  const loaded = route.stops ?? [];
  const [stops, setStops] = useState<StopDraft[]>(() => stopsToDrafts(loaded));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [serverErr, setServerErr] = useState<string | null>(null);

  // The editor ALWAYS starts from the stored stops. PUT replaces the whole
  // list, so an editor that started empty would silently delete them all.
  useEffect(() => {
    setStops(stopsToDrafts(route.stops ?? []));
    setErrors({});
  }, [route]);

  async function save() {
    setServerErr(null);
    const v = validateStops(stops);
    if (!v.ok) {
      setErrors(v.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await api.put(`/admin/passengers/routes/${route.id}/stops`, v.payload);
      onSaved(`Stops saved (${v.payload.length}).`);
    } catch (e) {
      setServerErr((e as ApiError).message ?? 'Could not save the stops.');
    } finally {
      setBusy(false);
    }
  }

  const editable = canModerate && !frozen;

  return (
    <section aria-labelledby="route-stops-h">
      <h2 id="route-stops-h" className="mb-1 text-base font-semibold text-belize-navy">
        Stops
      </h2>
      <p className="mb-3 text-sm text-slate-600">
        Intermediate stops between {route.originCity} and {route.destinationCity}, in running order. Saving replaces the
        whole list with what is shown here.
      </p>
      {!editable && loaded.length === 0 ? (
        <EmptyState
          title="No intermediate stops"
          description={frozen ? 'This route runs straight from origin to destination, and is frozen now that departures exist.' : 'This route runs straight from origin to destination.'}
        />
      ) : !editable ? (
        <ol className="space-y-2">
          {loaded.map((s) => (
            <li key={s.id} className="rounded-bmpl-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700">
              {s.sequence}. {s.name ? `${s.name}, ` : ''}
              {s.city}, {districtLabel(s.district)}
            </li>
          ))}
        </ol>
      ) : (
        <>
          <StopsEditor stops={stops} onChange={setStops} errors={errors} />
          {serverErr && (
            <Alert tone="error" className="mt-4">
              {serverErr}
            </Alert>
          )}
          <div className="mt-4 flex justify-end">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save stops'}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/* ------------------------------------------------------------- departures */

function DeparturesSection({
  route,
  trips,
  tripsError,
  canModerate,
  onChanged,
  onRetry,
}: {
  route: RouteDetail;
  trips: TripRow[] | null;
  tripsError: string | null;
  canModerate: boolean;
  onChanged: (msg: string) => void;
  onRetry: () => void;
}) {
  const [departure, setDeparture] = useState('');
  const [arrival, setArrival] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [serverErr, setServerErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<TripRow | null>(null);

  async function create() {
    setServerErr(null);
    const built = buildTripPayload(route.id, departure, arrival);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await api.post('/admin/passengers/trips', built.payload);
      setDeparture('');
      setArrival('');
      onChanged('Departure published.');
    } catch (e) {
      setServerErr((e as ApiError).message ?? 'Could not publish this departure.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="route-trips-h">
      <h2 id="route-trips-h" className="mb-3 text-base font-semibold text-belize-navy">
        Departures
      </h2>

      {canModerate && (
        <div className="mb-4 rounded-bmpl-xl border border-slate-200 bg-white p-5">
          <h3 className="mb-3 text-sm font-semibold text-slate-800">Publish a departure</h3>
          {!route.isActive && (
            <Alert tone="warning" className="mb-3">
              This route is inactive. Reactivate it before publishing departures.
            </Alert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Departs"
              htmlFor="trip-departure"
              error={errors.scheduledDepartureAt}
              hint="Your browser’s local time."
            >
              <Input id="trip-departure" type="datetime-local" value={departure} onChange={(e) => setDeparture(e.target.value)} />
            </Field>
            <Field label="Arrives (optional)" htmlFor="trip-arrival" error={errors.scheduledArrivalAt}>
              <Input id="trip-arrival" type="datetime-local" value={arrival} onChange={(e) => setArrival(e.target.value)} />
            </Field>
          </div>
          <p className="mt-2 text-xs text-slate-500">
            The driver and vehicle are assigned afterwards from the Departures tab.
          </p>
          {serverErr && (
            <Alert tone="error" className="mt-3">
              {serverErr}
            </Alert>
          )}
          <div className="mt-4 flex justify-end">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void create()}>
              {busy ? 'Publishing…' : 'Publish departure'}
            </Button>
          </div>
        </div>
      )}

      {tripsError ? (
        <Alert tone="warning">
          {tripsError}{' '}
          <button type="button" className="font-medium underline" onClick={onRetry}>
            Try again
          </button>
        </Alert>
      ) : trips === null ? (
        <div className="flex items-center gap-2 text-sm text-slate-500">
          <Spinner /> Loading departures…
        </div>
      ) : trips.length === 0 ? (
        <EmptyState
          title="No departures yet"
          description={
            canModerate
              ? 'Nothing is published on this route. Use “Publish a departure” above to add the first one.'
              : 'Nothing has been published on this route.'
          }
        />
      ) : (
        <div className="space-y-3">
          {trips.map((t) => (
            <div key={t.id} className="rounded-bmpl-xl border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-semibold text-belize-navy">{t.reference}</span>
                <Badge tone={t.status === 'CANCELLED' || t.status === 'EXCEPTION' ? 'warning' : 'info'}>
                  {t.status.replace(/_/g, ' ').toLowerCase()}
                </Badge>
                {t.isTest && <Badge tone="neutral">Simulation</Badge>}
                {canModerate && CANCELLABLE.has(t.status) && (
                  <button
                    type="button"
                    onClick={() => setCancelling(t)}
                    className="text-xs font-medium text-red-700 hover:underline"
                  >
                    Cancel departure
                  </button>
                )}
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Departs {when(t.scheduledDepartureAt)}
                {t.scheduledArrivalAt ? ` · arrives ${when(t.scheduledArrivalAt)}` : ''}
                {t.driverName ? ` · ${t.driverName}` : ''}
                {t.seatsConfirmed != null && t.seatCapacity != null ? ` · ${t.seatsConfirmed}/${t.seatCapacity} seats confirmed` : ''}
              </p>
              {t.cancellationReason && (
                <p className="mt-1 text-xs font-medium text-amber-800">
                  Cancelled{t.cancelledAt ? ` ${when(t.cancelledAt)}` : ''}: {t.cancellationReason}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {cancelling && (
        <CancelTripModal
          trip={cancelling}
          onClose={() => setCancelling(null)}
          onDone={() => {
            setCancelling(null);
            onChanged(`Departure ${cancelling.reference} cancelled.`);
          }}
        />
      )}
    </section>
  );
}
