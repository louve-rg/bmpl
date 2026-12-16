'use client';

import { X } from 'lucide-react';
import { useState } from 'react';
import dynamic from 'next/dynamic';
import {
  DISTRICTS,
  DISTRICT_LABELS,
  LISTING_PURPOSES,
  LISTING_PURPOSE_LABELS,
  PROPERTY_TYPES,
  PROPERTY_TYPE_LABELS,
  FURNISHINGS,
  FURNISHING_LABELS,
  TENURES,
  RENTAL_PERIODS,
  RENTAL_PERIOD_LABELS,
  AREA_UNITS,
  AREA_UNIT_LABELS,
  LOCATION_VISIBILITIES,
  parseMoneyInputMinor,
  type ListingPurpose,
  type PropertyType,
  type Furnishing,
  type Tenure,
  type RentalPeriod,
  type AreaUnit,
  type LocationVisibility,
  type District,
  type Coordinates,
} from '@bmpl/shared';
import { type ApiError } from '../../lib/api';
import {
  type ManagedProperty,
  type PropertyInput,
  TENURE_LABELS,
  LOCATION_VISIBILITY_LABELS,
  LOCATION_VISIBILITY_HELP,
} from '../../lib/realestate';
import { Alert, Badge, Button, Card, Field, Input, Select } from '../ui';
import { ConfirmDialog } from '../ConfirmDialog';
import { PinVisibilityNotice, showsMapPin } from './PinVisibilityNotice';

/** Browser-only: Leaflet touches `window` at import time. Same picker
 *  checkout, vendor pickup locations and saved addresses all use, so an
 *  owner/agent places a pin the same way every other BML surface does. */
const LocationPicker = dynamic(
  () => import('../maps/LocationPicker').then((m) => m.LocationPicker),
  {
    ssr: false,
    loading: () => <div className="h-64 w-full animate-pulse rounded-bmpl-md border border-slate-200 bg-slate-100" aria-hidden />,
  },
);

const toMinor = (v: string) => parseMoneyInputMinor(v) ?? 0;
const toDollars = (m: number | null | undefined) => (m == null ? '' : (m / 100).toString());
const numOrNull = (v: string): number | null => (v.trim() === '' ? null : Number(v));
const strOrNull = (v: string): string | null => (v.trim() === '' ? null : v.trim());

interface FormState {
  purpose: ListingPurpose;
  propertyType: PropertyType;
  title: string;
  description: string;
  price: string;
  rentalPeriod: string;
  negotiable: boolean;
  district: string;
  locality: string;
  generalAddress: string;
  coordinates: Coordinates | null;
  locationVisibility: LocationVisibility;
  bedrooms: string;
  bathrooms: string;
  halfBathrooms: string;
  parkingSpaces: string;
  propertySize: string;
  landSize: string;
  areaUnit: string;
  yearBuilt: string;
  furnishing: string;
  tenure: string;
  petPolicy: string;
  availabilityDate: string;
  leaseTerm: string;
  condition: string;
  videoUrl: string;
  currency: string;
}

function fromDetail(d?: ManagedProperty): FormState {
  return {
    purpose: d?.purpose ?? 'FOR_SALE',
    propertyType: d?.propertyType ?? 'HOUSE',
    title: d?.title ?? '',
    description: d?.description ?? '',
    price: toDollars(d?.priceMinor),
    rentalPeriod: d?.rentalPeriod ?? '',
    negotiable: d?.negotiable ?? false,
    district: d?.district ?? '',
    locality: d?.locality ?? '',
    generalAddress: d?.generalAddress ?? '',
    coordinates: d?.latitude != null && d?.longitude != null ? { latitude: d.latitude, longitude: d.longitude } : null,
    locationVisibility: d?.locationVisibility ?? 'DISTRICT_ONLY',
    bedrooms: d?.bedrooms != null ? String(d.bedrooms) : '',
    bathrooms: d?.bathrooms != null ? String(d.bathrooms) : '',
    halfBathrooms: d?.halfBathrooms != null ? String(d.halfBathrooms) : '',
    parkingSpaces: d?.parkingSpaces != null ? String(d.parkingSpaces) : '',
    propertySize: d?.propertySize != null ? String(d.propertySize) : '',
    landSize: d?.landSize != null ? String(d.landSize) : '',
    areaUnit: d?.areaUnit ?? '',
    yearBuilt: d?.yearBuilt != null ? String(d.yearBuilt) : '',
    furnishing: d?.furnishing ?? '',
    tenure: d?.tenure ?? '',
    petPolicy: d?.petPolicy ?? '',
    availabilityDate: d?.availabilityDate ? d.availabilityDate.slice(0, 10) : '',
    leaseTerm: d?.leaseTerm ?? '',
    condition: d?.condition ?? '',
    videoUrl: d?.videoUrl ?? '',
    currency: d?.currency === 'USD' ? 'USD' : 'BZD',
  };
}

