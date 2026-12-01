'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type ApiError } from '../../../lib/api';
import { Alert, Badge, Card, EmptyState, PageHeader, Select, Spinner } from '../../../components/ui';
import { adminCrumbs } from '../../../lib/admin-nav';
import { money } from '../../../lib/money';

/* --------------------------------------------------------------- types */

// Every money figure is grouped by currency rather than assumed BZD (see PR).
// With real data that is exactly one BZD entry — a count (paidOrders,
// totalOrders, unitsSold) is not money, so those stay single totals.
interface GmvByCurrency {
  currency: string;
  gmvMinor: number;
  paidOrders: number;
  aovMinor: number;
}

interface SettlementByCurrency {
  currency: string;
  platformRevenueMinor: number;
  vendorNetMinor: number;
  settledGrossMinor: number;
}

interface Overview {
  gmvByCurrency: GmvByCurrency[];
  paidOrders: number;
  totalOrders: number;
  cancelledOrders: number;
  unitsSold: number;
  settlementByCurrency: SettlementByCurrency[];
  approvedVendors: number;
  approvedDrivers: number;
  totalCustomers: number;
  publishedProducts: number;
  reviewCount: number;
  avgRating: number;
}

interface SalesPoint {
  date: string;
  orders: number;
  grossMinor: number;
}

interface SalesSeriesByCurrency {
  currency: string;
  series: SalesPoint[];
}

interface SalesResponse {
  days: number;
  byCurrency: SalesSeriesByCurrency[];
}

interface TopProduct {
  productId: string;
  title: string;
  currency: string;
  unitsSold: number;
  revenueMinor: number;
}

interface TopVendor {
  vendorProfileId: string;
  businessName: string;
  currency: string;
  orders: number;
  revenueMinor: number;
}

type LoadState = 'loading' | 'ready' | 'error' | 'forbidden';

/* --------------------------------------------------------------- helpers */

const int = (n: number) => n.toLocaleString('en-US');

function apiStatus(err: unknown): number | undefined {
  return typeof err === 'object' && err !== null ? (err as ApiError).status : undefined;
}

