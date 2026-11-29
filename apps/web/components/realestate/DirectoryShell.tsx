import Link from 'next/link';
import type { ReactNode } from 'react';
import { Header } from '../landing/Header';
import { Footer } from '../landing/Footer';
import { Breadcrumbs, Button, Card, Input, Select } from '../ui';

/** Shared frame for the agent and agency directories: a plain GET form (works without JavaScript) plus paging. */
export function DirectoryShell({
  title,
  intro,
  crumb,
  action,
  values,
  districts,
  specialties,
  total,
  page,
  pageSize,
  unavailable,
  hrefFor,
  children,
}: {
  title: string;
  intro: string;
  crumb: string;
  action: string;
  values: { q?: string; district?: string; specialty?: string };
  districts: { value: string; label: string }[];
  specialties?: { value: string; label: string }[];
  total: number;
  page: number;
  pageSize: number;
  unavailable: boolean;
  hrefFor: (page: number) => string;
  children: ReactNode;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <>
      <Header />
      <main className="bg-slate-50 pb-16">
        <div className="container-bmpl pt-6">
          <Breadcrumbs items={[{ label: 'Real Estate', href: '/properties' }, { label: crumb }]} className="mb-3" />
          <h1 className="text-2xl font-bold tracking-tight text-[color:var(--bmpl-text)] sm:text-3xl">{title}</h1>
          <p className="mt-2 max-w-2xl text-[color:var(--bmpl-text-muted-strong)]">{intro}</p>

          <form action={action} method="get" className="mt-5 grid gap-3 rounded-bmpl-lg border border-slate-200 bg-white p-4 sm:grid-cols-4">
            <label className="text-sm text-slate-700 sm:col-span-2">
              <span className="mb-1 block font-medium">Name</span>
              <Input name="q" defaultValue={values.q ?? ''} placeholder="Search by name" />
            </label>
            <label className="text-sm text-slate-700">
              <span className="mb-1 block font-medium">District</span>
              <Select name="district" defaultValue={values.district ?? ''}>
                <option value="">Any district</option>
                {districts.map((d) => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </Select>
            </label>
            {specialties ? (
              <label className="text-sm text-slate-700">
                <span className="mb-1 block font-medium">Specialty</span>
                <Select name="specialty" defaultValue={values.specialty ?? ''}>
                  <option value="">Any specialty</option>
                  {specialties.map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </Select>
              </label>
            ) : (
              <div />
            )}
            <div className="sm:col-span-4">
              <Button type="submit">Search</Button>
            </div>
          </form>

          <p className="mt-5 text-sm text-[color:var(--bmpl-text-muted-strong)]" role="status">
            {unavailable ? 'This directory is temporarily unavailable.' : `${total} found`}
          </p>
          <div className="mt-3">
            {!unavailable && total === 0 ? (
              <Card className="p-8 text-center text-[color:var(--bmpl-text-muted-strong)]">Nothing matches those filters.</Card>
            ) : (
              children
            )}
          </div>
          {pages > 1 && (
            <nav className="mt-6 flex items-center justify-between text-sm" aria-label="Pages">
              {page > 1 ? (
                <Link href={hrefFor(page - 1)} className="font-medium text-belize-blue hover:underline">
                  ← Previous
                </Link>
              ) : (
                <span />
              )}
              <span className="text-slate-600">
                Page {page} of {pages}
              </span>
              {page < pages ? (
                <Link href={hrefFor(page + 1)} className="font-medium text-belize-blue hover:underline">
                  Next →
                </Link>
              ) : (
                <span />
              )}
            </nav>
          )}
        </div>
      </main>
      <Footer />
    </>
  );
}
