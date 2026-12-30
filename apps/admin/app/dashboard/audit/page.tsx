import { AUDIT_ACTIONS } from '@bmpl/shared';
import { serverGet } from '../../../lib/server-api';
import { Button, ButtonLink, Card, EmptyState, Field, Input, PageHeader, Select } from '../../../components/ui';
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
  searchParams: { targetUserId?: string; page?: string; shipment?: string; action?: string };
}) {
  const requested = Number(searchParams.page);
  const page = Number.isInteger(requested) && requested > 0 ? requested : 1;
  const shipment = searchParams.shipment?.trim().slice(0, 64) ?? '';
  // The API refuses an unknown action outright, which would take the page down.
  const action = AUDIT_ACTIONS.find((a) => a === searchParams.action) ?? '';
  const filtered = !!(shipment || action);
  const query = (p: number) => {
    const q = new URLSearchParams({ page: String(p) });
    if (searchParams.targetUserId) q.set('targetUserId', searchParams.targetUserId);
    if (shipment) q.set('shipment', shipment);
    if (action) q.set('action', action);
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
      <Card className="mb-4 p-3">
        {/* A plain GET form: the filter lives in the address, so it can be shared. */}
        <form action="/dashboard/audit" className="flex flex-wrap items-end gap-3">
          {searchParams.targetUserId && <input type="hidden" name="targetUserId" value={searchParams.targetUserId} />}
          <Field label="Shipment reference" htmlFor="audit-shipment">
            <Input id="audit-shipment" name="shipment" defaultValue={shipment} maxLength={64} />
          </Field>
          <Field label="Action" htmlFor="audit-action">
            <Select id="audit-action" name="action" defaultValue={action}>
              <option value="">All</option>
              {AUDIT_ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {a.replace(/_/g, ' ').toLowerCase()}
                </option>
              ))}
            </Select>
          </Field>
          <Button type="submit" variant="outline">
            Filter
          </Button>
          {filtered && (
            <ButtonLink href="/dashboard/audit" variant="outline">
              Clear filters
            </ButtonLink>
          )}
        </form>
      </Card>
      {total === 0 && filtered ? (
        <EmptyState title="No matching entries" description="Nothing in the log matches those filters." />
      ) : total === 0 ? (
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
