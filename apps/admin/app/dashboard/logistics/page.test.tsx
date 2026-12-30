// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LogisticsOpsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * BMPL-280: the logistics ops board (BMPL-270) gates the ONLY trigger for
 * LegAssignModal — the "Assign driver"/"Reassign" link — on
 * logistics.operate, the same permission the modal's own writes need.
 * LegAssignModal itself carries no check (it can never mount for a
 * non-operator, per its own comment) — nothing to test inside a component
 * that literally cannot render for a reader.
 */

const ROW = {
  id: 'ship_1',
  reference: 'SHP-2001',
  serviceLabel: 'Door to hub',
  status: 'FIRST_MILE',
  statusLabel: 'First mile',
  isTest: false,
  customer: 'Jordan Reyes',
  origin: 'Belize City',
  destination: 'San Pedro',
  totalMinor: 5000,
  exceptionReason: null,
  needsAttention: false,
  needsDriver: false,
  createdAt: new Date().toISOString(),
  legs: [
    {
      id: 'leg_1',
      sequence: 1,
      kind: 'FIRST_MILE',
      mode: 'LAND',
      status: 'READY',
      courierStatus: null,
      from: 'Belize City',
      to: 'Belize City Hub',
      operator: null,
      needsDriver: false,
    },
  ],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(adminPermissions: string[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      if (url.includes('/api/admin/logistics/shipments')) return jsonResponse(200, { rows: [ROW], total: 1 });
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<LogisticsOpsPage />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function buttonTexts(): string[] {
  return Array.from(document.body.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

/**
 * MDF-560 (owner): "a shipment that can be booked but has no carrier to
 * move it must be accurately represented as awaiting fulfilment, not
 * treated as operationally complete." A LINE_HAUL leg is never dispatched
 * to a driver (`legAssignMode` refuses it outright), so the server's own
 * `needsDriver` -- dispatch exhaustion -- can never fire for one, and
 * without the board's own check an unassigned transport leg read exactly
 * like an ordinarily-queued one: neutral "Waiting", no card highlight.
 */
const CROSS_TOWN_ROW = {
  ...ROW,
  id: 'ship_2',
  reference: 'BML-TEST0002',
  status: 'AT_ORIGIN_HUB',
  statusLabel: 'At the departure terminal',
  needsDriver: false,
  legs: [
    { id: 'leg_fm', sequence: 1, kind: 'FIRST_MILE', mode: 'LAND', status: 'COMPLETED', courierStatus: 'DELIVERED', from: 'Sender', to: 'Belize City Hub', operator: 'J. Reyes', needsDriver: false },
    { id: 'leg_lh', sequence: 2, kind: 'LINE_HAUL', mode: 'LAND', status: 'PENDING', courierStatus: null, from: 'Belize City Hub', to: 'Belmopan Hub', operator: null, needsDriver: false },
    { id: 'leg_lm', sequence: 3, kind: 'LAST_MILE', mode: 'LAND', status: 'PENDING', courierStatus: null, from: 'Belmopan Hub', to: 'Recipient', operator: null, needsDriver: false },
  ],
};

function stubFetchRows(adminPermissions: string[], rows: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      if (url.includes('/api/admin/logistics/shipments')) return jsonResponse(200, { rows, total: rows.length });
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

describe('LogisticsOpsPage — an unassigned LINE_HAUL leg reads as awaiting fulfilment, not routine progress (MDF-560)', () => {
  it('flags the leg "No carrier assigned" and highlights the card, even though the server\'s own needsDriver/needsAttention are both false', async () => {
    stubFetchRows(['logistics.read'], [CROSS_TOWN_ROW]);
    await mount();

    expect(document.body.textContent).toContain('No carrier assigned');
    expect(document.body.textContent).toContain('A transport leg has no carrier assigned yet');
    const card = document.body.querySelector('a[href*="BML-TEST0002"]')?.closest('[class*="border-amber"]');
    expect(card).not.toBeNull();
  });

  it('says nothing extra once a carrier is on record, even on the same unfinished leg', async () => {
    stubFetchRows(['logistics.read'], [
      { ...CROSS_TOWN_ROW, legs: CROSS_TOWN_ROW.legs.map((l) => (l.kind === 'LINE_HAUL' ? { ...l, operator: 'Tropic Overland Ltd' } : l)) },
    ]);
    await mount();

    expect(document.body.textContent).not.toContain('No carrier assigned');
    expect(document.body.textContent).not.toContain('needs assigning by hand');
    expect(document.body.textContent).toContain('Tropic Overland Ltd');
  });

  /**
   * TERM-DEPARTED-LEG-FORGETS-THE-CARRIER-THAT-CLEARED-IT: a formal operator
   * assignment (`operatedByProviderId`) is a human already having assigned
   * this leg — it must silence the same banner, even though it deliberately
   * never also sets a `carrierName` string (MDF-500: the id is kept separate
   * from the display label on purpose; see shipment.service.ts's own comment).
   * `operator` stays null here on purpose — this must NOT turn into a case
   * that blends the org id into the human-readable label.
   */
  it('says nothing extra once a carrier ORGANIZATION is assigned, even with no carrierName string on record', async () => {
    stubFetchRows(['logistics.read'], [
      {
        ...CROSS_TOWN_ROW,
        legs: CROSS_TOWN_ROW.legs.map((l) => (l.kind === 'LINE_HAUL' ? { ...l, operatedByProviderId: 'prov_1' } : l)),
      },
    ]);
    await mount();

    expect(document.body.textContent).not.toContain('No carrier assigned');
    expect(document.body.textContent).not.toContain('needs assigning by hand');
  });
});

/**
 * CLOSE-20 (owner, via MDF-560): UNAVAILABLE ("nobody was ever eligible to
 * ask") is a different claim from EXHAUSTED ("we asked everyone and nobody
 * took it") and must read as such — a leg that can resolve itself the
 * moment a driver comes online must not say "needs assigning by hand", the
 * sentence that is only true of exhaustion.
 */
const UNAVAILABLE_ROW = {
  ...ROW,
  id: 'ship_3',
  reference: 'BML-TEST0003',
  needsDriver: true,
  legs: [
    { id: 'leg_u', sequence: 1, kind: 'FIRST_MILE', mode: 'LAND', status: 'PENDING', courierStatus: null, from: 'Sender', to: 'Belize City Hub', operator: null, needsDriver: true, needsDriverReason: 'UNAVAILABLE' as const },
  ],
};

const EXHAUSTED_ROW = {
  ...ROW,
  id: 'ship_4',
  reference: 'BML-TEST0004',
  needsDriver: true,
  legs: [
    { id: 'leg_e', sequence: 1, kind: 'FIRST_MILE', mode: 'LAND', status: 'PENDING', courierStatus: null, from: 'Sender', to: 'Belize City Hub', operator: null, needsDriver: true, needsDriverReason: 'EXHAUSTED' as const },
  ],
};

/**
 * CLOSE-21 (owner, via MDF-560/Michael): a FILTER, not a sort, is what makes
 * every stranded shipment findable on one page. Captures the request URL so
 * the test can see exactly which query param the control does or doesn't
 * send — the thing a sort-vs-filter mixup would get wrong silently.
 */
function stubFetchRowsCapturing(adminPermissions: string[], rowsByNeedsDriver: { filtered: unknown[]; unfiltered: unknown[] }) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      if (url.includes('/api/admin/logistics/shipments')) {
        const isFiltered = /needsDriver=true/.test(url);
        const rows = isFiltered ? rowsByNeedsDriver.filtered : rowsByNeedsDriver.unfiltered;
        return jsonResponse(200, { rows, total: rows.length });
      }
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  return urls;
}

describe('LogisticsOpsPage — the "needs a driver" control is a filter, not a sort (CLOSE-21)', () => {
  it('sends no needsDriver param by default — unfiltered, today\'s behavior', async () => {
    const urls = stubFetchRowsCapturing(['logistics.read'], { filtered: [EXHAUSTED_ROW], unfiltered: [ROW, EXHAUSTED_ROW] });
    await mount();

    expect(document.body.textContent).toContain('SHP-2001');
    expect(urls.some((u) => u.includes('/admin/logistics/shipments') && /needsDriver=/.test(u))).toBe(false);
  });

  it('checking the control adds needsDriver=true and the board narrows to only those rows', async () => {
    stubFetchRowsCapturing(['logistics.read'], { filtered: [EXHAUSTED_ROW], unfiltered: [ROW, EXHAUSTED_ROW] });
    await mount();

    const checkbox = Array.from(document.body.querySelectorAll('input[type="checkbox"]')).find(
      (el) => el.closest('label')?.textContent?.includes('Only shipments needing a driver'),
    ) as HTMLInputElement;
    expect(checkbox).toBeTruthy();

    await act(async () => {
      checkbox.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(document.body.textContent).not.toContain('SHP-2001');
    expect(document.body.textContent).toContain('BML-TEST0004');
  });

  it('shows a reassuring, non-alarming empty state when the filter is on and nothing is stranded', async () => {
    stubFetchRowsCapturing(['logistics.read'], { filtered: [], unfiltered: [ROW] });
    await mount();
    const checkbox = Array.from(document.body.querySelectorAll('input[type="checkbox"]')).find(
      (el) => el.closest('label')?.textContent?.includes('Only shipments needing a driver'),
    ) as HTMLInputElement;

    await act(async () => {
      checkbox.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(document.body.textContent).toContain('Nothing needs a driver right now');
    // The control itself must never claim the rest of the board is ranked —
    // it says what it shows, not where the shown items rank. (Not testing
    // for the bare word "first" here — "First mile" is a real status option
    // in the Status dropdown and would be a false positive.)
    expect(document.body.textContent).not.toMatch(/sorted|ranked|needs a human first/i);
  });
});

describe('LogisticsOpsPage — unavailable vs exhausted drivers read as different claims (CLOSE-20)', () => {
  it('an UNAVAILABLE leg gets its own badge and a "may resolve on its own" message, not the exhaustion wording', async () => {
    stubFetchRows(['logistics.read'], [UNAVAILABLE_ROW]);
    await mount();

    expect(document.body.textContent).toContain('No driver online');
    expect(document.body.textContent).toContain('may resolve on its own');
    expect(document.body.textContent).not.toContain('No driver found');
    expect(document.body.textContent).not.toContain('ran out of drivers');
    expect(document.body.textContent).not.toContain('needs assigning by hand');
  });

  it('an EXHAUSTED leg keeps the original "No driver found" / "ran out of drivers" wording', async () => {
    stubFetchRows(['logistics.read'], [EXHAUSTED_ROW]);
    await mount();

    expect(document.body.textContent).toContain('No driver found');
    expect(document.body.textContent).toContain('ran out of drivers');
    expect(document.body.textContent).not.toContain('No driver online');
    expect(document.body.textContent).not.toContain('may resolve on its own');
  });

  it('falls back to the pre-CLOSE-20 exhaustion wording when needsDriverReason is absent entirely (older deploy)', async () => {
    const legacyRow = { ...ROW, id: 'ship_5', reference: 'BML-TEST0005', needsDriver: true, legs: [{ ...ROW.legs[0], needsDriver: true }] };
    stubFetchRows(['logistics.read'], [legacyRow]);
    await mount();

    expect(document.body.textContent).toContain('No driver found');
    expect(document.body.textContent).toContain('ran out of drivers');
  });
});

/**
 * REQ10-ADMIN-RENDER (WS-F2-TERMINAL-HOURS follow-up): PR #1168 added
 * dispatchDeferredAt/awaitingReopening on the API, but apps/admin never
 * rendered any of it — a deferred leg read as plain "Waiting", identical to
 * an ordinarily-queued one, and the board's own needsDriver=false meant it
 * also never showed up under the "needs a driver" filter. Edward's
 * requirement is that an administrator can SEE this state; these pin that
 * it is a SEPARATE marker from needsDriver, never merged into it.
 */
const DEFERRED_ROW = {
  ...ROW,
  id: 'ship_6',
  reference: 'BML-TEST0006',
  needsDriver: false,
  legs: [
    { id: 'leg_d', sequence: 1, kind: 'LAST_MILE', mode: 'LAND', status: 'READY', courierStatus: null, from: 'Belmopan Hub', to: 'Recipient', operator: null, needsDriver: false, needsDriverReason: null, awaitingReopening: true },
  ],
};

describe('LogisticsOpsPage — a deferred leg is visible and distinct from needsDriver (REQ10-ADMIN-RENDER)', () => {
  it('shows "Waiting for terminal to reopen" and the self-correcting message, never the hand-assign wording', async () => {
    stubFetchRows(['logistics.read'], [DEFERRED_ROW]);
    await mount();

    expect(document.body.textContent).toContain('Waiting for terminal to reopen');
    expect(document.body.textContent).toContain('it will be offered to a driver automatically');
    expect(document.body.textContent).not.toContain('No driver found');
    expect(document.body.textContent).not.toContain('needs assigning by hand');
    expect(document.body.textContent).not.toContain('ran out of drivers');
  });

  it('is absent entirely when awaitingReopening is false/missing, same cross-deploy fallback as needsDriverReason', async () => {
    stubFetchRows(['logistics.read'], [ROW]);
    await mount();

    expect(document.body.textContent).not.toContain('Waiting for terminal to reopen');
  });
});

/**
 * MDF-624 (DISPATCH-3): a manual assignment silent for days must be
 * noticeable on the board itself, without opening the shipment — but the
 * API hands over a raw instant, never an "is this stale" verdict, so the
 * test pins the UI's own 24-hour judgement call, not a backend contract.
 */
const RECENTLY_ASSIGNED_ROW = {
  ...ROW,
  id: 'ship_6',
  reference: 'BML-TEST0006',
  legs: [
    {
      id: 'leg_recent',
      sequence: 1,
      kind: 'FIRST_MILE',
      mode: 'LAND',
      status: 'READY',
      courierStatus: 'ASSIGNED',
      from: 'Sender',
      to: 'Belize City Hub',
      operator: 'A. Cruz',
      needsDriver: false,
      manualAssignmentPendingSince: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    },
  ],
};

const STALE_ASSIGNED_ROW = {
  ...ROW,
  id: 'ship_7',
  reference: 'BML-TEST0007',
  legs: [
    {
      id: 'leg_stale',
      sequence: 1,
      kind: 'FIRST_MILE',
      mode: 'LAND',
      status: 'READY',
      courierStatus: 'ASSIGNED',
      from: 'Sender',
      to: 'Belize City Hub',
      operator: 'A. Cruz',
      needsDriver: false,
      manualAssignmentPendingSince: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    },
  ],
};

describe('LogisticsOpsPage — a stale manual assignment is noticed on the board itself (MDF-624)', () => {
  it('a recently-assigned leg shows an informational badge with its real age, and does not highlight the card', async () => {
    stubFetchRows(['logistics.read'], [RECENTLY_ASSIGNED_ROW]);
    await mount();

    expect(document.body.textContent).toContain('Awaiting driver');
    expect(document.body.textContent).toContain('2h ago');
    expect(document.body.textContent).not.toContain('gone 24+ hours');
    const card = document.body.querySelector('a[href*="BML-TEST0006"]')?.closest('[class*="border-amber"]');
    expect(card).toBeNull();
  });

  it('a manual assignment stuck 24+ hours gets a warning badge, an amber card and a named message — while the normal needsDriver wording stays absent', async () => {
    stubFetchRows(['logistics.operate'], [STALE_ASSIGNED_ROW]);
    await mount();

    expect(document.body.textContent).toContain('Awaiting driver');
    expect(document.body.textContent).toContain('3d ago');
    expect(document.body.textContent).toContain('gone 24+ hours without the driver accepting');
    const card = document.body.querySelector('a[href*="BML-TEST0007"]')?.closest('[class*="border-amber"]');
    expect(card).not.toBeNull();
    expect(document.body.textContent).not.toContain('No driver found');
    expect(document.body.textContent).not.toContain('ran out of drivers');
  });

  it('an operator still sees the existing Reassign control right alongside the staleness badge — no new action was invented', async () => {
    stubFetchRows(['logistics.operate'], [STALE_ASSIGNED_ROW]);
    await mount();

    expect(buttonTexts()).toContain('Reassign');
  });
});

describe('LogisticsOpsPage — the LegAssignModal trigger is gated on logistics.operate (BMPL-280)', () => {
  it('a logistics.read-only reader sees no assign/reassign trigger, and the leg still reports its state as text', async () => {
    stubFetch(['logistics.read']);
    await mount();

    const texts = buttonTexts();
    expect(texts.some((t) => t === 'Assign driver' || t === 'Reassign')).toBe(false);
    expect(document.body.querySelectorAll('button[disabled]').length).toBe(0);

    // Read-only report half: the shipment reference, route and leg status
    // are still information, only the trigger is withheld.
    expect(document.body.textContent).toMatch(/SHP-2001/);
    expect(document.body.textContent).toMatch(/Belize City → San Pedro/);
    expect(document.body.textContent).toMatch(/Ready/);
  });

  it('a logistics.operate operator sees the assign trigger', async () => {
    stubFetch(['logistics.operate']);
    await mount();

    expect(buttonTexts()).toContain('Assign driver');
  });
});

/**
 * MDF-1843: the board asked for no page, so the API answered with its first 20
 * shipments and nothing on screen said there were more.
 */
describe('LogisticsOpsPage — paging', () => {
  const requested: URLSearchParams[] = [];

  function stubPaged(total: number) {
    requested.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: ['logistics.read'] });
        if (url.includes('/api/admin/logistics/shipments')) {
          const q = new URL(url, 'http://x').searchParams;
          requested.push(q);
          const page = Number(q.get('page') ?? '1');
          const count = Math.max(0, Math.min(20, total - (page - 1) * 20));
          const rows = Array.from({ length: count }, (_, i) => ({ ...ROW, id: `s${page}_${i}`, reference: `BML-${page}-${i}` }));
          return jsonResponse(200, { rows, total });
        }
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
  }

  const button = (label: string) =>
    Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

  async function press(label: string) {
    await act(async () => {
      button(label)!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it('says how many there are and reaches the ones past the first 20', async () => {
    stubPaged(45);
    await mount();
    expect(document.body.textContent).toContain('Showing 1–20 of 45');
    expect(button('Previous')).toBeUndefined();

    await press('Next');
    expect(requested.at(-1)!.get('page')).toBe('2');
    expect(document.body.textContent).toContain('Showing 21–40 of 45');

    await press('Next');
    expect(document.body.textContent).toContain('Showing 41–45 of 45');
    expect(button('Next')).toBeUndefined();
  });

  it('returns to the first page when a filter changes', async () => {
    stubPaged(45);
    await mount();
    await press('Next');
    const box = Array.from(document.body.querySelectorAll('input[type="checkbox"]'))[0] as HTMLInputElement;
    await act(async () => {
      box.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(requested.at(-1)!.get('includeTest')).toBe('true');
    expect(requested.at(-1)!.get('page')).toBe('1');
  });

  it('steps back when the page it is on has emptied', async () => {
    stubPaged(21);
    await mount();
    await press('Next');
    stubPaged(20);
    await press('Refresh');
    expect(document.body.textContent).toContain('Showing 1–20 of 20');
  });
});
