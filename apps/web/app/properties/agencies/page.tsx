import Link from 'next/link';
import { DISTRICTS, DISTRICT_LABELS } from '@bmpl/shared';
import { serverGetSafe } from '../../../lib/server-api';
import { Card } from '../../../components/ui';
import { Avatar } from '../../../components/Avatar';
import { DirectoryShell } from '../../../components/realestate/DirectoryShell';
import { type AgencyDirectoryItem, type DirectoryPage, districtLabel } from '../../../lib/realestate';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Find a real-estate agency · Belize Marketplace & Logistics' };

const KEYS = ['q', 'district'] as const;

export default async function AgencyDirectoryPage({ searchParams }: { searchParams: Record<string, string | undefined> }) {
  const p = new URLSearchParams();
  // Only values the API accepts are forwarded; a hand-edited URL falls back to no filter rather than an error page.
  const clean = (k: string): string | undefined => {
    const v = searchParams[k]?.trim();
    if (!v) return undefined;
    if (k === 'district') return (DISTRICTS as readonly string[]).includes(v) ? v : undefined;
    return v;
  };
  for (const k of KEYS) { const v = clean(k); if (v) p.set(k, v); }
  const page = Math.max(1, Number(searchParams.page) || 1);
  p.set('page', String(page));
  const res = await serverGetSafe<DirectoryPage<AgencyDirectoryItem>>(`/properties/agencies?${p.toString()}`);
  const data = res.ok ? res.data : { total: 0, page, pageSize: 20, items: [] };

  const hrefFor = (n: number) => {
    const q = new URLSearchParams();
    for (const k of KEYS) { const v = clean(k); if (v) q.set(k, v); }
    q.set('page', String(n));
    return `/properties/agencies?${q.toString()}`;
  };

  return (
    <DirectoryShell
      title="Find a real-estate agency"
      intro="Approved agencies across Belize. Open an agency for its team and current listings."
      crumb="Agencies"
      action="/properties/agencies"
      values={{ q: searchParams.q, district: searchParams.district }}
      districts={DISTRICTS.map((d) => ({ value: d, label: DISTRICT_LABELS[d] }))}
      total={data.total}
      page={data.page}
      pageSize={data.pageSize}
      unavailable={!res.ok}
      hrefFor={hrefFor}
    >
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="agency-directory">
        {data.items.map((a) => (
          <li key={a.slug}>
            <Card className="h-full space-y-3 p-5">
              <div className="flex items-center gap-3">
                <Avatar name={a.name} src={a.logoUrl} size="lg" />
                <Link href={`/properties/agencies/${a.slug}`} className="min-w-0 truncate font-semibold text-belize-blue hover:underline">
                  {a.name}
                </Link>
              </div>
              {a.description && <p className="line-clamp-3 text-sm text-slate-700">{a.description}</p>}
              <p className="text-sm text-slate-700">
                {a.activeListings} active listing{a.activeListings === 1 ? '' : 's'} · {a.agentCount} agent{a.agentCount === 1 ? '' : 's'}
              </p>
              {(a.city || a.district) && (
                <p className="text-sm text-slate-600">{[a.city, a.district ? districtLabel(a.district) : null].filter(Boolean).join(', ')}</p>
              )}
            </Card>
          </li>
        ))}
      </ul>
    </DirectoryShell>
  );
}
