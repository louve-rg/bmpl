// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminSettlementsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * CHARACTERIZATION ("oracle") test: pins what the settlements screen prints for money TODAY, on
 * unchanged code. The page has its OWN local money(n, currency): 'USD' -> "US$", 'BZD' -> "BZ$",
 * always two decimals, null -> em dash.
 *
 * MDF-1626-follow-up (ADMIN-ANALYTICS-SETTLEMENTS-CURRENCY-BLIND-AGGREGATION): the reconciliation
 * tiles now group by currency too, instead of the API returning no currency at all (the page used
 * to default those 5 calls to 'BZD'). With real data that is exactly one BZD entry, so the output
 * below is UNCHANGED from before this fix. A later test adds a USD entry and proves it renders
 * separately, never blended into BZD.
 */

type Cur = 'BZD' | 'USD';

const RECON = {
  byCurrency: [
    {
      currency: 'BZD',
      escrowBalanceMinor: 5,
      platformRevenueMinor: 0,
      pendingVendorLiabilityMinor: 250000,
      pendingDriverLiabilityMinor: 777,
      globalLedgerNetMinor: -123456,
      balanced: true,
    },
  ],
  balanced: true,
  failedSettlements: 0,
};

const ACCOUNTS = [
  { id: 'a1', type: 'SYSTEM_ESCROW', currency: 'BZD', status: 'ACTIVE', cachedBalanceMinor: 123456 },
  { id: 'a2', type: 'SYSTEM_REVENUE', currency: 'USD', status: 'ACTIVE', cachedBalanceMinor: 5 },
];

const feeConfig = (currency: Cur) => ({
  id: 'fc',
  currency,
  commissionBps: 1250,
  driverEarningMethod: 'HYBRID',
  driverFlatMinor: 250000,
  driverDeliveryFeeBps: 3333,
  defaults: { commissionBps: 1000, driverDeliveryFeeBps: 5000 },
});

const settlementRow = (currency: Cur) => ({
  id: 's1',
  vendorOrderId: 'vo1',
  orderNumber: 'ORD-1',
  vendor: 'Acme',
  currency,
  merchandiseSubtotalMinor: 1,
  deliveryFeeMinor: 1,
  commissionMinor: 0,
  driverAllocationMinor: 250000,
  platformFeeMinor: 5,
  grossMinor: 123456,
  netMinor: 99999,
  status: 'POSTED',
  failureReason: null,
  calculatedAt: '2026-01-01T00:00:00.000Z',
  postedAt: '2026-01-02T00:00:00.000Z',
});

const settlementDetail = (currency: Cur) => ({
  ...settlementRow(currency),
  merchandiseSubtotalMinor: 111111,
  deliveryFeeMinor: 222,
  commissionMinor: 333,
  driverAllocationMinor: 444,
  platformFeeMinor: 555,
  grossMinor: 123456,
  netMinor: 666,
  snapshot: { config: { commissionBps: 1250, driverEarningMethod: 'HYBRID', driverFlatMinor: 250000, driverDeliveryFeeBps: 3333 } },
  driverEarnings: [
    { id: 'e1', vendorOrderId: 'vo1', currency, method: 'FLAT', grossMinor: 9900, adjustmentsMinor: -250, netMinor: 8800, status: 'POSTED' },
    { id: 'e2', vendorOrderId: 'vo1', currency, method: 'FLAT', grossMinor: 5, adjustmentsMinor: 0, netMinor: 5, status: 'POSTED' },
  ],
});

