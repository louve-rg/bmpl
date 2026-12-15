import Link from 'next/link';
import { Header } from '../../components/landing/Header';
import { Footer } from '../../components/landing/Footer';
import { serverGetSafe } from '../../lib/server-api';
import { Alert, Breadcrumbs } from '../../components/ui';
import { CompareBar } from '../../components/realestate/CompareBar';
import { SaveSearchButton } from '../../components/realestate/SaveSearchButton';
import { invalidNumericFields, isPriceSort, searchQuery, NUMERIC_FIELD_LABELS } from '../../lib/property-search';
import { PropertyGrid } from '../../components/realestate/PropertyCard';
import { SearchFilters, type PropertyFilterValues } from '../../components/realestate/SearchFilters';
import type { PropertyList as PropertyListType } from '../../lib/realestate';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Real Estate · Belize Marketplace & Logistics' };

const FILTER_KEYS = [
  'q',
  'purpose',
  'propertyType',
  'district',
  'locality',
  'currency',
  'reference',
  'parking',
  'areaUnit',
  'minPropertySize',
  'minLandSize',
  'amenities',
  'availableNow',
  'priceMin',
  'priceMax',
  'bedrooms',
  'bathrooms',
  'furnishing',
  'sort',
] as const;

export default async function PropertiesPage({
  searchParams,
}: {
  searchParams: Record<string, string | undefined>;
}) {
  const picked: Record<string, string | undefined> = {};
  for (const key of FILTER_KEYS) picked[key] = searchParams[key];
  const apiParams = new URLSearchParams(searchQuery(picked));
  // There is no exchange rate, so BZ$ and US$ amounts cannot be ranked together: a price sort or
  // price range is always answered in one currency, and the page says which.
  const sort = apiParams.get('sort') ?? undefined;
  if (isPriceSort(sort) && !apiParams.has('currency')) apiParams.set('currency', 'BZD');
  const comparesPrices = isPriceSort(sort) || apiParams.has('priceMin') || apiParams.has('priceMax');
  const shown = apiParams.get('currency') === 'USD' ? 'US$' : 'BZ$';
  const other = shown === 'US$' ? { code: 'BZD', label: 'BZ$' } : { code: 'USD', label: 'US$' };
  apiParams.set('page', /^[1-9]\d{0,5}$/.test(searchParams.page ?? '') ? searchParams.page! : '1');
  // A typed or shared link can carry a filter that is not a number; it is dropped, so say so.
  const ignored = invalidNumericFields(picked).map((k) => NUMERIC_FIELD_LABELS[k] ?? k);

  const listRes = await serverGetSafe<PropertyListType>(`/properties?${apiParams.toString()}`);

  const rejected = listRes.ok ? undefined : listRes.rejected;
  const unavailable = !listRes.ok && !rejected;
  const data = listRes.ok ? listRes.data : { total: 0, page: 1, pageSize: 20, items: [] };
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));

  const initial: PropertyFilterValues = {};
  for (const key of FILTER_KEYS) {
    if (searchParams[key]) initial[key] = searchParams[key];
  }

  const pageHref = (page: number) => {
    const p = new URLSearchParams();
    for (const key of FILTER_KEYS) if (searchParams[key]) p.set(key, searchParams[key]!);
    p.set('page', String(page));
    return `/properties?${p.toString()}`;
  };

  const otherCurrencyHref = () => {
    const p = new URLSearchParams(pageHref(1).split('?')[1]);
    p.set('currency', other.code);
    return `/properties?${p.toString()}`;
  };

  return (
    <>
      <Header />
      <main className="bg-slate-50 pb-20">
        <div className="container-bmpl pt-6">
          <Breadcrumbs
            items={[
              { label: 'Home', href: '/' },
              { label: 'Real Estate' },
            ]}
            className="mb-3"
          />
        </div>
        <section className="bg-gradient-to-r from-belize-navy to-belize-blue">
          <div className="container-bmpl py-12 sm:py-16">
            <p className="text-sm font-semibold uppercase tracking-wide text-belize-accent">Belize Real Estate</p>
            <h1 className="mt-2 text-3xl font-bold text-white sm:text-4xl">Find property across Belize</h1>
            <p className="mt-3 max-w-2xl text-blue-100">
              Browse homes, land, and commercial property for sale or rent across all six districts. Save
              listings, enquire, and book viewings in minutes.
            </p>
            <p className="mt-4 flex flex-wrap gap-4 text-sm font-semibold">
              <Link href="/properties/agents" className="text-white underline underline-offset-4">Find an agent</Link>
              <Link href="/properties/agencies" className="text-white underline underline-offset-4">Find an agency</Link>
            </p>
          </div>
        </section>

        <div className="container-bmpl -mt-8 pb-14">
          <SearchFilters initial={initial} />
          <div className="mt-3">
            <SaveSearchButton filters={initial as Record<string, string | undefined>} />
          </div>

          {ignored.length > 0 && (
            <div className="mt-4">
              <Alert tone="warning">
                {`${ignored.join(', ')} ${ignored.length === 1 ? 'was ignored because it is not a number' : 'were ignored because they are not numbers'}, so these results are not filtered by ${ignored.length === 1 ? 'it' : 'them'}.`}
              </Alert>
            </div>
          )}

          <div className="mt-6 flex items-center justify-between">
            <p className="text-sm text-slate-500">
              {unavailable
                ? 'Listings are temporarily unavailable.'
                : rejected
                  ? 'No results to show.'
                  : `${data.total} propert${data.total === 1 ? 'y' : 'ies'} found`}
            </p>
          </div>

          {comparesPrices && !unavailable && !rejected && (
            <p className="mt-2 text-sm text-slate-600">
              {`Showing ${shown} listings only${sort === 'price_asc' ? ', lowest price first' : sort === 'price_desc' ? ', highest price first' : ''}. Prices are compared in one currency at a time and are not converted. `}
              <Link href={otherCurrencyHref()} className="font-medium text-belize-blue underline underline-offset-4">
                {`Show ${other.label} listings`}
              </Link>
            </p>
          )}

          <div className="mt-4">
            {unavailable ? (
              <Alert tone="warning">Real Estate is temporarily unavailable. Please try again in a moment.</Alert>
            ) : rejected ? (
              <Alert tone="warning">{`That search could not be run. ${rejected} Change the filters and try again.`}</Alert>
            ) : (
              <PropertyGrid
                properties={data.items}
                emptyTitle="No properties match your search"
                emptyDescription="Try widening your filters or clearing them to see all listings."
              />
            )}
          </div>

          {totalPages > 1 && (
            <div className="mt-8 flex items-center justify-center gap-2 text-sm">
              {data.page > 1 && (
                <Link
                  href={pageHref(data.page - 1)}
                  className="rounded-bmpl-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-600 transition hover:border-belize-light/60 hover:text-belize-navy"
                >
                  ← Prev
                </Link>
              )}
              <span className="px-3 py-1.5 text-slate-500">
                Page {data.page} of {totalPages}
              </span>
              {data.page < totalPages && (
                <Link
                  href={pageHref(data.page + 1)}
                  className="rounded-bmpl-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-600 transition hover:border-belize-light/60 hover:text-belize-navy"
                >
                  Next →
                </Link>
              )}
            </div>
          )}
        </div>
      </main>
      <CompareBar />
      <Footer />
    </>
  );
}
