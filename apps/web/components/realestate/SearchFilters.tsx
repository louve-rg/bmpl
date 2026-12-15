'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  DISTRICTS,
  DISTRICT_LABELS,
  LISTING_PURPOSES,
  LISTING_PURPOSE_LABELS,
  PROPERTY_TYPES,
  PROPERTY_TYPE_LABELS,
  FURNISHINGS,
  FURNISHING_LABELS,
  PROPERTY_SORTS,
  AREA_UNITS,
  AREA_UNIT_LABELS,
  type AreaUnit,
} from '@bmpl/shared';
import { Button, Input, Label, Select } from '../ui';
import { invalidNumericFields, isPriceSort, searchQuery, NUMERIC_FIELD_LABELS } from '../../lib/property-search';
import { PROPERTY_SORT_LABELS } from '../../lib/realestate';

export interface PropertyFilterValues {
  q?: string;
  purpose?: string;
  propertyType?: string;
  district?: string;
  locality?: string;
  currency?: string;
  reference?: string;
  parking?: string;
  areaUnit?: string;
  minPropertySize?: string;
  minLandSize?: string;
  amenities?: string;
  availableNow?: string;
  priceMin?: string;
  priceMax?: string;
  bedrooms?: string;
  bathrooms?: string;
  furnishing?: string;
  sort?: string;
}

/**
 * Property search + filters. Controlled client form that pushes the selected filters
 * to the URL (guests fully supported — results are rendered by the server page from
 * the query string).
 */
