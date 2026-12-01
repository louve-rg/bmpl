'use client';

import { useEffect, useState } from 'react';
import { api, type ApiError } from '../../../lib/api';
import {
  Alert,
  Card,
  EmptyState,
  PageHeader,
  Select,
  Spinner,
} from '../../../components/ui';

/* --------------------------------------------------------------- types */

/**
 * MDF-1649: these three payloads are now grouped by currency (same class
 * #1127 fixed on the admin side) — the API always returns the full
 * per-currency array; this page decides whether a vendor sees today's flat,
 * single-figure KPIs (one currency, the overwhelmingly common case) or a
 * per-currency breakdown (a second currency actually present). That split is
 * a presentation choice, not something the API decides.
 */
interface CurrencyGrossSales {
  currency: string;
  grossSalesMinor: number;
  paidOrders: number;
}

interface CurrencySettlement {
  currency: string;
  netRevenueMinor: number;
  commissionPaidMinor: number;
  settledGrossMinor: number;
}

interface Overview {
  paidOrders: number; // currency-agnostic count, all currencies combined
  grossSalesByCurrency: CurrencyGrossSales[];
  unitsSold: number; // also currency-agnostic
  settlementByCurrency: CurrencySettlement[];
  pendingSettlements: number;
  publishedProducts: number;
  ratingAverage: number;
  ratingCount: number;
}

interface SalesPoint {
  date: string; // YYYY-MM-DD
  orders: number;
  grossMinor: number;
}

interface CurrencySales {
  currency: string;
  series: SalesPoint[];
}

interface SalesResponse {
  days: number;
  byCurrency: CurrencySales[];
}

interface TopProduct {
  productId: string;
  title: string;
  currency: string;
  unitsSold: number;
  revenueMinor: number;
}

/* --------------------------------------------------------------- helpers */

function errMessage(e: unknown): string {
  return (e as ApiError)?.message ?? 'Something went wrong.';
}
function intFmt(n: number): string {
  return new Intl.NumberFormat().format(Math.round(n ?? 0));
}
function shortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * HOUSE MONEY CONVENTION, no exceptions: `BZ$` for BZD, `US$` for USD, never
 * a bare dollar sign and never a converted total — there is no exchange rate
 * in this product. Independently written for this app (not imported from
 * apps/admin's own lib/money.ts — separate Next apps, and MDF-1649 asks for
 * no shared helper extracted across the admin and vendor surfaces).
 */
const CURRENCY_PREFIX: Record<string, string> = { BZD: 'BZ$', USD: 'US$' };
function currencyMoney(minor: number, currency: string): string {
  const prefix = CURRENCY_PREFIX[currency] ?? `${currency} `;
  return `${prefix}${(minor / 100).toFixed(2)}`;
}

const RANGE_OPTIONS = [7, 30, 90] as const;
type Range = (typeof RANGE_OPTIONS)[number];

/* ----------------------------------------------------------------- page */

