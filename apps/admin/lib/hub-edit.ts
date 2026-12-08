/**
 * Editing rules for a terminal (logistics hub) — BMPL-139.
 *
 * The API's PATCH /admin/logistics/hubs/:id accepts a partial update of every
 * hub field, keyed by the stable id, so routes, history and handoffs survive
 * an edit. The console deliberately edits LESS than the API accepts (god's
 * BMPL-139 ruling): code, district and town drive planning and identity —
 * the planner attaches doors by town — so changing them is a routing
 * decision, not a correction, and they are display-only here. Editable:
 * display name, type, contact name and phone, address lines, the pin,
 * counter instructions, modes.
 *
 * What belongs in this module is the browser-side arithmetic of "what did the
 * operator actually change": the PATCH carries only changed fields, so the
 * audit trail records real changes, every unsent field (including isTest and
 * courierFeeMinor) stays untouched, and an untouched form is refused
 * client-side instead of round-tripping to the schema's "Nothing to update."
 *
 * Two server realities encoded rather than hidden: a saved pin can be moved
 * but not removed (coordinates are optional, never null, in updateHubSchema)
 * — a form with no pin at all is "leave unchanged" — and a contact phone
 * cannot be cleared (phoneSchema refuses the empty string) — an emptied
 * phone is "leave unchanged".
 */

import type { Coordinates } from '@bmpl/shared';

export interface EditableHub {
  id: string;
  name: string;
  type: string;
  addressLine1: string | null;
  addressLine2: string | null;
  latitude: number | null;
  longitude: number | null;
  modes: string[];
  instructions: string | null;
  contactName: string | null;
  contactPhone: string | null;
}

/** Everything else is a string in the form; the pin is the picker's own
 *  `Coordinates | null` (MDF-admin-pins: ported from apps/web's
 *  LocationPicker — see apps/admin/components/maps/LocationPicker.tsx). */
export interface HubEditForm {
  name: string;
  type: string;
  addressLine1: string;
  addressLine2: string;
  coordinates: Coordinates | null;
  modes: string[];
  instructions: string;
  contactName: string;
  contactPhone: string;
}

export function hubToForm(h: EditableHub): HubEditForm {
  return {
    name: h.name,
    type: h.type,
    addressLine1: h.addressLine1 ?? '',
    addressLine2: h.addressLine2 ?? '',
    coordinates: h.latitude != null && h.longitude != null ? { latitude: h.latitude, longitude: h.longitude } : null,
    modes: [...h.modes],
    instructions: h.instructions ?? '',
    contactName: h.contactName ?? '',
    contactPhone: h.contactPhone ?? '',
  };
}

/** Mirrors the server's own floor: a name of at least 2 characters and at
 *  least one mode. The picker itself can only ever hand back a complete
 *  coordinate pair or null (it has no way to produce one half of a pin), so
 *  the "both or neither" check the server also runs has nothing left to
 *  catch here. The server re-checks regardless — this only keeps Save honest. */
export function hubEditFormValid(form: HubEditForm): boolean {
  if (form.name.trim().length < 2) return false;
  if (form.modes.length === 0) return false;
  return true;
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/**
 * Only what changed. An empty object means "nothing changed" and must not be
 * sent.
 */
export function hubEditPatch(hub: EditableHub, form: HubEditForm): Record<string, unknown> {
  const patch: Record<string, unknown> = {};

  const name = form.name.trim();
  if (name.length >= 2 && name !== hub.name) patch.name = name;

  if (form.type !== hub.type) patch.type = form.type;

  // Optional text: the empty string is a real value to the API ("cleared").
  for (const key of ['addressLine1', 'addressLine2', 'instructions', 'contactName'] as const) {
    const next = form[key].trim();
    if (next !== (hub[key] ?? '')) patch[key] = next;
  }

  // The phone schema refuses '', so an emptied phone stays as it was.
  const phone = form.contactPhone.trim();
  if (phone !== '' && phone !== (hub.contactPhone ?? '')) patch.contactPhone = phone;

  // A pin moves as a pair or not at all; no pin in the form means unchanged
  // (the server has no "clear" for a saved pin — see the header comment).
  if (form.coordinates && (form.coordinates.latitude !== hub.latitude || form.coordinates.longitude !== hub.longitude)) {
    patch.latitude = form.coordinates.latitude;
    patch.longitude = form.coordinates.longitude;
  }

  if (!sameSet(form.modes, hub.modes)) patch.modes = form.modes;

  return patch;
}