export function SearchFilters({ initial }: { initial: PropertyFilterValues }) {
  const router = useRouter();
  const [v, setV] = useState<PropertyFilterValues>(initial);
  const [invalid, setInvalid] = useState<string[]>([]);

  function set<K extends keyof PropertyFilterValues>(k: K, val: string) {
    setInvalid([]);
    setV((prev) => ({ ...prev, [k]: val || undefined }));
  }

  function apply(e: React.FormEvent) {
    e.preventDefault();
    const bad = invalidNumericFields(v as Record<string, string | undefined>);
    if (bad.length > 0) {
      setInvalid(bad);
      return;
    }
    const p = new URLSearchParams();
    for (const [k, val] of Object.entries(searchQuery(v as Record<string, string | undefined>))) {
      p.set(k, val);
    }
    p.set('page', '1');
    router.push(`/properties?${p.toString()}`);
  }

  function reset() {
    setInvalid([]);
    setV({});
    router.push('/properties');
  }

  return (
    <form onSubmit={apply} className="bmpl-card space-y-4 p-4 sm:p-5">
      <div>
        <Label htmlFor="re-q">Search properties</Label>
        <Input
          id="re-q"
          value={v.q ?? ''}
          onChange={(e) => set('q', e.target.value)}
          placeholder="Title, locality, agent or agency"
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <Label htmlFor="re-purpose">Purpose</Label>
          <Select id="re-purpose" value={v.purpose ?? ''} onChange={(e) => set('purpose', e.target.value)}>
            <option value="">Buy or rent</option>
            {LISTING_PURPOSES.map((p) => (
              <option key={p} value={p}>
                {LISTING_PURPOSE_LABELS[p]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="re-type">Property type</Label>
          <Select id="re-type" value={v.propertyType ?? ''} onChange={(e) => set('propertyType', e.target.value)}>
            <option value="">Any type</option>
            {PROPERTY_TYPES.map((t) => (
              <option key={t} value={t}>
                {PROPERTY_TYPE_LABELS[t]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="re-district">District</Label>
          <Select id="re-district" value={v.district ?? ''} onChange={(e) => set('district', e.target.value)}>
            <option value="">All districts</option>
            {DISTRICTS.map((d) => (
              <option key={d} value={d}>
                {DISTRICT_LABELS[d]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="re-locality">City, town or village</Label>
          <Input
            id="re-locality"
            value={v.locality ?? ''}
            onChange={(e) => set('locality', e.target.value)}
            placeholder="e.g. San Pedro"
          />
        </div>
        <div>
          <Label htmlFor="re-amenities">Amenities</Label>
          <Input
            id="re-amenities"
            value={v.amenities ?? ''}
            onChange={(e) => set('amenities', e.target.value)}
            placeholder="Comma separated, exact names"
          />
        </div>
        <div>
          <Label htmlFor="re-currency">Price currency</Label>
          <Select
            id="re-currency"
            // A price search is in BZ$ unless US$ is chosen, so that is what the box shows for one.
            value={v.currency ?? (v.priceMin || v.priceMax || isPriceSort(v.sort) ? 'BZD' : '')}
            onChange={(e) => set('currency', e.target.value)}
          >
            <option value="">All currencies</option>
            <option value="BZD">BZD — Belize dollars (BZ$)</option>
            <option value="USD">USD — US dollars (US$)</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="re-reference">Reference number</Label>
          <Input
            id="re-reference"
            value={v.reference ?? ''}
            onChange={(e) => set('reference', e.target.value)}
            placeholder="Exact listing reference"
          />
        </div>
        <div>
          <Label htmlFor="re-parking">Min. parking spaces</Label>
          <Input
            id="re-parking"
            inputMode="numeric"
            value={v.parking ?? ''}
            onChange={(e) => set('parking', e.target.value)}
            placeholder="Any"
          />
        </div>
        <div>
          <Label htmlFor="re-area-unit">Size unit</Label>
          <Select id="re-area-unit" value={v.areaUnit ?? 'SQ_FT'} onChange={(e) => set('areaUnit', e.target.value)}>
            {AREA_UNITS.map((u) => (
              <option key={u} value={u}>
                {AREA_UNIT_LABELS[u]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="re-floor">Min. floor area ({AREA_UNIT_LABELS[(v.areaUnit as AreaUnit) ?? 'SQ_FT']})</Label>
          <Input
            id="re-floor"
            inputMode="decimal"
            value={v.minPropertySize ?? ''}
            onChange={(e) => set('minPropertySize', e.target.value)}
            placeholder="Any"
          />
        </div>
        <div>
          <Label htmlFor="re-lot">Min. lot size ({AREA_UNIT_LABELS[(v.areaUnit as AreaUnit) ?? 'SQ_FT']})</Label>
          <Input
            id="re-lot"
            inputMode="decimal"
            value={v.minLandSize ?? ''}
            onChange={(e) => set('minLandSize', e.target.value)}
            placeholder="Any"
          />
        </div>
        <div>
          <Label htmlFor="re-price-min">Min. price ({v.currency === 'USD' ? 'US$' : 'BZ$'})</Label>
          <Input
            id="re-price-min"
            inputMode="decimal"
            value={v.priceMin ?? ''}
            onChange={(e) => set('priceMin', e.target.value)}
            placeholder="e.g. 50000"
          />
        </div>
        <div>
          <Label htmlFor="re-price-max">Max. price ({v.currency === 'USD' ? 'US$' : 'BZ$'})</Label>
          <Input
            id="re-price-max"
            inputMode="decimal"
            value={v.priceMax ?? ''}
            onChange={(e) => set('priceMax', e.target.value)}
            placeholder="e.g. 500000"
          />
        </div>
        <div>
          <Label htmlFor="re-beds">Min. bedrooms</Label>
          <Input
            id="re-beds"
            inputMode="numeric"
            value={v.bedrooms ?? ''}
            onChange={(e) => set('bedrooms', e.target.value)}
            placeholder="Any"
          />
        </div>
        <div>
          <Label htmlFor="re-baths">Min. bathrooms</Label>
          <Input
            id="re-baths"
            inputMode="numeric"
            value={v.bathrooms ?? ''}
            onChange={(e) => set('bathrooms', e.target.value)}
            placeholder="Any"
          />
        </div>
        <div>
          <Label htmlFor="re-furnishing">Furnishing</Label>
          <Select id="re-furnishing" value={v.furnishing ?? ''} onChange={(e) => set('furnishing', e.target.value)}>
            <option value="">Any</option>
            {FURNISHINGS.map((f) => (
              <option key={f} value={f}>
                {FURNISHING_LABELS[f]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="re-sort">Sort by</Label>
          <Select id="re-sort" value={v.sort === 'relevance' || v.sort === 'newest' ? '' : (v.sort ?? '')} onChange={(e) => set('sort', e.target.value)}>
            <option value="">{PROPERTY_SORT_LABELS.newest}</option>
            {PROPERTY_SORTS.filter((s) => s !== 'relevance' && s !== 'newest').map((s) => (
              <option key={s} value={s}>
                {PROPERTY_SORT_LABELS[s]}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {invalid.length > 0 && (
        <p role="alert" className="text-sm text-red-700">
          Enter a number in: {invalid.map((k) => NUMERIC_FIELD_LABELS[k] ?? k).join(', ')}. Use whole numbers for bedrooms, bathrooms and parking.
        </p>
      )}
      <label className="flex items-center gap-2 text-sm text-slate-700">
        <input
          type="checkbox"
          checked={v.availableNow === 'true'}
          onChange={(e) => set('availableNow', e.target.checked ? 'true' : '')}
        />
        Available now
      </label>

      <div className="flex flex-wrap gap-2">
        <Button type="submit">Search properties</Button>
        <Button type="button" variant="ghost" onClick={reset}>
          Clear filters
        </Button>
      </div>
    </form>
  );
}