export default function VendorAnalyticsPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await api.get<Overview>('/vendor/analytics/overview');
        if (active) setOverview(d);
      } catch (e) {
        const err = e as ApiError;
        if (!active) return;
        if (err.status === 403) setForbidden(true);
        else setError(errMessage(e));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader
        eyebrow="Vendor"
        title="Analytics"
        description="Sales performance for your store — paid orders, revenue after commission, and your best sellers."
        actions={
          !forbidden && !loading ? (
            <a
              href="/api/vendor/analytics/reports/orders.csv"
              download
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-[color:var(--bmpl-border)] px-5 py-2.5 text-sm font-semibold text-[color:var(--bmpl-text)] shadow-bmpl-sm transition hover:border-belize-blue hover:bg-belize-blue/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-belize-accent"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden>
                <path d="M12 3v12m0 0 4-4m-4 4-4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
              </svg>
              Download my orders CSV
            </a>
          ) : undefined
        }
      />

      {loading && (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      )}

      {!loading && forbidden && (
        <Alert tone="warning" title="Vendor access required">
          Analytics are only available to approved vendor accounts. Want to sell on BML?{' '}
          <a href="/sell" className="font-semibold text-belize-blue hover:underline">
            Become a vendor
          </a>
          .
        </Alert>
      )}

      {!loading && error && !forbidden && <Alert tone="error">{error}</Alert>}

      {!loading && !forbidden && overview && (
        <>
          <KpiGrid o={overview} />
          <SalesSection />
          <TopProductsSection />
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------- KPIs */

function KpiGrid({ o }: { o: Overview }) {
  const rating =
    o.ratingCount > 0
      ? `${o.ratingAverage.toFixed(1)} ★`
      : 'No ratings';
  const ratingHint = o.ratingCount > 0 ? `${intFmt(o.ratingCount)} review${o.ratingCount === 1 ? '' : 's'}` : 'Not rated yet';

  const otherCards = (
    <>
      <KpiCard label="Paid orders" value={intFmt(o.paidOrders)} hint="Orders you were paid for" />
      <KpiCard label="Units sold" value={intFmt(o.unitsSold)} hint="Items across paid orders" />
      <KpiCard label="Pending settlements" value={intFmt(o.pendingSettlements)} hint="Awaiting payout" />
      <KpiCard label="Published products" value={intFmt(o.publishedProducts)} hint="Live listings" />
      <KpiCard label="Rating" value={rating} hint={ratingHint} />
    </>
  );

  // A vendor who has only ever dealt in one currency sees exactly today's
  // flat KPI grid, just with the currency correctly named instead of a bare
  // $. The breakdown below only appears once a second currency is actually
  // present (MDF-1649) — a presentation choice; the API always returns the
  // full per-currency arrays regardless.
  const currencies = [...new Set([...o.grossSalesByCurrency.map((c) => c.currency), ...o.settlementByCurrency.map((c) => c.currency)])];
  const moneyRows = currencies.length > 0 ? currencies : ['BZD'];
  const multi = moneyRows.length > 1;

  return (
    <div className="space-y-4">
      {moneyRows.map((currency) => {
        const gross = o.grossSalesByCurrency.find((c) => c.currency === currency) ?? { grossSalesMinor: 0, paidOrders: 0 };
        const settlement = o.settlementByCurrency.find((c) => c.currency === currency) ?? { netRevenueMinor: 0, commissionPaidMinor: 0 };
        return (
          <div key={currency} className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {multi && (
              <p className="col-span-full text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">{currency}</p>
            )}
            <KpiCard label="Gross sales" value={currencyMoney(gross.grossSalesMinor, currency)} hint="From paid orders" />
            <KpiCard label="Net revenue" value={currencyMoney(settlement.netRevenueMinor, currency)} hint="After commission" />
            <KpiCard label="Commission paid" value={currencyMoney(settlement.commissionPaidMinor, currency)} hint="Platform fees" />
            {!multi && otherCards}
          </div>
        );
      })}
      {multi && <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">{otherCards}</div>}
    </div>
  );
}

/**
 * `accent` used to render `text-belize-blue` for the one KPI the caller
 * wants to emphasize (Net revenue) -- a FIXED colour on Card's own
 * THEME-ADAPTIVE surface, measured 2.02:1 under the glass dashboard (owner
 * acceptance criterion names financial figures explicitly). Dropped in
 * favour of the already-shipped precedent in
 * components/marketing/AnalyticsPanel.tsx, which emphasizes a stat purely
 * with size/weight and leaves colour to --bmpl-text -- no two KPIs on this
 * grid need a different hue, and this is the pairing that was already
 * correct everywhere else on this exact page.
 */
function KpiCard({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <Card className="p-4 sm:p-5">
      <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">{label}</p>
      <p className="mt-1.5 text-2xl font-bold text-[color:var(--bmpl-text)] sm:text-3xl">{value}</p>
      <p className="mt-1 text-xs text-[color:var(--bmpl-text-faint)]">{hint}</p>
    </Card>
  );
}

/* ------------------------------------------------------------------- sales */

function SalesSection() {
  const [range, setRange] = useState<Range>(30);
  const [data, setData] = useState<SalesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const d = await api.get<SalesResponse>(`/vendor/analytics/sales?days=${range}`);
        if (active) setData(d);
      } catch (e) {
        if (active) setError(errMessage(e));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [range]);

  // A vendor with sales in only one currency sees exactly today's single
  // chart + summary line, currency correctly named. A second currency
  // (MDF-1649) gets its own labeled chart below the first, rather than being
  // blended into one meaningless total.
  const byCurrency = data?.byCurrency ?? [];
  const multi = byCurrency.length > 1;
  const sole = byCurrency[0] ?? { currency: 'BZD', series: [] };
  const soleTotalGross = sole.series.reduce((s, p) => s + p.grossMinor, 0);
  const soleTotalOrders = sole.series.reduce((s, p) => s + p.orders, 0);

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Daily sales</h2>
          {!multi && (
            <p className="text-xs text-[color:var(--bmpl-text-muted)]">
              Gross sales per day{sole.series.length > 0 ? ` — ${currencyMoney(soleTotalGross, sole.currency)} across ${intFmt(soleTotalOrders)} order${soleTotalOrders === 1 ? '' : 's'}` : ''}.
            </p>
          )}
        </div>
        <div>
          <label htmlFor="range" className="sr-only">
            Date range
          </label>
          <Select id="range" className="w-auto" value={range} onChange={(e) => setRange(Number(e.target.value) as Range)}>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </Select>
        </div>
      </div>

      <div className="mt-5 space-y-6">
        {loading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
            <Spinner className="h-4 w-4" /> Loading…
          </div>
        ) : error ? (
          <Alert tone="error">{error}</Alert>
        ) : multi ? (
          byCurrency.map((c) => {
            const totalGross = c.series.reduce((s, p) => s + p.grossMinor, 0);
            const totalOrders = c.series.reduce((s, p) => s + p.orders, 0);
            return (
              <div key={c.currency}>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">
                  {c.currency}
                  {c.series.length > 0 ? ` — ${currencyMoney(totalGross, c.currency)} across ${intFmt(totalOrders)} order${totalOrders === 1 ? '' : 's'}` : ''}
                </p>
                <BarChart series={c.series} currency={c.currency} />
              </div>
            );
          })
        ) : (
          <BarChart series={sole.series} currency={sole.currency} />
        )}
      </div>
    </Card>
  );
}

function BarChart({ series, currency }: { series: SalesPoint[]; currency: string }) {
  const max = series.reduce((m, p) => Math.max(m, p.grossMinor), 0);

  if (series.length === 0 || max === 0) {
    return (
      // bg-slate-50/60 was the same alpha-background defect as the Badge
      // brand tone above: a translucent light fill composites toward
      // whatever's behind it, reading fine on a light page and measuring
      // 1.77:1 under the glass dashboard. A fixed light box has a token to
      // reach for now (req 6, contrast standard) -- use it instead of a
      // see-through one.
      <div className="bmpl-surface-onlight flex h-48 items-center justify-center rounded-bmpl-lg border border-dashed text-sm text-[color:var(--bmpl-oncolor-light-text-muted)]">
        No sales in this period.
      </div>
    );
  }

  // Label a handful of x positions so they never collide.
  const step = Math.max(1, Math.ceil(series.length / 6));

  return (
    <figure
      role="img"
      aria-label={`Bar chart of daily gross sales over ${series.length} days. Peak day ${currencyMoney(max, currency)}.`}
      className="overflow-x-auto"
    >
      <div className="min-w-[320px]">
        <div className="flex h-48 items-end gap-[2px]" aria-hidden>
          {series.map((p) => {
            const pct = Math.max(p.grossMinor > 0 ? 4 : 0, (p.grossMinor / max) * 100);
            return (
              <div key={p.date} className="group relative flex flex-1 items-end justify-center" style={{ height: '100%' }}>
                <div
                  className="w-full rounded-t bg-belize-blue/85 transition group-hover:bg-belize-blue"
                  style={{ height: `${pct}%` }}
                  title={`${shortDate(p.date)}: ${currencyMoney(p.grossMinor, currency)} · ${intFmt(p.orders)} order${p.orders === 1 ? '' : 's'}`}
                />
                <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded-bmpl-md bg-belize-navy px-2 py-1 text-[11px] font-medium text-white shadow-bmpl-md group-hover:block">
                  <span className="block font-semibold">{shortDate(p.date)}</span>
                  {currencyMoney(p.grossMinor, currency)} · {intFmt(p.orders)} order{p.orders === 1 ? '' : 's'}
                </div>
              </div>
            );
          })}
        </div>
        <div className="mt-2 flex gap-[2px] border-t border-[color:var(--bmpl-border-soft)] pt-1.5">
          {series.map((p, i) => (
            <div key={p.date} className="flex-1 text-center text-[10px] text-[color:var(--bmpl-text-faint)]">
              {i % step === 0 ? shortDate(p.date) : ''}
            </div>
          ))}
        </div>
      </div>
    </figure>
  );
}

/* ------------------------------------------------------------ top products */

function TopProductsSection() {
  const [items, setItems] = useState<TopProduct[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await api.get<TopProduct[]>('/vendor/analytics/top-products?limit=10');
        if (active) setItems(d);
      } catch (e) {
        if (active) setError(errMessage(e));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  return (
    <Card className="p-0 overflow-hidden">
      <div className="border-b border-[color:var(--bmpl-border-soft)] px-5 py-4">
        <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Top products</h2>
        <p className="text-xs text-[color:var(--bmpl-text-muted)]">Your best sellers by units sold.</p>
      </div>
      {loading ? (
        <div className="flex items-center gap-2 p-5 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : error ? (
        <div className="p-5">
          <Alert tone="error">{error}</Alert>
        </div>
      ) : !items || items.length === 0 ? (
        <div className="p-5">
          <EmptyState title="No sales yet" description="Your best-selling products will appear here once you start making sales." />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Product</th>
                <th className="px-4 py-3 text-right">Units sold</th>
                <th className="px-4 py-3 text-right">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={`${p.productId}-${p.currency}`} className="border-t border-[color:var(--bmpl-border-soft)] hover:bg-[color:var(--bmpl-surface-muted)]">
                  <td className="px-4 py-3 font-medium text-[color:var(--bmpl-text)]">{p.title}</td>
                  <td className="px-4 py-3 text-right text-[color:var(--bmpl-text-muted)]">{intFmt(p.unitsSold)}</td>
                  <td className="px-4 py-3 text-right font-semibold text-[color:var(--bmpl-text)]">{currencyMoney(p.revenueMinor, p.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