function fmtDay(iso: string): string {
  // iso is YYYY-MM-DD — render as a short "Aug 1" label without timezone drift.
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const RANGES: Array<{ value: number; label: string }> = [
  { value: 7, label: 'Last 7 days' },
  { value: 30, label: 'Last 30 days' },
  { value: 90, label: 'Last 90 days' },
];

/* ----------------------------------------------------------------- page */

export default function AnalyticsPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [topProducts, setTopProducts] = useState<TopProduct[]>([]);
  const [topVendors, setTopVendors] = useState<TopVendor[]>([]);
  const [state, setState] = useState<LoadState>('loading');

  useEffect(() => {
    let active = true;
    (async () => {
      setState('loading');
      try {
        const [ov, tp, tv] = await Promise.all([
          api.get<Overview>('/admin/analytics/overview'),
          api.get<TopProduct[]>('/admin/analytics/top-products?limit=10'),
          api.get<TopVendor[]>('/admin/analytics/top-vendors?limit=10'),
        ]);
        if (!active) return;
        setOverview(ov);
        setTopProducts(tp);
        setTopVendors(tv);
        setState('ready');
      } catch (err) {
        if (!active) return;
        setState(apiStatus(err) === 403 ? 'forbidden' : 'error');
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="space-y-8">
      <PageHeader
        breadcrumbs={adminCrumbs('Analytics')}
        eyebrow="Insights"
        title="Platform analytics"
        description="Marketplace performance at a glance — sales, top sellers and platform totals."
        actions={
          <a
            href="/api/admin/analytics/reports/orders.csv"
            download="orders.csv"
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-[color:var(--bmpl-border)] px-5 py-2.5 text-sm font-semibold text-[color:var(--bmpl-text)] shadow-bmpl-sm transition hover:border-belize-blue hover:bg-belize-blue/5"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden>
              <path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" />
            </svg>
            Download orders CSV
          </a>
        }
      />

      {state === 'forbidden' ? (
        <Alert tone="warning" title="Access restricted">
          You don&apos;t have the <code>analytics.read</code> permission.
        </Alert>
      ) : state === 'loading' ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading analytics…
        </div>
      ) : state === 'error' || !overview ? (
        <Alert tone="error">We couldn&apos;t load analytics right now. Please try again shortly.</Alert>
      ) : (
        <>
          <KpiGrid o={overview} />
          <SalesSection />
          <div className="grid gap-6 lg:grid-cols-2">
            <TopProductsTable rows={topProducts} />
            <TopVendorsTable rows={topVendors} />
          </div>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- KPI cards */

function KpiGrid({ o }: { o: Overview }) {
  // One tile per currency the API actually returns — with real data that is
  // exactly one BZD entry, so this renders the same single GMV/platform-
  // revenue/avg-order-value tiles as before, in the same order. A second
  // currency (none exists today) would add its own extra tiles rather than
  // being blended into or replacing the first.
  const cards: Array<{ label: string; value: string; sub?: string }> = [
    ...o.gmvByCurrency.map((g) => ({ label: 'GMV', value: money(g.gmvMinor, g.currency), sub: `${int(o.totalOrders)} orders total` })),
    ...o.settlementByCurrency.map((s) => ({ label: 'Platform revenue', value: money(s.platformRevenueMinor, s.currency) })),
    { label: 'Paid orders', value: int(o.paidOrders), sub: o.cancelledOrders ? `${int(o.cancelledOrders)} cancelled` : undefined },
    ...o.gmvByCurrency.map((g) => ({ label: 'Avg order value', value: money(g.aovMinor, g.currency) })),
    { label: 'Units sold', value: int(o.unitsSold) },
    { label: 'Approved vendors', value: int(o.approvedVendors) },
    { label: 'Approved drivers', value: int(o.approvedDrivers) },
    { label: 'Total customers', value: int(o.totalCustomers) },
    { label: 'Published products', value: int(o.publishedProducts) },
    {
      label: 'Avg rating',
      value: o.reviewCount ? o.avgRating.toFixed(2) : '—',
      sub: `${int(o.reviewCount)} review${o.reviewCount === 1 ? '' : 's'}`,
    },
  ];

  return (
    <section aria-label="Key metrics">
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        {cards.map((c, i) => (
          <Card key={`${c.label}-${i}`} className="p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">{c.label}</p>
            <p className="mt-1.5 text-2xl font-bold text-[color:var(--bmpl-text)]">{c.value}</p>
            {c.sub && <p className="mt-1 text-xs text-[color:var(--bmpl-text-faint)]">{c.sub}</p>}
          </Card>
        ))}
      </div>
    </section>
  );
}

/* ----------------------------------------------------------- sales chart */

function SalesSection() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<SalesResponse | null>(null);
  const [state, setState] = useState<LoadState>('loading');

  const load = useCallback(async (range: number) => {
    setState('loading');
    try {
      const d = await api.get<SalesResponse>(`/admin/analytics/sales?days=${range}`);
      setData(d);
      setState('ready');
    } catch (err) {
      setState(apiStatus(err) === 403 ? 'forbidden' : 'error');
    }
  }, []);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  return (
    <section aria-label="Daily sales">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Daily sales</h2>
        <div className="flex items-center gap-2">
          <label htmlFor="sales-range" className="text-xs font-medium text-[color:var(--bmpl-text-muted)]">
            Range
          </label>
          <Select
            id="sales-range"
            className="w-auto py-1.5 text-sm"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            {RANGES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {state === 'loading' ? (
        <Card className="p-5">
          <div className="flex h-56 items-center justify-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
            <Spinner className="h-4 w-4" /> Loading sales…
          </div>
        </Card>
      ) : state === 'forbidden' ? (
        <Card className="p-5">
          <Alert tone="warning">
            You don&apos;t have the <code>analytics.read</code> permission.
          </Alert>
        </Card>
      ) : state === 'error' || !data ? (
        <Card className="p-5">
          <Alert tone="error">Could not load sales data.</Alert>
        </Card>
      ) : data.byCurrency.length === 0 ? (
        <Card className="p-5">
          <EmptyState title="No sales data" description="There is no order activity for this period yet." />
        </Card>
      ) : (
        // One chart per currency the API returns — with real data that is
        // exactly one BZD entry, so this renders the same single chart as
        // before. A currency label only appears when there is more than one,
        // so the single-currency screen is unchanged.
        data.byCurrency.map((c) => (
          <Card key={c.currency} className="p-5 mb-4 last:mb-0">
            {data.byCurrency.length > 1 && (
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">{c.currency}</p>
            )}
            <BarChart series={c.series} currency={c.currency} />
          </Card>
        ))
      )}
    </section>
  );
}

function BarChart({ series, currency }: { series: SalesPoint[]; currency: string }) {
  const [hover, setHover] = useState<number | null>(null);

  const maxGross = useMemo(() => Math.max(...series.map((p) => p.grossMinor), 0), [series]);
  const maxOrders = useMemo(() => Math.max(...series.map((p) => p.orders), 0), [series]);
  const totalGross = useMemo(() => series.reduce((s, p) => s + p.grossMinor, 0), [series]);
  const totalOrders = useMemo(() => series.reduce((s, p) => s + p.orders, 0), [series]);
  const allZero = maxGross === 0;

  // Label a handful of evenly-spaced dates so the axis never crowds.
  const labelEvery = Math.max(1, Math.ceil(series.length / 8));

  const first = series[0];
  const last = series[series.length - 1];
  const summary =
    allZero || !first || !last
      ? `No sales in this period across ${series.length} days.`
      : `Daily gross sales from ${fmtDay(first.date)} to ${fmtDay(last.date)}. ` +
        `Total ${money(totalGross, currency)} across ${int(totalOrders)} orders. Peak day ${money(maxGross, currency)}.`;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-[color:var(--bmpl-text-muted)]">
        <span>
          Total gross <span className="font-semibold text-[color:var(--bmpl-text)]">{money(totalGross, currency)}</span>
        </span>
        <span>
          Orders <span className="font-semibold text-[color:var(--bmpl-text)]">{int(totalOrders)}</span>
        </span>
      </div>

      {allZero && (
        <p className="mb-3 text-sm font-medium text-[color:var(--bmpl-text-faint)]">No sales in this period.</p>
      )}

      <div className="overflow-x-auto">
        <div className="min-w-[32rem]" role="img" aria-label={summary}>
          {/* Gross revenue bars */}
          <div className="flex h-56 items-end gap-[2px]" aria-hidden>
            {series.map((p, i) => {
              const pct = maxGross > 0 ? (p.grossMinor / maxGross) * 100 : 0;
              const active = hover === i;
              return (
                <div
                  key={p.date}
                  className="relative flex h-full flex-1 items-end"
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover((h) => (h === i ? null : h))}
                >
                  {/* baseline track keeps a visible flat line even at zero */}
                  <div className="absolute inset-x-0 bottom-0 h-px bg-slate-200" />
                  <div
                    className={`w-full rounded-t-[3px] transition-colors ${active ? 'bg-belize-deep' : 'bg-belize-blue'}`}
                    style={{ height: `${Math.max(pct, allZero ? 0 : 1.5)}%`, minHeight: p.grossMinor > 0 ? 2 : 0 }}
                  />
                  {active && (
                    <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 -translate-x-1/2 whitespace-nowrap rounded-bmpl-md bg-belize-navy px-2.5 py-1.5 text-xs text-white shadow-bmpl-md">
                      <div className="font-semibold">{fmtDay(p.date)}</div>
                      <div>{money(p.grossMinor, currency)}</div>
                      <div className="text-blue-100/80">
                        {int(p.orders)} order{p.orders === 1 ? '' : 's'}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Orders strip — its own scale (separate chart, not a dual axis) */}
          <div className="mt-3 flex h-10 items-end gap-[2px]" aria-hidden>
            {series.map((p, i) => {
              const pct = maxOrders > 0 ? (p.orders / maxOrders) * 100 : 0;
              const active = hover === i;
              return (
                <div
                  key={p.date}
                  className="flex h-full flex-1 items-end"
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover((h) => (h === i ? null : h))}
                >
                  <div
                    className={`w-full rounded-t-[2px] transition-colors ${active ? 'bg-belize-navy' : 'bg-belize-blue'}`}
                    style={{ height: `${pct}%`, minHeight: p.orders > 0 ? 2 : 0 }}
                  />
                </div>
              );
            })}
          </div>
          <p className="mt-1 text-[10px] font-medium uppercase tracking-wide text-[color:var(--bmpl-text-faint)]">Orders per day</p>

          {/* Date axis */}
          <div className="mt-2 flex gap-[2px]" aria-hidden>
            {series.map((p, i) => (
              <div key={p.date} className="flex-1 overflow-hidden text-center text-[10px] text-[color:var(--bmpl-text-faint)]">
                {i % labelEvery === 0 ? fmtDay(p.date) : ''}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- top products */

/**
 * Batch 2, first target (god/Jim, 2026-10-21): this `<section>` had NO card
 * wrapper at all -- its heading row (and the "By revenue" badge) sat
 * directly on the page's bare .bml-mural, the same bug shape as every
 * other card-shaped surface on this platform, just missing the card
 * itself rather than mis-colouring it. "The material carries the
 * contrast, not the text" (glass.css's own settled principle) means the
 * fix is the surface this section should have had from the start, same as
 * the KPI cards and the revenue chart elsewhere on this exact page --
 * not a second colour patch on top of the Badge fix already shipped.
 */
function TopProductsTable({ rows }: { rows: TopProduct[] }) {
  return (
    <Card className="p-4 sm:p-5">
      <section aria-label="Top products">
        <div className="mb-3 flex items-center gap-2">
          <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Top products</h2>
          <Badge tone="brand">By revenue</Badge>
        </div>
        {rows.length === 0 ? (
          <EmptyState title="No product sales yet" description="Best-selling products will appear here." />
        ) : (
          <div className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Product</th>
                  <th className="px-4 py-3 text-right">Units sold</th>
                  <th className="px-4 py-3 text-right">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.productId} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-3 font-medium text-belize-navy">{r.title}</td>
                    <td className="px-4 py-3 text-right text-slate-600">{int(r.unitsSold)}</td>
                    <td className="px-4 py-3 text-right font-semibold text-belize-navy">{money(r.revenueMinor, r.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Card>
  );
}

/* ----------------------------------------------------------- top vendors */

function TopVendorsTable({ rows }: { rows: TopVendor[] }) {
  return (
    <Card className="p-4 sm:p-5">
      <section aria-label="Top vendors">
        <div className="mb-3 flex items-center gap-2">
          <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Top vendors</h2>
          <Badge tone="brand">By revenue</Badge>
        </div>
        {rows.length === 0 ? (
          <EmptyState title="No vendor sales yet" description="Best-performing vendors will appear here." />
        ) : (
          <div className="overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Vendor</th>
                  <th className="px-4 py-3 text-right">Orders</th>
                  <th className="px-4 py-3 text-right">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.vendorProfileId} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-3 font-medium text-belize-navy">{r.businessName}</td>
                    <td className="px-4 py-3 text-right text-slate-600">{int(r.orders)}</td>
                    <td className="px-4 py-3 text-right font-semibold text-belize-navy">{money(r.revenueMinor, r.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Card>
  );
}
