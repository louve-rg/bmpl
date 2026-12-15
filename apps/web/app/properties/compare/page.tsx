import { Check, X } from 'lucide-react';
import Link from 'next/link';
import { LISTING_PURPOSE_LABELS } from '@bmpl/shared';
import { Header } from '../../../components/landing/Header';
import { Footer } from '../../../components/landing/Footer';
import { serverGetSafe } from '../../../lib/server-api';
import { Alert, Breadcrumbs, Card } from '../../../components/ui';
import { CompareBar } from '../../../components/realestate/CompareBar';
import {
  type PropertyDetail,
  formatPrice,
  locationLabel,
  furnishingLabel,
  tenureLabel,
  areaUnitLabel,
  propertyTypeLabel,
  fmtDateOnly,
} from '../../../lib/realestate';
import { parseCompareSlugs } from '../../../lib/property-compare';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Compare properties · Belize Marketplace & Logistics' };

const dash = '—';
const area = (v: number | null, u: PropertyDetail['areaUnit']) =>
  v == null ? dash : `${v.toLocaleString()} ${areaUnitLabel(u)}`.trim();

const ROWS: { label: string; get: (p: PropertyDetail) => string }[] = [
  {
    label: 'Price',
    get: (p) =>
      formatPrice(p.priceMinor, { purpose: p.purpose, rentalPeriod: p.rentalPeriod, currency: p.currency }) +
      (p.negotiable ? ' (negotiable)' : ''),
  },
  { label: 'Currency', get: (p) => (p.currency === 'USD' ? 'USD (US$)' : 'BZD (BZ$)') },
  { label: 'Sale / rent', get: (p) => LISTING_PURPOSE_LABELS[p.purpose] },
  { label: 'Status', get: (p) => p.status.replace(/_/g, ' ').toLowerCase() },
  { label: 'Location', get: (p) => locationLabel(p.location) },
  { label: 'Type', get: (p) => propertyTypeLabel(p.propertyType) },
  { label: 'Bedrooms', get: (p) => String(p.bedrooms ?? dash) },
  { label: 'Bathrooms', get: (p) => String(p.bathrooms ?? dash) },
  { label: 'Floor area', get: (p) => area(p.propertySize, p.areaUnit) },
  { label: 'Lot size', get: (p) => area(p.landSize, p.areaUnit) },
  { label: 'Parking spaces', get: (p) => String(p.parkingSpaces ?? dash) },
  { label: 'Furnishing', get: (p) => (p.furnishing ? furnishingLabel(p.furnishing) : dash) },
  { label: 'Tenure', get: (p) => tenureLabel(p.tenure) || dash },
  { label: 'Year built', get: (p) => String(p.yearBuilt ?? dash) },
  { label: 'Available from', get: (p) => (p.availabilityDate ? fmtDateOnly(p.availabilityDate) : 'Now / not specified') },
  { label: 'Reference', get: (p) => p.reference },
];

export default async function ComparePage({ searchParams }: { searchParams: { slugs?: string } }) {
  const slugs = parseCompareSlugs(searchParams.slugs);
  const results = await Promise.all(
    slugs.map((s) => serverGetSafe<PropertyDetail>(`/properties/${encodeURIComponent(s)}`)),
  );
  const found = results.flatMap((r) => (r.ok ? [r.data] : []));
  const missing = results.length - found.length;
  const mixedCurrency = new Set(found.map((p) => p.currency)).size > 1;
  const allAmenities = Array.from(new Set(found.flatMap((p) => p.amenities))).sort();

  return (
    <>
      <Header />
      <main className="bg-slate-50 pb-24">
        <div className="container-bmpl py-6">
          <Breadcrumbs
            items={[{ label: 'Home', href: '/' }, { label: 'Real Estate', href: '/properties' }, { label: 'Compare' }]}
            className="mb-3"
          />
          <h1 className="text-2xl font-bold text-belize-navy">Compare properties</h1>
          {found.length < 2 ? (
            <Card className="mt-4 p-8 text-center text-slate-600">
              Select at least two properties to compare.{' '}
              <Link href="/properties" className="font-medium text-belize-blue hover:underline">
                Browse properties
              </Link>
            </Card>
          ) : (
            <>
              {missing > 0 && (
                <Alert tone="warning" className="mt-3">
                  {missing} selected listing{missing === 1 ? ' is' : 's are'} no longer available and{' '}
                  {missing === 1 ? 'was' : 'were'} left out.
                </Alert>
              )}
              {mixedCurrency && (
                <Alert tone="info" className="mt-3">
                  These listings are priced in different currencies (BZD and USD). Prices are shown as listed and are
                  never converted.
                </Alert>
              )}
              <div className="mt-4 overflow-x-auto rounded-bmpl-lg border border-slate-200 bg-white">
                <table className="w-full min-w-[640px] text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 text-left">
                      <th className="w-36 p-3" />
                      {found.map((p) => (
                        <th key={p.id} className="p-3 align-top">
                          <Link href={`/properties/${p.slug}`} className="font-semibold text-belize-navy hover:underline">
                            {p.title}
                          </Link>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {ROWS.map((r) => (
                      <tr key={r.label} className="border-b border-slate-100">
                        <th scope="row" className="p-3 text-left font-medium text-slate-500">
                          {r.label}
                        </th>
                        {found.map((p) => (
                          <td key={p.id} className="p-3 text-slate-800">
                            {r.get(p)}
                          </td>
                        ))}
                      </tr>
                    ))}
                    {allAmenities.length === 0 ? (
                      <tr>
                        <th scope="row" className="p-3 text-left font-medium text-slate-500">
                          Amenities
                        </th>
                        <td colSpan={found.length} className="p-3 text-slate-500">
                          None listed
                        </td>
                      </tr>
                    ) : (
                      allAmenities.map((a, i) => (
                        <tr key={a} className="border-b border-slate-100 last:border-0">
                          <th scope="row" className="p-3 text-left font-medium text-slate-500">
                            {i === 0 ? 'Amenities' : ''}
                          </th>
                          {found.map((p) => (
                            <td key={p.id} className="p-3">
                              <span className={p.amenities.includes(a) ? 'text-emerald-700' : 'text-slate-600'}>
                                <span className="sr-only">{p.amenities.includes(a) ? 'Has: ' : 'Does not list: '}</span>
                                {p.amenities.includes(a) ? (
                                  <Check className="mr-1 inline h-4 w-4 align-text-bottom" aria-hidden />
                                ) : (
                                  <X className="mr-1 inline h-4 w-4 align-text-bottom" aria-hidden />
                                )}
                                {a}
                              </span>
                            </td>
                          ))}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </main>
      <CompareBar />
      <Footer />
    </>
  );
}
