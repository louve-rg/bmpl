'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, type ApiError } from '../../../lib/api';
import { StatusBadge } from '../../../components/StatusBadge';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  Spinner,
  type Tone,
} from '../../../components/ui';
import { adminCrumbs } from '../../../lib/admin-nav';
import { moneyOrDash } from '../../../lib/money';

/* --------------------------------------------------------------- types */

interface ReconciliationByCurrency {
  currency: string;
  escrowBalanceMinor: number;
  platformRevenueMinor: number;
  pendingVendorLiabilityMinor: number;
  pendingDriverLiabilityMinor: number;
  globalLedgerNetMinor: number;
  balanced: boolean;
}

// Every tile is grouped by currency rather than assumed BZD (see PR). With
// real data that is exactly one BZD entry. `balanced` at the top level is
// AND'd across every currency's own check — a count (failedSettlements) is
// not money, so it stays a single total.
interface Reconciliation {
  byCurrency: ReconciliationByCurrency[];
  balanced: boolean;
  failedSettlements: number;
}

interface Account {
  id: string;
  type: string;
  currency: string;
  status: string;
  cachedBalanceMinor: number;
}

interface FeeConfig {
  id: string;
  currency: string;
  commissionBps: number;
  driverEarningMethod: 'FLAT' | 'PERCENT_DELIVERY_FEE' | 'HYBRID';
  driverFlatMinor: number;
  driverDeliveryFeeBps: number;
  defaults: { commissionBps: number; driverDeliveryFeeBps: number };
}

interface Settlement {
  id: string;
  vendorOrderId: string;
  orderNumber: string | null;
  currency: string;
  merchandiseSubtotalMinor: number;
  deliveryFeeMinor: number;
  commissionMinor: number;
  driverAllocationMinor: number;
  platformFeeMinor: number;
  grossMinor: number;
  netMinor: number;
  status: 'PENDING' | 'POSTED' | 'FAILED';
  failureReason: string | null;
  calculatedAt: string;
  postedAt: string | null;
}

interface AdminSettlement extends Settlement {
  vendor: string | null;
}

interface DriverEarning {
  id: string;
  vendorOrderId: string;
  currency: string;
  method: string;
  grossMinor: number;
  adjustmentsMinor: number;
  netMinor: number;
  status: string;
}

/** One row of GET /admin/settlements/driver-earnings — every figure is the API's own. */
interface AdminDriverEarning extends DriverEarning {
  driver: string | null;
  orderDeliveryId: string | null;
  shipmentReference: string | null;
  calculatedAt: string;
  postedAt: string | null;
}

interface Snapshot {
  config?: { commissionBps?: number; driverEarningMethod?: string; driverFlatMinor?: number; driverDeliveryFeeBps?: number };
  inputs?: { merchandiseSubtotalMinor?: number; deliveryFeeMinor?: number; hasDelivery?: boolean };
  breakdown?: Record<string, number>;
}

type AdminSettlementDetail = AdminSettlement & { snapshot?: Snapshot | null; driverEarnings: DriverEarning[] };

interface Exception {
  id: string;
  vendorOrderId: string;
  orderNumber: string | null;
  failureReason: string | null;
  updatedAt: string;
}

/* --------------------------------------------------------------- helpers */

// Takes the currency each payload carries — every figure on this page,
// including the reconciliation tiles, now has one (see PR).
function money(n: number | null | undefined, currency: string): string {
  return moneyOrDash(n, currency);
}
function errMessage(e: unknown): string {
  return (e as ApiError)?.message ?? 'Something went wrong.';
}
function isForbidden(e: unknown): boolean {
  return (e as ApiError)?.status === 403;
}
function fmtDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}
function methodLabel(m: string): string {
  switch (m) {
    case 'FLAT':
      return 'Flat rate';
    case 'PERCENT_DELIVERY_FEE':
      return '% of delivery fee';
    case 'HYBRID':
      return 'Flat + % of delivery fee';
    default:
      return m.replace(/_/g, ' ');
  }
}
function accountLabel(type: string): string {
  return type.replace(/^SYSTEM_/, '').replace(/_/g, ' ');
}