const driverEarningRow = (currency: Cur) => ({
  id: 'de1',
  vendorOrderId: 'vo1',
  currency,
  method: 'FLAT',
  grossMinor: 654321,
  adjustmentsMinor: -5,
  netMinor: 654316,
  status: 'POSTED',
  driver: 'Dee Driver',
  orderDeliveryId: null,
  shipmentReference: null,
  calculatedAt: '2026-01-01T00:00:00.000Z',
  postedAt: null,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(currency: Cur, adminPermissions: string[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      if (url.includes('/api/admin/settlements/reconciliation')) return jsonResponse(200, RECON);
      if (url.includes('/api/admin/settlements/accounts')) return jsonResponse(200, ACCOUNTS);
      if (url.includes('/api/admin/settlements/fee-config')) return jsonResponse(200, feeConfig(currency));
      if (url.includes('/api/admin/settlements/driver-earnings')) return jsonResponse(200, [driverEarningRow(currency)]);
      if (url.includes('/api/admin/settlements/exceptions')) return jsonResponse(200, []);
      if (url.includes('/api/admin/settlements/s1')) return jsonResponse(200, settlementDetail(currency));
      if (url.includes('/api/admin/settlements')) return jsonResponse(200, [settlementRow(currency)]);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<AdminSettlementsPage />);
  });
  await settle();
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

/** Text of the element right after the element whose own text is exactly `label` (tile / DRow). */
function after(label: string, within: ParentNode = document.body): string {
  const el = Array.from(within.querySelectorAll('p, dt')).find((e) => e.textContent === label);
  if (!el) throw new Error(`label not found: ${label}`);
  return el.nextElementSibling?.textContent ?? '';
}
/** The small "Default ..." line under a config tile. */
function sub(label: string): string {
  const el = Array.from(document.body.querySelectorAll('p')).find((e) => e.textContent === label);
  return el?.parentElement?.querySelectorAll('p')[2]?.textContent ?? '';
}
function section(h2: string): HTMLElement {
  const h = Array.from(document.body.querySelectorAll('h2')).find((e) => e.textContent === h2);
  if (!h) throw new Error(`section not found: ${h2}`);
  return h.closest('section') as HTMLElement;
}
function rowCells(sec: HTMLElement): string[] {
  const tr = sec.querySelector('tbody tr');
  return Array.from(tr!.querySelectorAll('td')).map((td) => td.textContent ?? '');
}
async function openDetails() {
  const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Details')!;
  await act(async () => {
    btn.click();
  });
  await settle();
}

describe('settlements money (characterization)', () => {
  it('reconciliation tiles: NO currency passed -> always bare $, negative prints "$-"', async () => {
    stubFetch('BZD', []);
    await mount();
    expect(after('Global ledger net')).toBe('BZ$-1234.56');
    expect(after('Escrow balance')).toBe('BZ$0.05');
    expect(after('Platform revenue')).toBe('BZ$0.00');
    expect(after('Pending vendor liability')).toBe('BZ$2500.00');
    expect(after('Pending driver liability')).toBe('BZ$7.77');
  });

  it("accounts: balance uses the account's own currency (BZD bare $, USD US$)", async () => {
    stubFetch('BZD', []);
    await mount();
    const sec = section('Internal system accounts');
    const balances = Array.from(sec.querySelectorAll('p.text-2xl')).map((p) => p.textContent);
    expect(balances).toEqual(['BZ$1234.56', 'US$0.05']);
  });

  it.each([
    ['BZD' as Cur, 'BZ$'],
    ['USD' as Cur, 'US$'],
  ])('everything keyed on a %s row prints with prefix %s', async (cur, p) => {
    stubFetch(cur, ['settlements.manage']);
    await mount();

    // Fee configuration tiles (read view): money + percentages
    expect(after('Driver flat amount')).toBe(`${p}2500.00`);
    expect(after('Commission')).toBe('12.50%');
    expect(sub('Commission')).toBe('Default 10.00%');
    expect(after('Driver delivery share')).toBe('33.33%');
    expect(sub('Driver delivery share')).toBe('Default 50.00%');

    // Settlements table row: Order, Vendor, Gross, Commission, Driver, Platform fee, Net, ...
    const row = rowCells(section('Settlements'));
    expect(row.slice(2, 7)).toEqual([`${p}1234.56`, `${p}0.00`, `${p}2500.00`, `${p}0.05`, `${p}999.99`]);

    // Driver earnings table: Driver, Source, Method, Gross, Adjustments, Net
    const earn = rowCells(section('Driver earnings'));
    expect(earn.slice(3, 6)).toEqual([`${p}6543.21`, `${p}-0.05`, `${p}6543.16`]);

    // Settlement detail
    await openDetails();
    expect(after('Merchandise subtotal')).toBe(`${p}1111.11`);
    expect(after('Delivery fee')).toBe(`${p}2.22`);
    expect(after('Gross')).toBe(`${p}1234.56`);
    expect(after('− Commission')).toBe(`−${p}3.33`);
    expect(after('− Driver allocation')).toBe(`−${p}4.44`);
    expect(after('− Platform fee')).toBe(`−${p}5.55`);
    expect(after('Vendor net')).toBe(`${p}6.66`);
    const items = Array.from(document.body.querySelectorAll('ul.space-y-2 > li')).map((li) => li.textContent);
    expect(items).toEqual([
      `${p}88.00POSTEDFlat rate · gross ${p}99.00 · adj ${p}-2.50`,
      `${p}0.05POSTEDFlat rate · gross ${p}0.05`,
    ]);
    // Rates snapshot panel
    expect(after('Commission rate')).toBe('12.50%');
    expect(after('Driver flat')).toBe(`${p}2500.00`);
    const snapshotDl = Array.from(document.querySelectorAll('dl')).find((dl) => dl.textContent?.includes('Commission rate'))!;
    expect(after('Driver delivery share', snapshotDl)).toBe('33.33%');
  });

  it('fee-config edit form: input defaults are plain numbers (no prefix); field label names the currency', async () => {
    stubFetch('USD', ['settlements.manage']);
    await mount();
    const edit = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Edit rates')!;
    await act(async () => {
      edit.click();
    });
    await settle();
    const inputs = Array.from(document.body.querySelectorAll<HTMLInputElement>('input[type="number"]')).map((i) => i.value);
    expect(inputs).toEqual(['12.5', '2500.00', '33.33']);
    expect(document.body.textContent).toContain('Driver flat amount (USD)');
  });

  it('reconciliation: a USD entry renders its own global-ledger-net block and tiles, BZD block unchanged', async () => {
    const RECON_MULTI = {
      byCurrency: [
        ...RECON.byCurrency,
        {
          currency: 'USD',
          escrowBalanceMinor: 100,
          platformRevenueMinor: 200,
          pendingVendorLiabilityMinor: 300,
          pendingDriverLiabilityMinor: 400,
          globalLedgerNetMinor: 0,
          balanced: true,
        },
      ],
      balanced: true,
      failedSettlements: 0,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: [] });
        if (url.includes('/api/admin/settlements/reconciliation')) return jsonResponse(200, RECON_MULTI);
        if (url.includes('/api/admin/settlements/accounts')) return jsonResponse(200, []);
        if (url.includes('/api/admin/settlements/fee-config')) return jsonResponse(200, feeConfig('BZD'));
        if (url.includes('/api/admin/settlements/driver-earnings')) return jsonResponse(200, []);
        if (url.includes('/api/admin/settlements/exceptions')) return jsonResponse(200, []);
        if (url.includes('/api/admin/settlements')) return jsonResponse(200, []);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
    await mount();
    const globalLedgerValues = Array.from(document.body.querySelectorAll('p'))
      .filter((p) => p.textContent === 'Global ledger net')
      .map((p) => p.nextElementSibling?.textContent);
    expect(globalLedgerValues).toEqual(['BZ$-1234.56', 'US$0.00']);
    const escrowValues = Array.from(document.body.querySelectorAll('p'))
      .filter((p) => p.textContent === 'Escrow balance')
      .map((p) => p.nextElementSibling?.textContent);
    expect(escrowValues).toEqual(['BZ$0.05', 'US$1.00']);
  });
});
