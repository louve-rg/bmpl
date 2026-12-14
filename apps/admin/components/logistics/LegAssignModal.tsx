'use client';

import { useEffect, useState } from 'react';
import { api, type ApiError } from '../../lib/api';
import { Button, Field, Select, Spinner, Textarea } from '../ui';

/**
 * Hand a shipment courier leg to a driver, or take it away from one.
 *
 * Mirrors the deliveries dispatch console's assign modal — the interaction an
 * operator already knows — pointed at the shipping leg endpoints. The candidate
 * list is rendered in the order the API returns it: everyone on it is already
 * online, approved, in-district and driving an approved vehicle with valid
 * documents, and this screen does not re-rank, re-sort or invent any figure
 * (distance, ETA, capacity) the endpoint does not send.
 *
 * No permission check lives IN this modal (BMPL-270): its only trigger — the
 * "Assign driver"/"Reassign" link on the logistics board — is itself gated
 * on logistics.operate in logistics/page.tsx, the same permission every
 * write below needs. A viewer without it never sees the trigger, so this
 * component never mounts for them; there is no informational content here
 * worth showing a non-operator the way, say, a rate or a schedule is.
 */

interface EligibleVehicle {
  id: string;
  type: string | null;
  make: string | null;
  model: string | null;
  licencePlate: string | null;
  isPrimary: boolean;
}

interface EligibleDriver {
  driverProfileId: string;
  displayName: string | null;
  name: string;
  homeDistrict: string | null;
  completedDeliveries: number | null;
  activeJobs: number | null;
  vehicles: EligibleVehicle[];
}

/**
 * A driver the server deliberately left OFF the list above, with the reason it
 * names (WS-A-EDWARD-DISPATCH). The reason is the server's own sentence and is
 * shown verbatim: this screen does not work out why anyone was excluded.
 */
export interface ExcludedDriver {
  driverProfileId: string;
  name: string;
  displayName: string | null;
  reasonCode: string;
  reason: string;
}

/** A load figure the API does not know is shown as unknown, never as zero. */
const loadLabel = (n: number | null) =>
  n == null ? 'load unknown' : `${n} live job${n === 1 ? '' : 's'}`;

