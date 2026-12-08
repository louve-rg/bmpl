'use client';

import dynamic from 'next/dynamic';
import { DISTRICTS } from '@bmpl/shared';
import { Button, EmptyState, Field, Input, Select } from '../../../../../components/ui';
import { districtLabel, emptyStop, moveItem, type FieldErrors, type StopDraft } from '../_lib/route-form';

/** Browser-only: Leaflet touches `window` at import time. Same picker
 *  apps/web uses for checkout, vendor pickup and Real Estate listings, and
 *  the admin Terminals screen now uses for a hub's pin — a stop's pin is
 *  placed the same way every other BML surface does. */
const LocationPicker = dynamic(
  () => import('../../../../../components/maps/LocationPicker').then((m) => m.LocationPicker),
  {
    ssr: false,
    loading: () => <div className="h-64 w-full animate-pulse rounded-bmpl-md border border-slate-200 bg-slate-100" aria-hidden />,
  },
);

/**
 * The ordered intermediate-stop list. Order is array position -- the API
 * numbers the stops, a client never does -- so reordering is just moving an
 * entry. The caller sends the WHOLE list (PUT replaces), which is why the
 * list it passes in must be the loaded stops, not an empty one.
 */
export function StopsEditor({
  stops,
  onChange,
  errors,
  disabled = false,
}: {
  stops: StopDraft[];
  onChange: (next: StopDraft[]) => void;
  /** Keyed `<index>.<field>` as the shared stops schema reports them. */
  errors: FieldErrors;
  disabled?: boolean;
}) {
  const patch = (i: number, p: Partial<StopDraft>) => onChange(stops.map((s, j) => (j === i ? { ...s, ...p } : s)));

  return (
    <div className="space-y-3">
      {stops.length === 0 ? (
        <EmptyState
          title="No intermediate stops"
          description="The route runs from its origin straight to its destination. Add a stop only if the operator's service calls somewhere in between."
        />
      ) : (
        <ol className="space-y-3">
          {stops.map((s, i) => (
            <li key={s.key} className="rounded-bmpl-xl border border-slate-200 bg-white p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold text-belize-navy">Stop {i + 1}</span>
                {!disabled && (
                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      aria-label={`Move stop ${i + 1} up`}
                      disabled={i === 0}
                      onClick={() => onChange(moveItem(stops, i, -1))}
                    >
                      Up
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      aria-label={`Move stop ${i + 1} down`}
                      disabled={i === stops.length - 1}
                      onClick={() => onChange(moveItem(stops, i, 1))}
                    >
                      Down
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      aria-label={`Remove stop ${i + 1}`}
                      onClick={() => onChange(stops.filter((_, j) => j !== i))}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="District" htmlFor={`stop-${i}-district`} error={errors[`${i}.district`]}>
                  <Select
                    id={`stop-${i}-district`}
                    value={s.district}
                    disabled={disabled}
                    onChange={(e) => patch(i, { district: e.target.value })}
                  >
                    <option value="">Select a district…</option>
                    {DISTRICTS.map((d) => (
                      <option key={d} value={d}>
                        {districtLabel(d)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Town" htmlFor={`stop-${i}-city`} error={errors[`${i}.city`]}>
                  <Input
                    id={`stop-${i}-city`}
                    value={s.city}
                    maxLength={120}
                    disabled={disabled}
                    onChange={(e) => patch(i, { city: e.target.value })}
                  />
                </Field>
                <Field label="Stop name (optional)" htmlFor={`stop-${i}-name`} error={errors[`${i}.name`]}>
                  <Input
                    id={`stop-${i}-name`}
                    value={s.name}
                    maxLength={120}
                    disabled={disabled}
                    onChange={(e) => patch(i, { name: e.target.value })}
                  />
                </Field>
              </div>
              <div className="mt-3">
                <LocationPicker
                  value={s.coordinates}
                  onChange={(c) => patch(i, { coordinates: c })}
                  district={s.district || undefined}
                  disabled={disabled}
                  heading="Stop pin (optional)"
                  hint="Drop the pin on this stop, or leave it unset."
                />
                {(errors[`${i}.latitude`] || errors[`${i}.longitude`]) && (
                  <p className="mt-1 text-xs text-red-600">{errors[`${i}.latitude`] ?? errors[`${i}.longitude`]}</p>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
      {!disabled && (
        <Button size="sm" variant="outline" type="button" disabled={stops.length >= 50} onClick={() => onChange([...stops, emptyStop()])}>
          Add stop
        </Button>
      )}
    </div>
  );
}
