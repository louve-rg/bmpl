'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '../../../lib/api';
import { loadErrorMessage } from '../../../lib/load-error';
import { StatusBadge } from '../../../components/StatusBadge';
import { Alert, Badge, PageHeader, LoadingRow } from '../../../components/ui';
import { adminCrumbs } from '../../../lib/admin-nav';

interface VendorRow {
  id: string;
  businessName: string;
  slug: string;
  approvalStatus: string;
  /** Vendor.isTest — returned by the admin list so a mislabelled store can be spotted by scanning. */
  isTest: boolean;
  storeStatus: string;
  submittedAt: string | null;
  owner: { email: string; firstName: string; lastName: string };
  locationCount: number;
}

const STATUSES = ['', 'PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED', 'DRAFT'];

/**
 * Names the ACTIVE filter in the empty-state sentence (god, conv-mission-
 * 2026-10-13) -- "No vendors in this state" told the truth about a
 * narrower question (this filter) than the one an operator reads it as
 * ("no vendors at all"), the same shape as the dispatch-silence defect.
 * The default filter itself stays PENDING on purpose (a moderation queue
 * opens on the work that needs doing); only the wording changes.
 */
const EMPTY_STATE_LABEL: Record<string, string> = {
  '': 'No vendors at all.',
  PENDING: 'No vendors pending approval.',
  APPROVED: 'No approved vendors.',
  REJECTED: 'No rejected vendors.',
  SUSPENDED: 'No suspended vendors.',
  DRAFT: 'No draft vendors.',
};

export default function VendorsPage() {
  const [status, setStatus] = useState('PENDING');
  const [rows, setRows] = useState<VendorRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function load(s: string) {
    setLoading(true);
    setErr(null);
    try {
      setRows(await api.get<VendorRow[]>(`/admin/vendors${s ? `?status=${s}` : ''}`));
    } catch (e) {
      setErr(loadErrorMessage(e, 'vendors'));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load(status);
  }, [status]);

  return (
    <div>
      <PageHeader breadcrumbs={adminCrumbs('Vendors')} eyebrow="Marketplace" title="Vendors" />

      {err && <Alert tone="warning" className="mb-4">{err}</Alert>}
      <div className="mb-5 flex flex-wrap gap-2">
        {STATUSES.map((s) => (
          <button
            key={s || 'ALL'}
            onClick={() => setStatus(s)}
            className={`rounded-bmpl-md px-3 py-1.5 text-xs font-semibold transition ${
              status === s
                ? 'bg-belize-blue text-white'
                : 'border border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            {s || 'All'}
          </button>
        ))}
      </div>

      {loading ? (
        <LoadingRow />
      ) : (
        // data-theme="light" resets the adaptive-token scope for this card.
        // It's a literal bg-white surface inside AdminShell's data-theme="glass"
        // root with nothing resetting the scope locally, so the empty-row
        // caption below (--bmpl-text-muted-strong) was resolving the glass
        // value against an opaque white table -- 1.05:1.
        <div data-theme="light" className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Business</th>
                <th className="px-4 py-3">Owner</th>
                <th className="px-4 py-3">Approval</th>
                <th className="px-4 py-3">Store</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((v) => (
                <tr key={v.id} className="border-t border-slate-100 hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <p className="font-medium text-belize-navy">
                      {v.businessName}
                      {v.isTest && <Badge tone="neutral" className="ml-1.5">Simulation</Badge>}
                    </p>
                    <p className="text-xs text-slate-500">
                      /{v.slug} · {v.locationCount} location{v.locationCount === 1 ? '' : 's'}
                    </p>
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    {v.owner.firstName} {v.owner.lastName}
                    <br />
                    {v.owner.email}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={v.approvalStatus} />
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">{v.storeStatus}</td>
                  <td className="px-4 py-3 text-right">
                    <Link href={`/dashboard/vendors/${v.id}`} className="font-semibold text-belize-blue hover:underline">
                      Review →
                    </Link>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-sm text-[color:var(--bmpl-text-muted-strong)]">
                    {EMPTY_STATE_LABEL[status]}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
