import {
  adminPassengerRouteSchema,
  passengerRouteStopsSchema,
  passengerRouteUpdateSchema,
  passengerTripCreateSchema,
} from '@bmpl/validation';
import type { Coordinates } from '@bmpl/shared';

/**
 * Form <-> API plumbing for the passenger route/departure authoring screens.
 *
 * Every rule here is the SHARED schema's (`@bmpl/validation/passenger`), run
 * client-side on the same object the API will receive -- this file adds no
 * field rule of its own, it only turns text inputs into the shapes those
 * schemas accept and turns their issues into a message per field.
 */

export interface StopDraft {
  /** Client-only React key. Order is array position; the API numbers stops itself. */
  key: string;
  district: string;
  city: string;
  name: string;
  /** The picker's own shape (MDF-admin-pins) — see
   *  apps/admin/components/maps/LocationPicker.tsx. */
  coordinates: Coordinates | null;
}

export interface RouteDraft {
  name: string;
  description: string;
  originDistrict: string;
  originCity: string;
  destinationDistrict: string;
  destinationCity: string;
  scheduleNote: string;
  durationMinutes: string;
  /** BZD dollars as typed ("12.50"). Converted to integer cents on the way out. */
  fare: string;
}

export interface RouteLike {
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
}

export interface StopLike {
  district: string;
  city: string;
  name: string | null;
  latitude?: number | string | null;
  longitude?: number | string | null;
}

export type FieldErrors = Record<string, string>;
type Result = { ok: true; payload: Record<string, unknown> } | { ok: false; errors: FieldErrors };

let stopCounter = 0;
export const newStopKey = () => `stop-${++stopCounter}`;

export const emptyStop = (): StopDraft => ({
  key: newStopKey(),
  district: '',
  city: '',
  name: '',
  coordinates: null,
});

export const emptyRouteDraft = (): RouteDraft => ({
  name: '',
  description: '',
  originDistrict: '',
  originCity: '',
  destinationDistrict: '',
  destinationCity: '',
  scheduleNote: '',
  durationMinutes: '',
  fare: '',
});

/** Cents -> the dollars string the fare input shows. Null/0 shows blank: "not priced". */
export function minorToFareInput(minor: number | null | undefined): string {
  if (minor == null || minor <= 0) return '';
  return (minor / 100).toFixed(2);
}

export const routeToDraft = (r: RouteLike): RouteDraft => ({
  name: r.name,
  description: r.description ?? '',
  originDistrict: r.originDistrict,
  originCity: r.originCity,
  destinationDistrict: r.destinationDistrict,
  destinationCity: r.destinationCity,
  scheduleNote: r.scheduleNote ?? '',
  durationMinutes: r.durationMinutes == null ? '' : String(r.durationMinutes),
  fare: minorToFareInput(r.baseFareMinor),
});

export const stopsToDrafts = (stops: StopLike[]): StopDraft[] =>
  stops.map((s) => {
    const lat = s.latitude == null ? null : Number(s.latitude);
    const lng = s.longitude == null ? null : Number(s.longitude);
    return {
      key: newStopKey(),
      district: s.district,
      city: s.city,
      name: s.name ?? '',
      coordinates: lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng) ? { latitude: lat, longitude: lng } : null,
    };
  });

/**
 * Dollars as typed -> integer BZD cents, by string arithmetic (never a float
 * multiply). Blank -> `undefined` ("leave the fare unset"). Anything that is
 * not a plain amount with at most two decimals -> `NaN`, surfaced as a field
 * error rather than guessed at.
 */
export function fareToMinor(input: string): number | undefined {
  const t = input.trim();
  if (t === '') return undefined;
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return Number.NaN;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
}

const blankToUndef = (s: string) => (s.trim() === '' ? undefined : s.trim());

export function stopsToPayload(drafts: StopDraft[]) {
  return drafts.map((s) => ({
    district: s.district,
    city: s.city,
    ...(blankToUndef(s.name) !== undefined ? { name: s.name.trim() } : {}),
    ...(s.coordinates ? { latitude: s.coordinates.latitude, longitude: s.coordinates.longitude } : {}),
  }));
}

/** Zod issues -> one message per dotted path (first issue wins). */
function issuesToErrors(issues: Array<{ path: PropertyKey[]; message: string }>): FieldErrors {
  const out: FieldErrors = {};
  for (const i of issues) {
    const key = i.path.map(String).join('.');
    if (!(key in out)) out[key] = i.message;
  }
  return out;
}