/**
 * Create / edit form for a property listing. Location deliberately excludes the exact
 * address — the public API never exposes it, so it is never captured or displayed here.
 * Amenities and utilities are managed as chip lists. Money is entered in the chosen currency
 * (converted to minor units on submit, never between currencies).
 */
export function PropertyForm({
  initial,
  submitLabel,
  continuingLabel,
  onSubmit,
}: {
  initial?: ManagedProperty;
  submitLabel: string;
  /** Set when a successful save leaves this page: the button stays busy with this label until it does. */
  continuingLabel?: string;
  /** Resolve `false` when nothing was saved (the user backed out). */
  onSubmit: (body: PropertyInput) => Promise<void | false>;
}) {
  const [v, setV] = useState<FormState>(fromDetail(initial));
  // The parent can change the saved visibility under us (the one-click notice on the
  // listing page saves it). Follow that one field; never re-seed the rest, or unsaved
  // edits would be lost.
  const [seenVisibility, setSeenVisibility] = useState(initial?.locationVisibility);
  if (initial && initial.locationVisibility !== seenVisibility) {
    setSeenVisibility(initial.locationVisibility);
    setV((s) => ({ ...s, locationVisibility: initial.locationVisibility }));
  }
  const [amenities, setAmenities] = useState<string[]>(initial?.amenities ?? []);
  const [utilities, setUtilities] = useState<string[]>(initial?.utilities ?? []);
  const [amenity, setAmenity] = useState('');
  const [utility, setUtility] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [continuing, setContinuing] = useState(false);

  function set<K extends keyof FormState>(k: K, val: FormState[K]) {
    setSaved(false);
    setV((prev) => ({ ...prev, [k]: val }));
  }

  function buildBody(): PropertyInput {
    return {
      purpose: v.purpose,
      propertyType: v.propertyType,
      title: v.title.trim(),
      description: v.description.trim(),
      priceMinor: toMinor(v.price),
      rentalPeriod: (v.rentalPeriod || null) as RentalPeriod | null,
      negotiable: v.negotiable,
      district: (v.district || null) as District | null,
      locality: strOrNull(v.locality),
      generalAddress: strOrNull(v.generalAddress),
      latitude: v.coordinates?.latitude ?? null,
      longitude: v.coordinates?.longitude ?? null,
      locationVisibility: v.locationVisibility,
      bedrooms: numOrNull(v.bedrooms),
      bathrooms: numOrNull(v.bathrooms),
      halfBathrooms: numOrNull(v.halfBathrooms),
      parkingSpaces: numOrNull(v.parkingSpaces),
      propertySize: numOrNull(v.propertySize),
      landSize: numOrNull(v.landSize),
      areaUnit: (v.areaUnit || null) as AreaUnit | null,
      yearBuilt: numOrNull(v.yearBuilt),
      furnishing: (v.furnishing || null) as Furnishing | null,
      tenure: (v.tenure || null) as Tenure | null,
      petPolicy: strOrNull(v.petPolicy),
      availabilityDate: v.availabilityDate || null,
      leaseTerm: strOrNull(v.leaseTerm),
      condition: strOrNull(v.condition),
      videoUrl: strOrNull(v.videoUrl),
      currency: v.currency as 'BZD' | 'USD',
      amenities,
      utilities,
    };
  }

  const [confirmWiden, setConfirmWiden] = useState(false);
  // Where the listing stood when this form opened: the saved tier, or the default for a new one.
  const startedHidden = !showsMapPin(initial?.locationVisibility ?? 'DISTRICT_ONLY');
  // MDF-1801: moving from a hidden tier to a map tier with a pin placed is the one save that
  // makes a location newly visible, so it takes an explicit second step.
  const widens = startedHidden && showsMapPin(v.locationVisibility) && v.coordinates != null;

  function save(e: React.FormEvent) {
    e.preventDefault();
    if (!validate()) return;
    if (widens) {
      setConfirmWiden(true);
      return;
    }
    void doSave();
  }

  function validate(): boolean {
    setError(null);
    setSaved(false);
    if (v.title.trim().length < 4 || v.description.trim().length < 20) {
      setError('A title (min 4 chars) and a description (min 20 chars) are required.');
      return false;
    }
    if (v.purpose === 'FOR_RENT' && !v.rentalPeriod) {
      setError('A rental listing needs a rental period.');
      return false;
    }
    return true;
  }

  async function doSave() {
    setError(null);
    setBusy(true);
    try {
      if ((await onSubmit(buildBody())) === false) {
        setBusy(false);
        return;
      }
      // The next page can take seconds to appear; re-enabling the button here would look
      // like nothing happened and invite a second, duplicate save.
      if (continuingLabel) {
        setContinuing(true);
        return;
      }
      setSaved(true);
      setBusy(false);
    } catch (e2) {
      setError((e2 as ApiError).message ?? 'Save failed.');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-6">
      {error && <Alert tone="error">{error}</Alert>}
      <ConfirmDialog
        open={confirmWiden}
        title="Show a map of this location?"
        description={`Once this listing is approved, everyone will be able to see a map of the area around your pin (about 1 km, never the exact pin)${v.locationVisibility === 'EXACT_ADDRESS' ? ' and the general address you typed' : ''}. You can switch back to a more private setting at any time.`}
        confirmLabel="Yes, show the map"
        cancelLabel="Keep it private"
        destructive={false}
        busy={false}
        onConfirm={() => {
          setConfirmWiden(false);
          void doSave();
        }}
        onClose={() => setConfirmWiden(false)}
      />

      <Card className="space-y-4 p-5 sm:p-6">
        <h2 className="bmpl-eyebrow">Overview</h2>
        <Field label="Listing title">
          <Input value={v.title} onChange={(e) => set('title', e.target.value)} required />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Purpose">
            <Select value={v.purpose} onChange={(e) => set('purpose', e.target.value as ListingPurpose)}>
              {LISTING_PURPOSES.map((p) => (
                <option key={p} value={p}>
                  {LISTING_PURPOSE_LABELS[p]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Property type">
            <Select value={v.propertyType} onChange={(e) => set('propertyType', e.target.value as PropertyType)}>
              {PROPERTY_TYPES.map((t) => (
                <option key={t} value={t}>
                  {PROPERTY_TYPE_LABELS[t]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Currency">
            <Select value={v.currency} onChange={(e) => set('currency', e.target.value)}>
              <option value="BZD">BZD — Belize dollars (BZ$)</option>
              <option value="USD">USD — US dollars (US$)</option>
            </Select>
          </Field>
          <Field label={`Price (${v.currency === 'USD' ? 'US$' : 'BZ$'})`}>
            <Input inputMode="decimal" value={v.price} onChange={(e) => set('price', e.target.value)} placeholder="0" />
          </Field>
          {v.purpose === 'FOR_RENT' && (
            <Field label="Rental period">
              <Select value={v.rentalPeriod} onChange={(e) => set('rentalPeriod', e.target.value)}>
                <option value="">Select…</option>
                {RENTAL_PERIODS.map((p) => (
                  <option key={p} value={p}>
                    {RENTAL_PERIOD_LABELS[p]}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
        <label className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-secondary)]">
          <input
            type="checkbox"
            checked={v.negotiable}
            onChange={(e) => set('negotiable', e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 text-belize-blue focus:ring-belize-accent"
          />
          Price is negotiable
        </label>
        <Field label="Description">
          <textarea className="bmpl-input" rows={5} value={v.description} onChange={(e) => set('description', e.target.value)} required />
        </Field>
      </Card>

      <Card className="space-y-4 p-5 sm:p-6">
        <h2 className="bmpl-eyebrow">Location</h2>
        <p className="text-xs text-[color:var(--bmpl-text-muted)]">
          The exact address is never shown publicly. Choose how much of the location to reveal.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="District">
            <Select value={v.district} onChange={(e) => set('district', e.target.value)}>
              <option value="">Select…</option>
              {DISTRICTS.map((d) => (
                <option key={d} value={d}>
                  {DISTRICT_LABELS[d]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Locality / town">
            <Input value={v.locality} onChange={(e) => set('locality', e.target.value)} />
          </Field>
          <Field label="General address (public)">
            <Input value={v.generalAddress} onChange={(e) => set('generalAddress', e.target.value)} placeholder="e.g. Near Central Park" />
          </Field>
          <Field label="Location visibility">
            <Select value={v.locationVisibility} onChange={(e) => set('locationVisibility', e.target.value as LocationVisibility)}>
              {LOCATION_VISIBILITIES.map((x) => (
                <option key={x} value={x}>
                  {LOCATION_VISIBILITY_LABELS[x]}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-xs text-[color:var(--bmpl-text-muted)]" data-testid="visibility-help">
              {LOCATION_VISIBILITY_HELP[v.locationVisibility]}
            </p>
          </Field>
        </div>
        {/*
          The exact pin is always captured here regardless of the visibility
          chosen above — the server-side `publicLocation()` gate (never this
          form) is what decides how much of it a stranger ever sees. Omitting
          `address` (no typed street address exists on this form — see the
          component note above) puts the picker in its standalone mode: the
          search box is the only lookup, which is the right fit for "Near
          Central Park"-style general-address text that isn't a geocodable
          street address anyway.
        */}
        <LocationPicker
          value={v.coordinates}
          onChange={(c) => set('coordinates', c)}
          district={v.district || undefined}
          heading="Exact pin (private)"
          hint="Drop the pin on the exact property. This is never shown to the public beyond what the location-visibility setting above allows."
        />
        <PinVisibilityNotice
          hasPin={v.coordinates != null}
          visibility={v.locationVisibility}
          onChoose={(x) => set('locationVisibility', x)}
        />
      </Card>

      <Card className="space-y-4 p-5 sm:p-6">
        <h2 className="bmpl-eyebrow">Property details</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Bedrooms">
            <Input inputMode="numeric" value={v.bedrooms} onChange={(e) => set('bedrooms', e.target.value)} />
          </Field>
          <Field label="Bathrooms">
            <Input inputMode="numeric" value={v.bathrooms} onChange={(e) => set('bathrooms', e.target.value)} />
          </Field>
          <Field label="Half baths">
            <Input inputMode="numeric" value={v.halfBathrooms} onChange={(e) => set('halfBathrooms', e.target.value)} />
          </Field>
          <Field label="Parking spaces">
            <Input inputMode="numeric" value={v.parkingSpaces} onChange={(e) => set('parkingSpaces', e.target.value)} />
          </Field>
          <Field label="Property size">
            <Input inputMode="decimal" value={v.propertySize} onChange={(e) => set('propertySize', e.target.value)} />
          </Field>
          <Field label="Land size">
            <Input inputMode="decimal" value={v.landSize} onChange={(e) => set('landSize', e.target.value)} />
          </Field>
          <Field label="Area unit">
            <Select value={v.areaUnit} onChange={(e) => set('areaUnit', e.target.value)}>
              <option value="">—</option>
              {AREA_UNITS.map((u) => (
                <option key={u} value={u}>
                  {AREA_UNIT_LABELS[u]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Year built">
            <Input inputMode="numeric" value={v.yearBuilt} onChange={(e) => set('yearBuilt', e.target.value)} />
          </Field>
          <Field label="Furnishing">
            <Select value={v.furnishing} onChange={(e) => set('furnishing', e.target.value)}>
              <option value="">—</option>
              {FURNISHINGS.map((f) => (
                <option key={f} value={f}>
                  {FURNISHING_LABELS[f]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Tenure">
            <Select value={v.tenure} onChange={(e) => set('tenure', e.target.value)}>
              <option value="">—</option>
              {TENURES.map((t) => (
                <option key={t} value={t}>
                  {TENURE_LABELS[t]}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Availability date (optional)">
            <Input type="date" value={v.availabilityDate} onChange={(e) => set('availabilityDate', e.target.value)} />
          </Field>
          <Field label="Lease term (optional)">
            <Input value={v.leaseTerm} onChange={(e) => set('leaseTerm', e.target.value)} />
          </Field>
          <Field label="Condition (optional)">
            <Input value={v.condition} onChange={(e) => set('condition', e.target.value)} />
          </Field>
          <Field label="Pet policy (optional)">
            <Input value={v.petPolicy} onChange={(e) => set('petPolicy', e.target.value)} />
          </Field>
          <Field label="Video URL (optional)">
            <Input value={v.videoUrl} onChange={(e) => set('videoUrl', e.target.value)} placeholder="https://" />
          </Field>
        </div>
      </Card>

      <ChipEditor
        title="Amenities"
        items={amenities}
        value={amenity}
        onValue={setAmenity}
        onAdd={(x) => setAmenities([...amenities, x])}
        onRemove={(i) => setAmenities(amenities.filter((_, j) => j !== i))}
        placeholder="e.g. Pool"
      />
      <ChipEditor
        title="Utilities"
        items={utilities}
        value={utility}
        onValue={setUtility}
        onAdd={(x) => setUtilities([...utilities, x])}
        onRemove={(i) => setUtilities(utilities.filter((_, j) => j !== i))}
        placeholder="e.g. Water included"
      />

      <div>
        <Button disabled={busy} size="lg">
          {continuing ? continuingLabel : busy ? 'Saving…' : submitLabel}
        </Button>
        {saved && (
          <span role="status" className="ml-3 text-sm font-medium text-[color:var(--bmpl-text-secondary)]">
            Saved.
          </span>
        )}
      </div>
    </form>
  );
}

function ChipEditor({
  title,
  items,
  value,
  onValue,
  onAdd,
  onRemove,
  placeholder,
}: {
  title: string;
  items: string[];
  value: string;
  onValue: (v: string) => void;
  onAdd: (v: string) => void;
  onRemove: (i: number) => void;
  placeholder: string;
}) {
  return (
    <Card className="space-y-4 p-5 sm:p-6">
      <h2 className="bmpl-eyebrow">{title}</h2>
      <div className="flex flex-wrap gap-2">
        {items.length === 0 && <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">None added.</p>}
        {items.map((x, i) => (
          <span key={`${x}-${i}`} className="inline-flex items-center gap-2 rounded-full bg-slate-100 px-3 py-1 text-sm text-slate-700">
            {x}
            <button type="button" aria-label={`Remove ${x}`} onClick={() => onRemove(i)} className="inline-flex h-6 w-6 items-center justify-center rounded-full text-xs text-red-600 hover:bg-red-50">
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input value={value} onChange={(e) => onValue(e.target.value)} placeholder={placeholder} className="max-w-xs" />
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            const t = value.trim();
            if (t) {
              onAdd(t);
              onValue('');
            }
          }}
        >
          Add
        </Button>
        {items.length > 0 && <Badge tone="neutral">{items.length}</Badge>}
      </div>
    </Card>
  );
}
