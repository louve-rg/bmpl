'use client';

import { DISTRICTS } from '@bmpl/shared';
import { Field, Input, Select, Textarea } from '../../../../../components/ui';
import { districtLabel, type FieldErrors, type RouteDraft } from '../_lib/route-form';

/**
 * The route's own fields -- shared by "new route" and "edit route" so the two
 * can never disagree about what a route is. Field names are the shared
 * `passengerRouteSchema`'s; nothing here is pre-filled or suggested (no
 * default towns, names, durations or fares -- those are the operator's facts).
 */
export function RouteFields({
  draft,
  onChange,
  errors,
  lockEndpoints = false,
}: {
  draft: RouteDraft;
  onChange: (next: RouteDraft) => void;
  errors: FieldErrors;
  /** Departures exist: the API refuses origin/destination changes, so the inputs are read-only. */
  lockEndpoints?: boolean;
}) {
  const set = <K extends keyof RouteDraft>(k: K, v: RouteDraft[K]) => onChange({ ...draft, [k]: v });
  const districtOptions = (
    <>
      <option value="">Select a district…</option>
      {DISTRICTS.map((d) => (
        <option key={d} value={d}>
          {districtLabel(d)}
        </option>
      ))}
    </>
  );

  return (
    <div className="space-y-4">
      <Field label="Service name" htmlFor="route-name" error={errors.name}>
        <Input id="route-name" value={draft.name} maxLength={120} onChange={(e) => set('name', e.target.value)} />
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Origin district" htmlFor="route-origin-district" error={errors.originDistrict}>
          <Select
            id="route-origin-district"
            value={draft.originDistrict}
            disabled={lockEndpoints}
            onChange={(e) => set('originDistrict', e.target.value)}
          >
            {districtOptions}
          </Select>
        </Field>
        <Field label="Origin town" htmlFor="route-origin-city" error={errors.originCity}>
          <Input
            id="route-origin-city"
            value={draft.originCity}
            maxLength={120}
            disabled={lockEndpoints}
            onChange={(e) => set('originCity', e.target.value)}
          />
        </Field>
        <Field label="Destination district" htmlFor="route-dest-district" error={errors.destinationDistrict}>
          <Select
            id="route-dest-district"
            value={draft.destinationDistrict}
            disabled={lockEndpoints}
            onChange={(e) => set('destinationDistrict', e.target.value)}
          >
            {districtOptions}
          </Select>
        </Field>
        <Field label="Destination town" htmlFor="route-dest-city" error={errors.destinationCity}>
          <Input
            id="route-dest-city"
            value={draft.destinationCity}
            maxLength={120}
            disabled={lockEndpoints}
            onChange={(e) => set('destinationCity', e.target.value)}
          />
        </Field>
      </div>

      <Field label="Description (optional)" htmlFor="route-description" error={errors.description}>
        <Textarea
          id="route-description"
          rows={3}
          maxLength={2000}
          value={draft.description}
          onChange={(e) => set('description', e.target.value)}
        />
      </Field>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field
          label="Schedule note (optional)"
          htmlFor="route-schedule-note"
          error={errors.scheduleNote}
          hint="Shown to riders as written. It is a label, not a timetable."
        >
          <Input
            id="route-schedule-note"
            value={draft.scheduleNote}
            maxLength={200}
            onChange={(e) => set('scheduleNote', e.target.value)}
          />
        </Field>
        <Field label="Duration, minutes (optional)" htmlFor="route-duration" error={errors.durationMinutes}>
          <Input
            id="route-duration"
            inputMode="numeric"
            value={draft.durationMinutes}
            onChange={(e) => set('durationMinutes', e.target.value)}
          />
        </Field>
        <Field
          label="Fare, BZ$ (optional)"
          htmlFor="route-fare"
          error={errors.fare ?? errors.baseFareMinor}
          hint="Enter the operator's confirmed fare only. Blank leaves the route unpriced, and departures on it cannot be booked."
        >
          <Input id="route-fare" inputMode="decimal" value={draft.fare} onChange={(e) => set('fare', e.target.value)} />
        </Field>
      </div>
    </div>
  );
}
