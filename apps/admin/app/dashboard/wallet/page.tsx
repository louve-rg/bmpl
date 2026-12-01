'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { loadErrorMessage } from '../../../lib/load-error';
import { StatusBadge } from '../../../components/StatusBadge';
import { Alert, Card, EmptyState, PageHeader, Spinner } from '../../../components/ui';
import { adminCrumbs } from '../../../lib/admin-nav';
import { WalletOperations } from '../../../components/WalletOperations';
import { FinancialActivationStatus } from '../../../components/FinancialActivationStatus';
import { money } from '../../../lib/money';

interface Account { id: string; type: string; currency: string; status: string; cachedBalanceMinor: number }
interface Entry { direction: string; amountMinor: number; accountType: string; isCustomer: boolean }
interface Txn { id: string; type: string; status: string; currency: string; reference: string | null; createdAt: string; entries: Entry[]; balanced: boolean }


/** Read-only wallet visibility (M12): escrow/system balances + double-entry
 *  transactions. No manual adjustments. */
export default function AdminWalletPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [txns, setTxns] = useState<Txn[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    return Promise.all([api.get<Account[]>('/admin/wallet/accounts'), api.get<Txn[]>('/admin/wallet/transactions')])
      .then(([a, t]) => { setAccounts(a); setTxns(t); })
      .catch((e) => setErr(loadErrorMessage(e, 'wallet data')))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <PageHeader
        breadcrumbs={adminCrumbs('Wallet')}
        eyebrow="Finance"
        title="Wallet & Escrow"
        description="Double-entry ledger. The only writes available here are a labelled test credit and releasing holds that were never authorized — no balance can be set."
      />

      {/* The one screen that shows whether real money can move at all --
          first, above the operational cards, since it is a safety fact,
          not an operation. */}
      <FinancialActivationStatus />

      {/* Refresh the tables, do NOT reload the page: a reload threw away the
          confirmation the operator had just been given, so a posted credit
          looked like it had done nothing. */}
      <WalletOperations onChanged={() => void load()} />

      {err && <Alert tone="warning" className="mb-4">{err}</Alert>}
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : (
        <>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">System / escrow balances</h2>
          <div className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {accounts.map((a) => (
              <Card key={a.id} className="p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">{a.type.replace(/_/g, ' ')}</p>
                <p className="mt-1.5 text-xl font-bold text-[color:var(--bmpl-text)]">{money(a.cachedBalanceMinor, a.currency)} <span className="text-xs font-normal text-[color:var(--bmpl-text-faint)]">{a.currency}</span></p>
                <div className="mt-2">
                  <StatusBadge status={a.status} />
                </div>
              </Card>
            ))}
            {accounts.length === 0 && (
              <div className="sm:col-span-2 lg:col-span-3">
                <EmptyState title="No system accounts yet" description="Escrow and platform accounts will appear here once created." />
              </div>
            )}
          </div>

          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Transactions</h2>
          {txns.length === 0 ? (
            <EmptyState title="No transactions yet" description="Ledger transactions will appear here as they are posted." />
          ) : (
            // data-theme="light" resets the adaptive-token scope for this subtree:
            // the wrapper paints an opaque bg-white, so the muted reference/
            // timestamp cells inside it (which read --bmpl-text-muted-strong)
            // must resolve the on-light value, not the glass-ambient near-white
            // one the surrounding dashboard shell would otherwise hand them.
            <div data-theme="light" className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-3">Type</th>
                    <th className="px-4 py-3">Entries (debit / credit)</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Balanced</th>
                    <th className="px-4 py-3">When</th>
                  </tr>
                </thead>
                <tbody>
                  {txns.map((t) => (
                    <tr key={t.id} className="border-t border-slate-100 hover:bg-slate-50">
                      <td className="px-4 py-3"><p className="font-medium text-belize-navy">{t.type.replace(/_/g, ' ')}</p><p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{t.reference}</p></td>
                      <td className="px-4 py-3 text-slate-600">
                        {t.entries.map((e, i) => (
                          <span key={i} className="mr-2 inline-block">{e.direction === 'DEBIT' ? '−' : '+'}{money(e.amountMinor, t.currency)} {e.isCustomer ? 'customer' : e.accountType.replace(/_/g, ' ')}</span>
                        ))}
                      </td>
                      <td className="px-4 py-3"><StatusBadge status={t.status} /></td>
                      <td className="px-4 py-3"><StatusBadge status={t.balanced ? 'BALANCED' : 'UNBALANCED'} /></td>
                      <td className="px-4 py-3 text-xs text-[color:var(--bmpl-text-muted-strong)]">{new Date(t.createdAt).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
