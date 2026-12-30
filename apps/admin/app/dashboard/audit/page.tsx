import { serverGet } from '../../../lib/server-api';
import { ButtonLink, EmptyState, PageHeader } from '../../../components/ui';
import { AccessNotice } from '../../../components/AccessNotice';
import { adminCrumbs } from '../../../lib/admin-nav';

export const dynamic = 'force-dynamic';

interface AuditRow {
  id: string;
  action: string;
  reason: string | null;
  targetRole: string | null;
  ipAddress: string | null;
  createdAt: string;
  actor: { firstName: string; lastName: string; email: string } | null;
  targetUser: { firstName: string; lastName: string; email: string } | null;
}
interface AuditResult {
  total: number;
  page: number;
  pageSize: number;
  items: AuditRow[];
}

export default async function AuditPage({
  searchParams,
}: {
  searchParams: { targetUserId?: string; page?: string };
}) {
  const requested = Number(searchParams.page);
  const page = Number.isInteger(requested) && requested > 0 ? requested : 1;
  const query = (p: number) => {
    const q = new URLSearchParams({ page: String(p) });
    if (searchParams.targetUserId) q.set('targetUserId', searchParams.targetUserId);
    return q.toString();
  };
  const res = await serverGet<AuditResult>(`/admin/audit?${query(page)}`);
  // Refused is not the same as empty (BMPL-144) — and for the AUDIT log in
  // particular, "no entries yet" to a refused reader would be exactly wrong.
  if (!res.ok) {
    return (
      <div>
        <PageHeader breadcrumbs={adminCrumbs('Audit Log')} eyebrow="Governance" title="Audit Log" />
        <AccessNotice message={res.message} />
      </div>
    );
  }
  const { items, total, pageSize } = res.data;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div>
      <PageHeader breadcrumbs={adminCrumbs('Audit Log')} eyebrow="Governance" title="Audit Log" />
      {total === 0 ? (
        <EmptyState title="No audit entries yet" description="Administrative actions across the platform will be recorded here." />
      ) : items.length === 0 ? (
        <EmptyState
          title="No entries on this page"
          description="The log ends before this page."
          action={<ButtonLink href={`/dashboard/audit?${query(lastPage)}`} variant="outline" size="sm">Go to the oldest entries</ButtonLink>}
        />
      ) : (
        // data-theme="light" resets the adaptive-token scope for this card.
        // It's a literal bg-white surface inside AdminShell's data-theme="glass"
        // root with nothing resetting the scope locally, so the IP-address
        // caption below (--bmpl-text-muted-strong) was resolving the glass
        // value against an opaque white table -- 1.05:1.
        <div data-theme="light" className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">When</th>
                <th className="px-4 py-3">Action</th>
                <th className="px-4 py-3">Actor</th>
                <th className="px-4 py-3">Target</th>
                <th className="px-4 py-3">Detail</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.id} className="border-t border-slate-100 align-top">
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-500">
                    {new Date(row.createdAt).toLocaleString()}
                  </td>
                  <td className="px-4 py-3 font-medium text-belize-navy">
                    {row.action.replace(/_/g, ' ')}
                    {row.targetRole && <span className="ml-1 text-xs text-slate-500">({row.targetRole})</span>}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    {row.actor ? `${row.actor.firstName} ${row.actor.lastName}` : 'System'}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    {row.targetUser ? row.targetUser.email : '—'}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-500">
                    {row.reason ?? ''}
                    {row.ipAddress && <span className="ml-1 text-[color:var(--bmpl-text-muted-strong)]">· {row.ipAddress}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-[color:var(--bmpl-text-muted-strong)]">
          <span>
            Showing {(page - 1) * pageSize + 1}–{(page - 1) * pageSize + items.length} of {total}
          </span>
          <div className="flex gap-2">
            {page > 1 && (
              <ButtonLink href={`/dashboard/audit?${query(page - 1)}`} variant="outline" size="sm">
                Newer
              </ButtonLink>
            )}
            {page < lastPage && (
              <ButtonLink href={`/dashboard/audit?${query(page + 1)}`} variant="outline" size="sm">
                Older
              </ButtonLink>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
