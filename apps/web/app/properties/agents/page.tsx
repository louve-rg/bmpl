import Link from 'next/link';
import { DISTRICTS, DISTRICT_LABELS, AGENT_SPECIALTIES, AGENT_SPECIALTY_LABELS } from '@bmpl/shared';
import { serverGetSafe } from '../../../lib/server-api';
import { Card } from '../../../components/ui';
import { Avatar } from '../../../components/Avatar';
import { DirectoryShell } from '../../../components/realestate/DirectoryShell';
import { type AgentDirectoryItem, type DirectoryPage, districtLabel, specialtyLabel } from '../../../lib/realestate';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Find a real-estate agent · Belize Marketplace & Logistics' };

const KEYS = ['q', 'district', 'specialty'] as const;

export default async function AgentDirectoryPage({ searchParams }: { searchParams: Record<string, string | undefined> }) {
  const p = new URLSearchParams();
  // Only values the API accepts are forwarded; a hand-edited URL falls back to no filter rather than an error page.
  const clean = (k: string): string | undefined => {
    const v = searchParams[k]?.trim();
    if (!v) return undefined;
    if (k === 'district') return (DISTRICTS as readonly string[]).includes(v) ? v : undefined;
    if (k === 'specialty') return (AGENT_SPECIALTIES as readonly string[]).includes(v) ? v : undefined;
    return v;
  };
  for (const k of KEYS) { const v = clean(k); if (v) p.set(k, v); }
  const page = Math.max(1, Number(searchParams.page) || 1);
  p.set('page', String(page));
  const res = await serverGetSafe<DirectoryPage<AgentDirectoryItem>>(`/properties/agents?${p.toString()}`);
  const data = res.ok ? res.data : { total: 0, page, pageSize: 20, items: [] };

  const hrefFor = (n: number) => {
    const q = new URLSearchParams();
    for (const k of KEYS) { const v = clean(k); if (v) q.set(k, v); }
    q.set('page', String(n));
    return `/properties/agents?${q.toString()}`;
  };

  return (
    <DirectoryShell
      title="Find a real-estate agent"
      intro="Approved agents across Belize. Open a profile for contact details and their current listings."
      crumb="Agents"
      action="/properties/agents"
      values={{ q: searchParams.q, district: searchParams.district, specialty: searchParams.specialty }}
      districts={DISTRICTS.map((d) => ({ value: d, label: DISTRICT_LABELS[d] }))}
      specialties={AGENT_SPECIALTIES.map((s) => ({ value: s, label: AGENT_SPECIALTY_LABELS[s] }))}
      total={data.total}
      page={data.page}
      pageSize={data.pageSize}
      unavailable={!res.ok}
      hrefFor={hrefFor}
    >
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="agent-directory">
        {data.items.map((a) => (
          <li key={a.slug}>
            <Card className="h-full space-y-3 p-5">
              <div className="flex items-center gap-3">
                <Avatar name={a.displayName} src={a.photoUrl} initials={a.initials} size="lg" />
                <div className="min-w-0">
                  <Link href={`/properties/agents/${a.slug}`} className="block truncate font-semibold text-belize-blue hover:underline">
                    {a.displayName}
                  </Link>
                  {a.agency && (
                    <Link href={`/properties/agencies/${a.agency.slug}`} className="block truncate text-sm text-slate-600 hover:underline">
                      {a.agency.name}
                    </Link>
                  )}
                </div>
              </div>
              <p className="text-sm text-slate-700">
                {a.activeListings} active listing{a.activeListings === 1 ? '' : 's'}
                {a.yearsExperience != null ? ` · ${a.yearsExperience} year${a.yearsExperience === 1 ? '' : 's'} experience` : ''}
              </p>
              {a.serviceDistricts.length > 0 && (
                <p className="text-sm text-slate-600">Serves {a.serviceDistricts.map((d) => districtLabel(d)).join(', ')}</p>
              )}
              {a.specialties.length > 0 && <p className="text-sm text-slate-600">{a.specialties.map((s) => specialtyLabel(s)).join(' · ')}</p>}
            </Card>
          </li>
        ))}
      </ul>
    </DirectoryShell>
  );
}
