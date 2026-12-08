import { AREA_UNIT_LABELS, PROPERTY_TYPE_LABELS, LISTING_PURPOSE_LABELS } from '@bmpl/shared';
import { type ManagedProperty, formatPrice, locationLabel } from '../../lib/realestate';
import { Card } from '../ui';
import { PropertyGallery } from './PropertyGallery';

/**
 * What a buyer would read, built from the saved listing, for use before it is public
 * (the public page 404s until a listing is approved). Location follows the listing's
 * own visibility setting; the street address only shows for "exact address".
 */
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
      <p className="whitespace-pre-line text-sm text-[color:var(--bmpl-text-secondary)]">{l.description}</p>
      {l.amenities.length > 0 && <p className="text-sm text-[color:var(--bmpl-text-secondary)]">Amenities: {l.amenities.join(', ')}</p>}
      {l.utilities.length > 0 && <p className="text-sm text-[color:var(--bmpl-text-secondary)]">Utilities: {l.utilities.join(', ')}</p>}
    </Card>
  );
}
