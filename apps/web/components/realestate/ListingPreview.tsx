'use client';

import dynamic from 'next/dynamic';
import { AREA_UNIT_LABELS, PROPERTY_TYPE_LABELS, LISTING_PURPOSE_LABELS } from '@bmpl/shared';
import { type ManagedProperty, formatPrice, locationLabel } from '../../lib/realestate';
import { approximateMapPoint } from '../../lib/property-map';
import { Card } from '../ui';
import { showsMapPin } from './PinVisibilityNotice';
import { PropertyGallery } from './PropertyGallery';

/**
 * What a buyer would read, built from the saved listing, for use before it is public
 * (the public page 404s until a listing is approved). Location follows the listing's
 * own visibility setting; the street address only shows for "exact address".
 */
/** Same map the public page draws. Browser-only (Leaflet). */
const MapPreview = dynamic(() => import('../maps/MapPreview').then((m) => m.MapPreview), {
  ssr: false,
  loading: () => <div className="h-48 w-full animate-pulse rounded-bmpl-md bg-slate-100" aria-hidden />,
});

export function ListingPreview({ listing: l }: { listing: ManagedProperty }) {
  const facts = [
    PROPERTY_TYPE_LABELS[l.propertyType],
    LISTING_PURPOSE_LABELS[l.purpose],
    l.bedrooms != null ? `${l.bedrooms} bed` : null,
    l.bathrooms != null ? `${l.bathrooms} bath` : null,
    l.propertySize != null && l.areaUnit ? `${l.propertySize} ${AREA_UNIT_LABELS[l.areaUnit]}` : null,
  ].filter(Boolean);
  const location = locationLabel({
    visibility: l.locationVisibility,
    district: l.district,
    locality: l.locality,
    generalAddress: l.locationVisibility === 'EXACT_ADDRESS' ? l.generalAddress : null,
  });

  // PRIVACY (MDF-1801): the owner sees what a customer would get, never their raw pin.
  // The point is built with the public page's own approximateMapPoint() (~1 km grid) and
  // only on the tiers where the API sends coordinates at all. The raw l.latitude/l.longitude
  // are never handed to the map.
  const mapPoint = showsMapPin(l.locationVisibility)
    ? approximateMapPoint({ visibility: l.locationVisibility, district: l.district, latitude: l.latitude, longitude: l.longitude })
    : null;

  return (
    <Card className="space-y-4 p-5" data-testid="listing-preview">
      <h2 className="bmpl-eyebrow">Preview</h2>
      <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">
        Built from your saved details and photos. The public page is laid out differently.
      </p>
      <PropertyGallery images={l.images} title={l.title} />
      <div>
        <p className="text-lg font-semibold">{l.title}</p>
        <p className="font-medium">
          {formatPrice(l.priceMinor, { purpose: l.purpose, rentalPeriod: l.rentalPeriod, currency: l.currency })}
          {l.negotiable ? ' · Negotiable' : ''}
        </p>
        <p className="text-sm text-[color:var(--bmpl-text-secondary)]">{location}</p>
        <p className="text-sm text-[color:var(--bmpl-text-secondary)]">{facts.join(' · ')}</p>
      </div>
      <div className="space-y-2" data-testid="preview-location">
        <p className="text-sm font-medium">Location as customers see it</p>
        {mapPoint ? (
          <>
            <MapPreview points={[mapPoint]} heightClassName="h-48" />
            <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">
              Approximate area only (about 1 km), not your exact pin.
            </p>
          </>
        ) : (
          <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]" data-testid="preview-no-map">
            {l.latitude != null && l.longitude != null
              ? 'No map is shown. Customers see only the location line above. Change the location visibility to show an area map.'
              : 'No map is shown because no pin has been placed.'}
          </p>
        )}
      </div>
      <p className="whitespace-pre-line text-sm text-[color:var(--bmpl-text-secondary)]">{l.description}</p>
      {l.amenities.length > 0 && <p className="text-sm text-[color:var(--bmpl-text-secondary)]">Amenities: {l.amenities.join(', ')}</p>}
      {l.utilities.length > 0 && <p className="text-sm text-[color:var(--bmpl-text-secondary)]">Utilities: {l.utilities.join(', ')}</p>}
    </Card>
  );
}