export function LegAssignModal({
  legId,
  mode,
  currentOperator,
  legDistrict,
  onClose,
  onDone,
}: {
  legId: string;
  mode: 'assign' | 'reassign';
  /** Who has the leg now, so a reassignment says who it is being taken from. */
  currentOperator: string | null;
  /**
   * MDF-849: the LEG's own district — where a driver has to be to take it
   * (`ShipmentDispatchService.districtFor`'s rule), never a candidate
   * driver's own declared home district. Before this, nothing in this modal
   * said which district the assignment was actually FOR, so the only
   * district visible was each driver's own — which a driver can be eligible
   * in without it being their home district, and an admin reading it as
   * the leg's own caused a real mis-assignment. Optional for the same
   * cross-deploy reason as every other field this admin console treats
   * this way: the API half of this fix can land first.
   */
  legDistrict?: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [drivers, setDrivers] = useState<EligibleDriver[] | null>(null);
  // null = not known (endpoint absent, still loading or failed): say nothing rather than guess.
  const [excluded, setExcluded] = useState<ExcludedDriver[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [driverId, setDriverId] = useState('');
  const [vehicleId, setVehicleId] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const list = await api.get<EligibleDriver[]>(`/admin/logistics/legs/${legId}/eligible-drivers`);
        if (active) setDrivers(list);
        // The explanation is additive: if it cannot be read, the assignment still works.
        api
          .get<ExcludedDriver[]>(`/admin/logistics/legs/${legId}/excluded-drivers`)
          .then((ex) => {
            if (active && Array.isArray(ex)) setExcluded(ex);
          })
          .catch(() => {});
      } catch (e) {
        const ex = e as ApiError;
        if (active) {
          setLoadErr(ex.status === 403 ? 'You do not have permission to assign drivers.' : ex.message ?? 'Failed to load drivers.');
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [legId]);

  const selectedDriver = drivers?.find((d) => d.driverProfileId === driverId) ?? null;

  async function submit() {
    if (!driverId || !vehicleId) {
      setErr('Select a driver and vehicle.');
      return;
    }
    if (mode === 'reassign' && !reason.trim()) {
      setErr('A reason is required to reassign.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      if (mode === 'assign') {
        await api.post(`/admin/logistics/legs/${legId}/assign`, { driverProfileId: driverId, vehicleId });
      } else {
        await api.post(`/admin/logistics/legs/${legId}/reassign`, { driverProfileId: driverId, vehicleId, reason: reason.trim() });
      }
      onDone();
    } catch (e) {
      setErr((e as ApiError).message ?? 'Action failed.');
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={mode === 'assign' ? 'Assign driver' : 'Reassign driver'}>
      {/* data-theme="light": same mechanism and fix as passengers/page.tsx's
          identical assign modal and dispatch/[id]'s Modal (#520) -- a literal
          opaque bg-white panel inside AdminShell's ambient glass scope, two
          leaking nodes (close icon, Cancel button's outline variant). */}
      <div data-theme="light" className="w-full max-w-md rounded-bmpl-xl border border-slate-200 bg-white p-5 shadow-bmpl-lg">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-belize-navy">
            {mode === 'assign' ? 'Assign driver' : 'Reassign driver'}
          </h2>
          <button onClick={onClose} className="text-[color:var(--bmpl-text-muted-strong)] hover:text-slate-600" aria-label="Close">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="h-5 w-5">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        {legDistrict && (
          <p className="mb-3 text-sm text-slate-600">
            This leg needs a driver in <span className="font-medium text-slate-800">{legDistrict.replace(/_/g, ' ')}</span>.
          </p>
        )}

        {mode === 'reassign' && currentOperator && (
          <p className="mb-3 text-sm text-slate-600">
            Currently with <span className="font-medium text-slate-800">{currentOperator}</span>.
          </p>
        )}

        {loadErr ? (
          <p className="rounded-bmpl-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{loadErr}</p>
        ) : drivers === null ? (
          <div className="flex items-center gap-2 text-sm text-slate-500">
            <Spinner className="h-4 w-4" /> Loading eligible drivers…
          </div>
        ) : drivers.length === 0 ? (
          excluded && excluded.length > 0 ? (
            <div className="space-y-2">
              <p className="text-sm text-slate-700">
                No driver can take this leg right now, but {excluded.length === 1 ? 'one driver exists' : `${excluded.length} drivers exist`} and
                {excluded.length === 1 ? ' is' : ' are'} left out for the reason{excluded.length === 1 ? '' : 's'} below. Fixing the cause may be all that is needed.
              </p>
              <ExcludedList excluded={excluded} />
            </div>
          ) : (
            <p className="text-sm text-slate-500">
              No eligible driver is available for this leg right now — nobody online in this district can take it.
            </p>
          )
        ) : (
          <div className="space-y-4">
            <Field label="Driver">
              <Select
                value={driverId}
                onChange={(e) => {
                  setDriverId(e.target.value);
                  setVehicleId('');
                }}
              >
                <option value="">Select a driver…</option>
                {drivers.map((d) => (
                  <option key={d.driverProfileId} value={d.driverProfileId}>
                    {d.displayName || d.name}
                    {` · ${loadLabel(d.activeJobs)}`}
                    {/* MDF-849: explicitly labelled "home" — this is the DRIVER's
                        own declared district, not necessarily the leg's own (see
                        the leg-district line above this list); a driver can be
                        eligible here via a configured service area that differs
                        from it. */}
                    {d.homeDistrict ? ` · home: ${d.homeDistrict.replace(/_/g, ' ')}` : ''}
                    {d.completedDeliveries != null ? ` · ${d.completedDeliveries} done` : ''}
                  </option>
                ))}
              </Select>
            </Field>

            <p className="text-xs text-slate-500">
              Only drivers who are online, approved, in this district and holding an approved vehicle with
              valid registration and insurance are listed.
            </p>

            {excluded && excluded.length > 0 && (
              <details className="rounded-bmpl-lg border border-slate-200 px-3 py-2 text-sm">
                <summary className="cursor-pointer font-medium text-slate-700">
                  {excluded.length} driver{excluded.length === 1 ? '' : 's'} not listed, and why
                </summary>
                <div className="mt-2">
                  <ExcludedList excluded={excluded} />
                </div>
              </details>
            )}

            {selectedDriver && (
              <Field label="Vehicle">
                {selectedDriver.vehicles.length === 0 ? (
                  <p className="text-sm text-slate-500">This driver has no vehicles available.</p>
                ) : (
                  <Select value={vehicleId} onChange={(e) => setVehicleId(e.target.value)}>
                    <option value="">Select a vehicle…</option>
                    {selectedDriver.vehicles.map((v) => (
                      <option key={v.id} value={v.id}>
                        {[v.make, v.model].filter(Boolean).join(' ') || v.type || 'Vehicle'}
                        {v.type ? ` · ${v.type}` : ''}
                        {v.licencePlate ? ` · ${v.licencePlate}` : ''}
                        {v.isPrimary ? ' (primary)' : ''}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            )}

            {mode === 'reassign' && (
              <Field label="Reason">
                <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this leg being reassigned?" />
              </Field>
            )}

            {err && <p className="text-sm font-medium text-red-600">{err}</p>}

            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={submit} disabled={busy}>
                {busy ? 'Submitting…' : mode === 'assign' ? 'Assign' : 'Reassign'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function ExcludedList({ excluded }: { excluded: ExcludedDriver[] }) {
  return (
    <ul className="space-y-2" aria-label="Drivers not listed">
      {excluded.map((d) => (
        <li key={d.driverProfileId} className="rounded-bmpl-md bg-slate-50 px-3 py-2 text-sm">
          <span className="font-medium text-slate-800">{d.displayName || d.name}</span>
          <span className="block text-slate-600">{d.reason}</span>
        </li>
      ))}
    </ul>
  );
}
