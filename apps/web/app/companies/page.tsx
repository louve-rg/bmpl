import Link from 'next/link';
import { DISTRICTS, DISTRICT_LABELS } from '@bmpl/shared';
import { Header } from '../../components/landing/Header';
import { Footer } from '../../components/landing/Footer';
import { serverGetSafe } from '../../lib/server-api';
import { Alert, Breadcrumbs, Button, Card, EmptyState, Input, Label, Select } from '../../components/ui';
import { districtLabel, type CompanyDirectoryPage } from '../../lib/jobs';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Employers · Belize Connect · Belize Marketplace & Logistics' };

type Search = { q?: string; district?: string; page?: string };

function href(s: Search, page: number) {
  const p = new URLSearchParams();
  if (s.q) p.set('q', s.q);
  if (s.district) p.set('district', s.district);
  p.set('page', String(page));
  return `/companies?${p.toString()}`;
}

export default async function CompaniesPage({ searchParams }: { searchParams: Search }) {
  const q = searchParams.q?.trim() || undefined;
  const district = searchParams.district || undefined;
  const page = Number(searchParams.page) > 0 ? Math.floor(Number(searchParams.page)) : 1;
  const qs = new URLSearchParams();
  if (q) qs.set('q', q);
  if (district) qs.set('district', district);
  qs.set('page', String(page));

  const res = await serverGetSafe<CompanyDirectoryPage>(`/jobs/companies?${qs.toString()}`);
  const data = res.ok ? res.data : null;
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const filtered = Boolean(q || district);

  return (
    <>
      <Header />
      <main className="bg-slate-50 pb-16">
        <div className="container-bmpl py-8">
          <Breadcrumbs
            items={[{ label: 'Belize Connect', href: '/jobs' }, { label: 'Employers' }]}
            className="mb-3"
          />
          <h1 className="text-2xl font-bold tracking-tight text-belize-navy sm:text-3xl">Employers hiring in Belize</h1>
          <p className="mt-1 max-w-2xl text-slate-600">
            Approved employers on Belize Connect. Open the company page to see its current openings.
          </p>

          <form method="get" action="/companies" className="bmpl-card mt-5 grid gap-3 p-4 sm:grid-cols-[1fr_220px_auto] sm:items-end">
            <div>
              <Label htmlFor="co-q">Company name</Label>
              <Input id="co-q" name="q" defaultValue={q ?? ''} placeholder="Search employers" />
            </div>
            <div>
              <Label htmlFor="co-district">District</Label>
              <Select id="co-district" name="district" defaultValue={district ?? ''}>
                <option value="">All districts</option>
                {DISTRICTS.map((d) => (
                  <option key={d} value={d}>
                    {DISTRICT_LABELS[d]}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex gap-2">
              <Button type="submit">Search</Button>
              {filtered && (
                <Link href="/companies" className="inline-flex items-center px-3 text-sm font-medium text-belize-blue hover:underline">
                  Clear filters
                </Link>
              )}
            </div>
          </form>

          <div className="mt-6">
            {!data ? (
              <Alert tone="warning">The employer directory is temporarily unavailable. Please try again in a moment.</Alert>
            ) : data.items.length === 0 ? (
              <EmptyState
                title={filtered ? 'No employers match your search' : 'No employers are listed yet'}
                description={filtered ? 'Try a different name or clear the district.' : 'Check back soon.'}
              />
            ) : (
              <>
                <p className="mb-3 text-sm text-slate-600">
                  {data.total} employer{data.total === 1 ? '' : 's'}
                </p>
                <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {data.items.map((c) => (
                    <li key={c.slug}>
                      <Link href={`/companies/${c.slug}`} className="block h-full">
                        <Card className="flex h-full items-start gap-3 p-4 transition hover:border-belize-light/60">
                          {c.logoUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={c.logoUrl} alt="" className="h-12 w-12 shrink-0 rounded-bmpl-md object-cover" />
                          ) : (
                            <span
                              aria-hidden
                              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-bmpl-md bg-belize-blue text-sm font-bold text-white"
                            >
                              {c.name.slice(0, 2).toUpperCase()}
                            </span>
                          )}
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-belize-navy">{c.name}</p>
                            <p className="text-xs text-slate-600">
                              {[c.city, c.district ? districtLabel(c.district) : null].filter(Boolean).join(', ') || 'Belize'}
                              {c.industry ? ` · ${c.industry}` : ''}
                            </p>
                            <p className="mt-2 text-sm font-medium text-belize-blue">
                              {c.openJobCount === 0
                                ? 'No open jobs right now'
                                : `${c.openJobCount} open job${c.openJobCount === 1 ? '' : 's'}`}
                            </p>
                          </div>
                        </Card>
                      </Link>
                    </li>
                  ))}
                </ul>
                {totalPages > 1 && (
                  <nav aria-label="Pagination" className="mt-8 flex items-center justify-center gap-2 text-sm">
                    {data.page > 1 && (
                      <Link href={href({ q, district }, data.page - 1)} className="rounded-bmpl-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-600 hover:text-belize-navy">
                        ← Prev
                      </Link>
                    )}
                    <span className="px-3 py-1.5 text-slate-600">
                      Page {data.page} of {totalPages}
                    </span>
                    {data.page < totalPages && (
                      <Link href={href({ q, district }, data.page + 1)} className="rounded-bmpl-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-600 hover:text-belize-navy">
                        Next →
                      </Link>
                    )}
                  </nav>
                )}
              </>
            )}
          </div>
        </div>
      </main>
      <Footer />
    </>
  );
}