/* ----------------------------------------------------------------- page */

export default function AdminSettlementsPage() {
  const [canManage, setCanManage] = useState(false);

  // Fee-config editing and settlement retry are drawn only for
  // settlements.manage — /me returns the same grant rows the
  // PermissionsGuard evaluates, so what this screen shows and what the API
  // enforces cannot disagree. On any doubt (request fails, field absent) it
  // stays hidden: fail closed. This is the highest-consequence configuration
  // in the product (commission and driver-payout rates), so a reader sees
  // the numbers as a report and never an edit form for them — replacing a
  // flag that used to start permissive and only pull back after the first
  // PATCH 403'd (BMPL-269).
  useEffect(() => {
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => setCanManage((me.adminPermissions ?? []).includes('settlements.manage')))
      .catch(() => setCanManage(false));
  }, []);

  return (
    <div className="space-y-8">
      <PageHeader
        breadcrumbs={adminCrumbs('Settlements')}
        eyebrow="Finance"
        title="Settlements & Escrow"
        description="Reconciliation, internal balances, settlement history and platform fee configuration. Money is read-only — no manual balance or ledger edits."
      />

      <ReconciliationSection />
      <AccountsSection />
      <FeeConfigSection canManage={canManage} />
      <SettlementsSection />
      <DriverEarningsSection />
      <ExceptionsSection canManage={canManage} />
    </div>
  );
}

/* ------------------------------------------------------ reconciliation */

function ReconciliationSection() {
  const [data, setData] = useState<Reconciliation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await api.get<Reconciliation>('/admin/settlements/reconciliation');
        if (active) setData(d);
      } catch (e) {
        if (active) setError(isForbidden(e) ? 'You do not have permission to view reconciliation.' : errMessage(e));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
        <Spinner className="h-4 w-4" /> Loading reconciliation…
      </div>
    );
  }
  if (error) return <Alert tone="error">{error}</Alert>;
  if (!data) return null;

  return (
    <section>
      <div className={`rounded-bmpl-xl border p-5 ${data.balanced ? 'border-emerald-200 bg-emerald-50' : 'border-red-300 bg-red-50'}`}>
        {/* One block per currency the API returns — with real data that is
            exactly one BZD entry, so this renders the same single global-
            ledger-net figure and 4-tile grid as before. */}
        {data.byCurrency.map((c) => (
          <div key={c.currency} className="mb-4 last:mb-0">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Global ledger net</p>
                <p className={`text-3xl font-bold ${c.balanced ? 'text-emerald-700' : 'text-red-700'}`}>{money(c.globalLedgerNetMinor, c.currency)}</p>
              </div>
              {c.balanced ? (
                <span className="inline-flex items-center gap-2 rounded-full bg-emerald-600 px-4 py-2 text-sm font-bold text-white">
                  <span className="h-2 w-2 rounded-full bg-white" aria-hidden /> Balanced ✓
                </span>
              ) : (
                <span className="inline-flex items-center gap-2 rounded-full bg-red-600 px-4 py-2 text-sm font-bold text-white">
                  <span className="h-2 w-2 rounded-full bg-white" aria-hidden /> IMBALANCE
                </span>
              )}
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <ReconTile label="Escrow balance" value={money(c.escrowBalanceMinor, c.currency)} />
              <ReconTile label="Platform revenue" value={money(c.platformRevenueMinor, c.currency)} />
              <ReconTile label="Pending vendor liability" value={money(c.pendingVendorLiabilityMinor, c.currency)} />
              <ReconTile label="Pending driver liability" value={money(c.pendingDriverLiabilityMinor, c.currency)} />
            </div>
          </div>
        ))}
        {data.failedSettlements > 0 && (
          <p className="mt-4 text-sm font-medium text-red-700">
            {data.failedSettlements} failed settlement{data.failedSettlements === 1 ? '' : 's'} need review — see Exceptions below.
          </p>
        )}
      </div>
    </section>
  );
}

function ReconTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-bmpl-lg border border-white/60 bg-white/70 p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-lg font-bold text-belize-navy">{value}</p>
    </div>
  );
}

/* --------------------------------------------------------- accounts */

function AccountsSection() {
  const [rows, setRows] = useState<Account[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await api.get<Account[]>('/admin/settlements/accounts');
        if (active) setRows(d);
      } catch (e) {
        if (active) setError(isForbidden(e) ? 'You do not have permission to view accounts.' : errMessage(e));
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  return (
    <section>
      <h2 className="mb-3 text-sm font-semibold text-[color:var(--bmpl-text)]">Internal system accounts</h2>
      {error ? (
        <Alert tone="error">{error}</Alert>
      ) : !rows ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title="No system accounts" description="Escrow and platform accounts appear here once activity occurs." />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {rows.map((a) => (
            <Card key={a.id} className="p-4">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">{accountLabel(a.type)}</p>
                <StatusBadge status={a.status} />
              </div>
              <p className="mt-1.5 text-2xl font-bold text-[color:var(--bmpl-text)]">{money(a.cachedBalanceMinor, a.currency)}</p>
              <p className="mt-1 text-xs text-[color:var(--bmpl-text-faint)]">{a.currency}</p>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}

/* --------------------------------------------------------- fee config */

function FeeConfigSection({ canManage }: { canManage: boolean }) {
  const [config, setConfig] = useState<FeeConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await api.get<FeeConfig>('/admin/settlements/fee-config');
      setConfig(d);
      setError(null);
    } catch (e) {
      setError(isForbidden(e) ? 'You do not have permission to view fee configuration.' : errMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Fee configuration</h2>
        {config && !editing && canManage && (
          <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
            Edit rates
          </Button>
        )}
      </div>

      {error ? (
        <Alert tone="error">{error}</Alert>
      ) : !config ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : editing ? (
        <FeeConfigForm
          config={config}
          onCancel={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false);
            await load();
          }}
        />
      ) : (
        <Card className="p-5">
          <p className="mb-4 text-xs text-[color:var(--bmpl-text-muted)]">
            These are configurable platform fee rates. Commission and driver-share are shown as percentages (basis points ÷ 100).
          </p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <ConfigTile label="Commission" value={`${(config.commissionBps / 100).toFixed(2)}%`} sub={`Default ${(config.defaults.commissionBps / 100).toFixed(2)}%`} />
            <ConfigTile label="Driver earning method" value={methodLabel(config.driverEarningMethod)} />
            <ConfigTile label="Driver flat amount" value={money(config.driverFlatMinor, config.currency)} />
            <ConfigTile label="Driver delivery share" value={`${(config.driverDeliveryFeeBps / 100).toFixed(2)}%`} sub={`Default ${(config.defaults.driverDeliveryFeeBps / 100).toFixed(2)}%`} />
          </div>
        </Card>
      )}
    </section>
  );
}

function ConfigTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    // data-theme="light" resets the adaptive-token scope for this subtree:
    // the tile paints an opaque bg-slate-50, so `sub`'s muted-strong token
    // must resolve the on-light value rather than the glass-ambient
    // near-white one the dashboard shell would otherwise hand it.
    <div data-theme="light" className="rounded-bmpl-lg border border-slate-200 bg-slate-50 p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-lg font-bold text-belize-navy">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-[color:var(--bmpl-text-muted-strong)]">{sub}</p>}
    </div>
  );
}

function FeeConfigForm({
  config,
  onCancel,
  onSaved,
}: {
  config: FeeConfig;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const [commissionPct, setCommissionPct] = useState((config.commissionBps / 100).toString());
  const [method, setMethod] = useState<FeeConfig['driverEarningMethod']>(config.driverEarningMethod);
  const [flatDollars, setFlatDollars] = useState((config.driverFlatMinor / 100).toFixed(2));
  const [driverSharePct, setDriverSharePct] = useState((config.driverDeliveryFeeBps / 100).toString());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    const commissionBps = Math.round(parseFloat(commissionPct) * 100);
    const driverDeliveryFeeBps = Math.round(parseFloat(driverSharePct) * 100);
    const driverFlatMinor = Math.round(parseFloat(flatDollars) * 100);
    if ([commissionBps, driverDeliveryFeeBps, driverFlatMinor].some((n) => Number.isNaN(n))) {
      setErr('Enter valid numbers for all rates.');
      return;
    }
    if (commissionBps < 0 || commissionBps > 5000) return setErr('Commission must be between 0% and 50%.');
    if (driverDeliveryFeeBps < 0 || driverDeliveryFeeBps > 10000) return setErr('Driver delivery share must be between 0% and 100%.');
    if (driverFlatMinor < 0 || driverFlatMinor > 1_000_000) return setErr('Driver flat amount is out of range.');

    setBusy(true);
    setErr(null);
    try {
      await api.patch('/admin/settlements/fee-config', {
        commissionBps,
        driverEarningMethod: method,
        driverFlatMinor,
        driverDeliveryFeeBps,
      });
      await onSaved();
    } catch (e) {
      // A 403 here would mean the proactive canManage check above
      // (BMPL-269) was wrong, not a state this form should try to recover
      // from — it should never have been reachable in the first place.
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Commission (%)" hint="0–50%. Percentage of merchandise subtotal.">
          <Input type="number" step="0.01" min="0" max="50" value={commissionPct} onChange={(e) => setCommissionPct(e.target.value)} />
        </Field>
        <Field label="Driver earning method">
          <Select value={method} onChange={(e) => setMethod(e.target.value as FeeConfig['driverEarningMethod'])}>
            <option value="FLAT">Flat rate</option>
            <option value="PERCENT_DELIVERY_FEE">% of delivery fee</option>
            <option value="HYBRID">Flat + % of delivery fee</option>
          </Select>
        </Field>
        <Field label={`Driver flat amount (${config.currency})`} hint="Used by Flat and Hybrid methods.">
          <Input type="number" step="0.01" min="0" value={flatDollars} onChange={(e) => setFlatDollars(e.target.value)} />
        </Field>
        <Field label="Driver delivery share (%)" hint="0–100%. Share of the delivery fee paid to the driver.">
          <Input type="number" step="0.01" min="0" max="100" value={driverSharePct} onChange={(e) => setDriverSharePct(e.target.value)} />
        </Field>
      </div>

      {err && <p className="mt-3 text-sm font-medium text-red-600">{err}</p>}

      <div className="mt-4 flex gap-2">
        <Button size="sm" onClick={submit} disabled={busy}>
          {busy ? 'Saving…' : 'Save fee configuration'}
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </Card>
  );
}

/* --------------------------------------------------------- settlements */

const STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: '', label: 'All' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'POSTED', label: 'Posted' },
  { value: 'FAILED', label: 'Failed' },
];

function SettlementsSection() {
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState<AdminSettlement[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async (s: string) => {
    setRows(null);
    setError(null);
    try {
      const qs = s ? `?status=${s}` : '';
      setRows(await api.get<AdminSettlement[]>(`/admin/settlements${qs}`));
    } catch (e) {
      setError(isForbidden(e) ? 'You do not have permission to view settlements.' : errMessage(e));
    }
  }, []);

  useEffect(() => {
    void load(status);
  }, [status, load]);

  return (
    <section>
      <h2 className="mb-3 text-sm font-semibold text-[color:var(--bmpl-text)]">Settlements</h2>

      <div className="mb-4 flex flex-wrap gap-2">
        {STATUS_FILTERS.map((f) => {
          const active = status === f.value;
          return (
            <button
              key={f.value || 'all'}
              type="button"
              onClick={() => setStatus(f.value)}
              aria-pressed={active}
              className={`rounded-full px-3.5 py-1.5 text-sm font-semibold transition ${
                active
                  ? 'bg-belize-blue text-white'
                  : 'border border-[color:var(--bmpl-border)] text-[color:var(--bmpl-text-muted)] hover:bg-belize-blue/5'
              }`}
            >
              {f.label}
            </button>
          );
        })}
      </div>

      {error ? (
        <Alert tone="error">{error}</Alert>
      ) : !rows ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title="No settlements found" description="Try a different status filter." />
      ) : (
        <div className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Order</th>
                <th className="px-4 py-3">Vendor</th>
                <th className="px-4 py-3 text-right">Gross</th>
                <th className="px-4 py-3 text-right">Commission</th>
                <th className="px-4 py-3 text-right">Driver</th>
                <th className="px-4 py-3 text-right">Platform fee</th>
                <th className="px-4 py-3 text-right">Net</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Date</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const open = openId === r.id;
                return <AdminRowGroup key={r.id} settlement={r} open={open} onToggle={() => setOpenId(open ? null : r.id)} />;
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function AdminRowGroup({ settlement: r, open, onToggle }: { settlement: AdminSettlement; open: boolean; onToggle: () => void }) {
  return (
    <>
      <tr className="border-t border-slate-100 hover:bg-slate-50">
        <td className="px-4 py-3 font-medium text-belize-navy">{r.orderNumber ?? '—'}</td>
        <td className="px-4 py-3 text-xs text-slate-600">{r.vendor ?? '—'}</td>
        <td className="px-4 py-3 text-right text-slate-600">{money(r.grossMinor, r.currency)}</td>
        <td className="px-4 py-3 text-right text-slate-600">{money(r.commissionMinor, r.currency)}</td>
        <td className="px-4 py-3 text-right text-slate-600">{money(r.driverAllocationMinor, r.currency)}</td>
        <td className="px-4 py-3 text-right text-slate-600">{money(r.platformFeeMinor, r.currency)}</td>
        <td className="px-4 py-3 text-right font-semibold text-belize-navy">{money(r.netMinor, r.currency)}</td>
        <td className="px-4 py-3">
          <StatusBadge status={r.status} />
        </td>
        <td className="px-4 py-3 text-xs text-slate-500">{fmtDate(r.postedAt ?? r.calculatedAt)}</td>
        <td className="px-4 py-3 text-right">
          <button type="button" onClick={onToggle} aria-expanded={open} className="font-semibold text-belize-blue hover:underline">
            {open ? 'Hide' : 'Details'}
          </button>
        </td>
      </tr>
      {open && (
        <tr className="border-t border-slate-100 bg-slate-50/60">
          <td colSpan={10} className="px-4 py-4">
            <AdminSettlementDetailView id={r.id} />
          </td>
        </tr>
      )}
    </>
  );
}

function AdminSettlementDetailView({ id }: { id: string }) {
  const [detail, setDetail] = useState<AdminSettlementDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await api.get<AdminSettlementDetail>(`/admin/settlements/${id}`);
        if (active) setDetail(d);
      } catch (e) {
        if (active) setErr(errMessage(e));
      }
    })();
    return () => {
      active = false;
    };
  }, [id]);

  if (err) return <p className="text-sm text-red-600">{err}</p>;
  if (!detail) {
    return (
      <div className="flex items-center gap-2 text-sm text-slate-500">
        <Spinner className="h-4 w-4" /> Loading…
      </div>
    );
  }
  const cur = detail.currency;

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <div className="rounded-bmpl-lg border border-slate-200 bg-white p-4">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Breakdown</h3>
        <dl className="space-y-1.5 text-sm">
          <DRow label="Merchandise subtotal">{money(detail.merchandiseSubtotalMinor, cur)}</DRow>
          <DRow label="Delivery fee">{money(detail.deliveryFeeMinor, cur)}</DRow>
          <DRow label="Gross" strong>
            {money(detail.grossMinor, cur)}
          </DRow>
          <div className="my-1 border-t border-dashed border-slate-200" />
          <DRow label="− Commission">−{money(detail.commissionMinor, cur)}</DRow>
          <DRow label="− Driver allocation">−{money(detail.driverAllocationMinor, cur)}</DRow>
          <DRow label="− Platform fee">−{money(detail.platformFeeMinor, cur)}</DRow>
          <div className="my-1 border-t border-slate-200" />
          <DRow label="Vendor net" strong>
            {money(detail.netMinor, cur)}
          </DRow>
        </dl>
        {detail.status === 'FAILED' && detail.failureReason && (
          <Alert tone="error" className="mt-3">
            {detail.failureReason}
          </Alert>
        )}
      </div>

      {/* data-theme="light" resets the adaptive-token scope for this subtree:
          the panel paints an opaque bg-white, so the empty-state copy below
          (which reads --bmpl-text-muted-strong) must resolve the on-light
          value, not the glass-ambient near-white one the dashboard shell
          would otherwise hand it. */}
      <div data-theme="light" className="rounded-bmpl-lg border border-slate-200 bg-white p-4">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Driver earnings</h3>
        {detail.driverEarnings.length === 0 ? (
          <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">No driver earnings for this settlement.</p>
        ) : (
          <ul className="space-y-2">
            {detail.driverEarnings.map((e) => (
              <li key={e.id} className="rounded-bmpl-md border border-slate-100 bg-slate-50 p-2.5 text-sm">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-belize-navy">{money(e.netMinor, e.currency)}</span>
                  <StatusBadge status={e.status} />
                </div>
                <p className="mt-0.5 text-xs text-slate-500">
                  {methodLabel(e.method)} · gross {money(e.grossMinor, e.currency)}
                  {e.adjustmentsMinor !== 0 ? ` · adj ${money(e.adjustmentsMinor, e.currency)}` : ''}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* data-theme="light" resets the adaptive-token scope for this subtree,
          same reason as the "Driver earnings" panel above. */}
      <div data-theme="light" className="rounded-bmpl-lg border border-slate-200 bg-white p-4">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Rates snapshot</h3>
        {detail.snapshot?.config ? (
          <dl className="space-y-1.5 text-sm">
            {detail.snapshot.config.commissionBps != null && (
              <DRow label="Commission rate">{(detail.snapshot.config.commissionBps / 100).toFixed(2)}%</DRow>
            )}
            {detail.snapshot.config.driverEarningMethod && (
              <DRow label="Driver method">{methodLabel(detail.snapshot.config.driverEarningMethod)}</DRow>
            )}
            {detail.snapshot.config.driverFlatMinor != null && (
              <DRow label="Driver flat">{money(detail.snapshot.config.driverFlatMinor, cur)}</DRow>
            )}
            {detail.snapshot.config.driverDeliveryFeeBps != null && (
              <DRow label="Driver delivery share">{(detail.snapshot.config.driverDeliveryFeeBps / 100).toFixed(2)}%</DRow>
            )}
          </dl>
        ) : (
          <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">No snapshot recorded.</p>
        )}
      </div>
    </div>
  );
}

function DRow({ label, children, strong }: { label: string; children: React.ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <dt className="text-slate-600">{label}</dt>
      <dd className={strong ? 'font-semibold text-belize-navy' : 'text-slate-700'}>{children}</dd>
    </div>
  );
}

/* ------------------------------------------------------ driver earnings */

// Read-only report of what the API returns (newest first, capped server-side).
// Gated by the API on settlements.read, the same permission as every other
// section here; a 403 shows the same inline message. No totals are computed
// in the browser — a figure appears only if the API returned it.
function DriverEarningsSection() {
  const [rows, setRows] = useState<AdminDriverEarning[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await api.get<AdminDriverEarning[]>('/admin/settlements/driver-earnings');
        if (active) setRows(d);
      } catch (e) {
        if (active) setError(isForbidden(e) ? 'You do not have permission to view driver earnings.' : errMessage(e));
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  return (
    <section>
      <h2 className="mb-3 text-sm font-semibold text-[color:var(--bmpl-text)]">Driver earnings</h2>
      {error ? (
        <Alert tone="error">{error}</Alert>
      ) : !rows ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading driver earnings…
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title="No driver earnings yet" description="Earnings appear here once a driver completes a delivery or courier leg and it settles." />
      ) : (
        <div className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Driver</th>
                <th className="px-4 py-3">Source</th>
                <th className="px-4 py-3">Method</th>
                <th className="px-4 py-3 text-right">Gross</th>
                <th className="px-4 py-3 text-right">Adjustments</th>
                <th className="px-4 py-3 text-right">Net</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Date</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-slate-100">
                  <td className="px-4 py-3 font-medium text-belize-navy">{r.driver ?? '—'}</td>
                  <td className="px-4 py-3 text-xs text-slate-600">{r.shipmentReference ?? 'Marketplace delivery'}</td>
                  <td className="px-4 py-3 text-xs text-slate-600">{methodLabel(r.method)}</td>
                  <td className="px-4 py-3 text-right text-slate-600">{money(r.grossMinor, r.currency)}</td>
                  <td className="px-4 py-3 text-right text-slate-600">{money(r.adjustmentsMinor, r.currency)}</td>
                  <td className="px-4 py-3 text-right font-semibold text-belize-navy">{money(r.netMinor, r.currency)}</td>
                  <td className="px-4 py-3">
                    <StatusBadge status={r.status} />
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-500">{fmtDate(r.postedAt ?? r.calculatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* --------------------------------------------------------- exceptions */

function ExceptionsSection({ canManage }: { canManage: boolean }) {
  const [rows, setRows] = useState<Exception[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await api.get<Exception[]>('/admin/settlements/exceptions'));
    } catch (e) {
      setError(isForbidden(e) ? 'You do not have permission to view exceptions.' : errMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section>
      <h2 className="mb-3 text-sm font-semibold text-[color:var(--bmpl-text)]">Failed settlements &amp; exceptions</h2>
      {error ? (
        <Alert tone="error">{error}</Alert>
      ) : !rows ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title="No exceptions" description="There are no failed settlements to review." />
      ) : (
        <div className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Order</th>
                <th className="px-4 py-3">Failure reason</th>
                <th className="px-4 py-3">Updated</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((x) => (
                <ExceptionRow key={x.id} exception={x} canManage={canManage} onRetried={load} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ExceptionRow({
  exception: x,
  canManage,
  onRetried,
}: {
  exception: Exception;
  canManage: boolean;
  onRetried: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: Tone; text: string } | null>(null);

  async function retry() {
    setBusy(true);
    setResult(null);
    try {
      const res = await api.post<{ settled: boolean; reason?: string }>(`/admin/settlements/vendor-order/${x.vendorOrderId}/retry`);
      if (res.settled) {
        setResult({ tone: 'success', text: 'Settled ✓' });
        await onRetried();
      } else {
        setResult({ tone: 'warning', text: res.reason ?? 'Still failing.' });
      }
    } catch (e) {
      // A 403 here would mean the proactive canManage check above
      // (BMPL-269) was wrong, not a state this row should try to recover
      // from after the fact.
      setResult({ tone: 'error', text: errMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <tr className="border-t border-slate-100">
      <td className="px-4 py-3 font-medium text-belize-navy">{x.orderNumber ?? '—'}</td>
      <td className="px-4 py-3 text-xs text-slate-600">
        {x.failureReason ?? '—'}
        {result && (
          <Badge tone={result.tone} className="ml-2">
            {result.text}
          </Badge>
        )}
      </td>
      <td className="px-4 py-3 text-xs text-slate-500">{fmtDate(x.updatedAt)}</td>
      <td className="px-4 py-3 text-right">
        {canManage && (
          <Button size="sm" variant="outline" onClick={retry} disabled={busy}>
            {busy ? 'Retrying…' : 'Retry'}
          </Button>
        )}
      </td>
    </tr>
  );
}