export function validateStops(
  drafts: StopDraft[],
): { ok: true; payload: ReturnType<typeof stopsToPayload> } | { ok: false; errors: FieldErrors } {
  const payload = stopsToPayload(drafts);
  const parsed = passengerRouteStopsSchema.safeParse(payload);
  if (parsed.success) return { ok: true, payload };
  // Path is [index, field]; the editor keys errors as `<index>.<field>`.
  return { ok: false, errors: issuesToErrors(parsed.error.issues) };
}

function routeFields(d: RouteDraft) {
  return {
    name: d.name,
    description: blankToUndef(d.description),
    originDistrict: d.originDistrict,
    originCity: d.originCity,
    destinationDistrict: d.destinationDistrict,
    destinationCity: d.destinationCity,
    scheduleNote: blankToUndef(d.scheduleNote),
    durationMinutes: blankToUndef(d.durationMinutes),
  };
}

/** POST /admin/passengers/routes -- the operator the route belongs to is required. */
export function buildCreatePayload(d: RouteDraft, providerProfileId: string, stops: StopDraft[]): Result {
  const fare = fareToMinor(d.fare);
  if (Number.isNaN(fare)) return { ok: false, errors: { fare: 'Enter an amount like 12.50, or leave blank.' } };
  const payload: Record<string, unknown> = {
    providerProfileId,
    ...routeFields(d),
    ...(fare !== undefined ? { baseFareMinor: fare } : {}),
    ...(stops.length ? { stops: stopsToPayload(stops) } : {}),
  };
  const parsed = adminPassengerRouteSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, errors: issuesToErrors(parsed.error.issues) };
  return { ok: true, payload };
}

/**
 * PATCH body: ONLY the fields that changed against the loaded route, so an
 * untouched (possibly frozen) field is never part of a request and the audit
 * row records exactly what the operator edited.
 */
export function buildUpdatePayload(original: RouteLike, d: RouteDraft): Result {
  const fare = fareToMinor(d.fare);
  if (Number.isNaN(fare)) return { ok: false, errors: { fare: 'Enter an amount like 12.50, or leave blank.' } };
  const before = routeToDraft(original);
  const payload: Record<string, unknown> = {};
  const f = routeFields(d);
  (['name', 'originDistrict', 'originCity', 'destinationDistrict', 'destinationCity'] as const).forEach((k) => {
    if (d[k] !== before[k]) payload[k] = f[k];
  });
  // Optional fields: the schema cannot express "clear this", so a blanked
  // field is simply not sent (the API keeps the stored value).
  (['description', 'scheduleNote', 'durationMinutes'] as const).forEach((k) => {
    if (d[k] !== before[k] && f[k] !== undefined) payload[k] = f[k];
  });
  if (d.fare !== before.fare && fare !== undefined) payload.baseFareMinor = fare;
  if (Object.keys(payload).length === 0) return { ok: false, errors: { _form: 'Nothing has changed.' } };
  const parsed = passengerRouteUpdateSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, errors: issuesToErrors(parsed.error.issues) };
  return { ok: true, payload };
}

/** `<input type="datetime-local">` value ("2026-12-05T08:30", browser-local) -> ISO instant. */
export function localInputToIso(v: string): string | null {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export function buildTripPayload(routeId: string, departureLocal: string, arrivalLocal: string): Result {
  const dep = localInputToIso(departureLocal);
  if (!dep) return { ok: false, errors: { scheduledDepartureAt: 'Choose a departure date and time.' } };
  const arr = arrivalLocal ? localInputToIso(arrivalLocal) : undefined;
  if (arrivalLocal && !arr) return { ok: false, errors: { scheduledArrivalAt: 'That arrival time is not valid.' } };
  const payload: Record<string, unknown> = {
    routeId,
    scheduledDepartureAt: dep,
    ...(arr ? { scheduledArrivalAt: arr } : {}),
  };
  const parsed = passengerTripCreateSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, errors: issuesToErrors(parsed.error.issues) };
  // The server also refuses a past departure (it owns "now"); say so early so
  // the operator does not need a round trip to learn it.
  if (new Date(dep).getTime() <= Date.now()) {
    return { ok: false, errors: { scheduledDepartureAt: 'That departure time has already passed.' } };
  }
  return { ok: true, payload };
}

/** Swap with a neighbour; returns the same array when the move is out of range. */
export function moveItem<T>(list: T[], index: number, delta: -1 | 1): T[] {
  const j = index + delta;
  if (index < 0 || index >= list.length || j < 0 || j >= list.length) return list;
  const next = list.slice();
  [next[index], next[j]] = [next[j]!, next[index]!];
  return next;
}

export const districtLabel = (d: string) => d.replace(/_/g, ' ');
