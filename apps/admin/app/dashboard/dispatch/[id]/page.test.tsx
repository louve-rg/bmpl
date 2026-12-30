// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * BMPL-280: the dispatch detail screen (BMPL-270) gates three INDEPENDENT
 * permissions, not one boolean — deliveries.assign (Reassign),
 * deliveries.manage (Cancel delivery) and deliveries.verify (the whole PIN
 * panel). A reader holding one must see exactly that one control and not the
 * others; a test that only checked "someone with nothing sees nothing" would
 * pass on an implementation that collapsed all three into a single flag.
 *
 * The delivery fixture is ASSIGNED so both Reassign (deliveries.assign) and
 * Cancel delivery (deliveries.manage) are status-eligible at the same time,
 * letting both be asserted independently from one render.
 *
 * The PIN panel is a deliberate exception to "read-only info still renders":
 * PINs are sensitive, so the WHOLE "Verification PINs" section — including
 * its explanatory text, not just the reveal button — is gated on
 * deliveries.verify, unlike a hub's hours or a route's schedule, which a
 * reader is entitled to see as a fact. Not a defect; the other InfoCards
 * (order, address, payment, items, driver, timeline) carry no permission
 * check at all and are what the "still renders as text" assertion covers.
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'delivery_1' }),
}));

const { default: DispatchDetailPage } = await import('./page');

const DELIVERY = {
  id: 'delivery_1',
  status: 'ASSIGNED',
  statusLabel: 'Assigned to driver',
  orderNumber: 'ORD-3001',
  vendorOrderNumber: 'VO-3001',
  vendor: { businessName: 'Corozal Corner Store', slug: 'corozal-corner' },
  orderStatus: 'PROCESSING',
  deliveryAddress: { fullName: 'Jordan Reyes', phone: '610-1111', district: 'COROZAL', city: 'Corozal Town', addressLine1: '12 Main St' },
  pickupLocation: { label: 'Corozal Corner Store', addressLine1: '4 Market Sq', city: 'Corozal Town', district: 'COROZAL' },
  recipientName: 'Jordan Reyes',
  timestamps: null,
  feeMinor: 700,
  items: [{ productTitle: 'Rice 5lb', variantTitle: null, quantity: 2 }],
  driver: { displayName: 'Marco Tut', ratingAverage: 4.8, completedDeliveries: 120 },
  vehicle: null,
  currentDriverEligibility: null,
  payment: { status: 'CAPTURED', amountMinor: 700, currency: 'BZD' },
  timeline: [],
  assignmentHistory: [],
  podPhotoUrls: null,
  createdAt: new Date().toISOString(),
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const requested: string[] = [];

function stubFetch(adminPermissions: string[], extra: Record<string, unknown> = {}) {
  requested.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions });
      for (const [suffix, body] of Object.entries(extra)) {
        if (url.endsWith(suffix)) return jsonResponse(200, body);
      }
      if (url.includes('/api/admin/deliveries/delivery_1')) return jsonResponse(200, DELIVERY);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<DispatchDetailPage />);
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

describe('DispatchDetailPage — three independent permissions (BMPL-280)', () => {
  it('a reader with none of the three permissions sees no write affordance, and the order facts still render', async () => {
    stubFetch(['deliveries.read']);
    await mount();

    const texts = buttonTexts();
    expect(texts.some((t) => t === 'Reassign')).toBe(false);
    expect(texts.some((t) => t === 'Cancel delivery')).toBe(false);
    expect(texts.some((t) => t.includes('Reveal'))).toBe(false);
    expect(document.body.textContent).not.toMatch(/Verification PINs/);
    expect(document.body.querySelectorAll('button[disabled]').length).toBe(0);

    // Read-only report half — none of these InfoCards carry any permission
    // check at all.
    expect(document.body.textContent).toMatch(/ORD-3001/);
    expect(document.body.textContent).toMatch(/Corozal Corner Store/);
    expect(document.body.textContent).toMatch(/Marco Tut/);
    expect(document.body.textContent).toMatch(/CAPTURED/);
  });

  it('deliveries.assign alone shows Reassign but not Cancel delivery or PIN reveal', async () => {
    stubFetch(['deliveries.assign']);
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Reassign');
    expect(texts.some((t) => t === 'Cancel delivery')).toBe(false);
    expect(document.body.textContent).not.toMatch(/Verification PINs/);
  });

  it('deliveries.manage alone shows Cancel delivery but not Reassign or PIN reveal', async () => {
    stubFetch(['deliveries.manage']);
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Cancel delivery');
    expect(texts.some((t) => t === 'Reassign')).toBe(false);
    expect(document.body.textContent).not.toMatch(/Verification PINs/);
  });

  it('deliveries.verify alone shows the PIN panel but neither Reassign nor Cancel delivery', async () => {
    stubFetch(['deliveries.verify']);
    await mount();

    expect(document.body.textContent).toMatch(/Verification PINs/);
    const texts = buttonTexts();
    expect(texts.some((t) => t.includes('Reveal'))).toBe(true);
    expect(texts.some((t) => t === 'Reassign')).toBe(false);
    expect(texts.some((t) => t === 'Cancel delivery')).toBe(false);
  });

  it('holding all three shows every write affordance', async () => {
    stubFetch(['deliveries.assign', 'deliveries.manage', 'deliveries.verify']);
    await mount();

    const texts = buttonTexts();
    expect(texts).toContain('Reassign');
    expect(texts).toContain('Cancel delivery');
    expect(texts.some((t) => t.includes('Reveal'))).toBe(true);
  });
});

/**
 * MDF sprint — every cancellation gets a confirmation pop-up. The "Cancel
 * delivery" trigger used to open a page-local `Modal` with no focus trap,
 * no Escape handling and no body scroll lock; it now opens the shared,
 * accessible `ConfirmDialog` (same `/admin/deliveries/:id/cancel` call).
 */
describe('DispatchDetailPage — cancel pop-up', () => {
  function dialog() {
    return document.body.querySelector('[role="alertdialog"]') as HTMLElement | null;
  }
  function dialogBtn(label: string) {
    return Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === label)!;
  }

  it('clicking "Cancel delivery" opens the pop-up without calling the API', async () => {
    stubFetch(['deliveries.manage']);
    await mount();

    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Cancel delivery')!;
    await act(async () => trigger.click());

    expect(dialog()).not.toBeNull();
    expect(requested.some((u) => u.includes('/cancel'))).toBe(false);
  });

  it('"Back" dismisses the pop-up and never calls the API', async () => {
    stubFetch(['deliveries.manage']);
    await mount();
    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Cancel delivery')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Back').click());

    expect(dialog()).toBeNull();
    expect(requested.some((u) => u.includes('/cancel'))).toBe(false);
  });

  it('confirming with no reason shows an error and never calls the API', async () => {
    stubFetch(['deliveries.manage']);
    await mount();
    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Cancel delivery')!;
    await act(async () => trigger.click());

    await act(async () => dialogBtn('Cancel delivery').click());

    expect(requested.some((u) => u.includes('/cancel'))).toBe(false);
    expect(dialog()!.textContent).toContain('A reason is required to cancel.');
  });

  it('confirming with a reason calls the cancel API and closes the pop-up', async () => {
    stubFetch(['deliveries.manage'], { '/cancel': { ok: true } });
    await mount();
    const trigger = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Cancel delivery')!;
    await act(async () => trigger.click());

    const textarea = dialog()!.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'Customer called to cancel');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      dialogBtn('Cancel delivery').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requested.some((u) => u.includes('/api/admin/deliveries/delivery_1/cancel'))).toBe(true);
    expect(dialog()).toBeNull();
  });
});

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('DispatchDetailPage - the drivers delivery note (proof_of_delivery.read)', () => {
  const PROOF = { recipientName: 'Jordan Reyes', deliveredAt: null, podPhotoUrls: null, deliveryNotes: 'Left with neighbour, gate code 4471' };

  it('requests /proof and shows the driver note when proof_of_delivery.read is held', async () => {
    stubFetch(['deliveries.read', 'proof_of_delivery.read'], { '/proof': PROOF });
    await mount();
    expect(requested.some((u) => u.endsWith('/api/admin/deliveries/delivery_1/proof'))).toBe(true);
    expect(document.body.textContent).toContain("Driver's note");
    expect(document.body.textContent).toContain('Left with neighbour, gate code 4471');
  });

  it('without proof_of_delivery.read the route is never requested and the note is absent', async () => {
    stubFetch(['deliveries.read'], { '/proof': PROOF });
    await mount();
    expect(requested.some((u) => u.endsWith('/proof'))).toBe(false);
    expect(document.body.textContent).not.toContain('gate code 4471');
    expect(document.body.textContent).not.toContain("Driver's note");
  });

  it('a delivery with no note shows no note row', async () => {
    stubFetch(['proof_of_delivery.read'], { '/proof': { ...PROOF, deliveryNotes: null } });
    await mount();
    expect(document.body.textContent).not.toContain("Driver's note");
  });
});

describe('DispatchDetailPage - excluded drivers beside the assign flow (deliveries.assign)', () => {
  const EXCLUDED = [{ driverProfileId: 'dp_9', name: 'Sam Cho', displayName: null, reasonCode: 'NOT_IN_DISTRICT', reason: 'Does not cover Corozal Town.' }];
  const ELIGIBLE = [{ driverProfileId: 'dp_1', displayName: 'Ana Pop', name: 'Ana Pop', homeDistrict: 'COROZAL', availability: 'ONLINE', completedDeliveries: 3, activeJobs: 0, ratingAverage: null, vehicles: [] }];

  async function openReassign() {
    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Reassign');
    await act(async () => { btn!.click(); });
    await tick();
  }

  it('requests excluded-drivers and shows each driver with the server reason, even when the eligible list is empty', async () => {
    stubFetch(['deliveries.assign'], { '/eligible-drivers': [], '/excluded-drivers': EXCLUDED });
    await mount();
    await openReassign();
    expect(requested.some((u) => u.endsWith('/api/admin/deliveries/delivery_1/excluded-drivers'))).toBe(true);
    expect(document.body.textContent).toContain('Sam Cho');
    expect(document.body.textContent).toContain('Does not cover Corozal Town.');
  });

  it('with eligible drivers present, the excluded ones are listed under a disclosure', async () => {
    stubFetch(['deliveries.assign'], { '/eligible-drivers': ELIGIBLE, '/excluded-drivers': EXCLUDED });
    await mount();
    await openReassign();
    expect(document.body.textContent).toContain('1 driver not listed, and why');
    expect(document.body.textContent).toContain('Does not cover Corozal Town.');
  });

  it('without deliveries.assign there is no way in and excluded-drivers is never requested', async () => {
    stubFetch(['deliveries.read'], { '/eligible-drivers': ELIGIBLE, '/excluded-drivers': EXCLUDED });
    await mount();
    expect(buttonTexts()).not.toContain('Reassign');
    expect(requested.some((u) => u.includes('excluded-drivers'))).toBe(false);
    expect(document.body.textContent).not.toContain('Sam Cho');
  });
});

describe('DispatchDetailPage - automatic-matcher preview in the assign modal (deliveries.assign, MDF-1575)', () => {
  const ELIGIBLE = [
    { driverProfileId: 'dp_1', displayName: 'Ana Pop', name: 'Ana Pop', homeDistrict: 'COROZAL', availability: 'ONLINE', completedDeliveries: 3, activeJobs: 2, ratingAverage: null, vehicles: [] },
    { driverProfileId: 'dp_2', displayName: 'Zed Cho', name: 'Zed Cho', homeDistrict: 'COROZAL', availability: 'ONLINE', completedDeliveries: 9, activeJobs: 0, ratingAverage: null, vehicles: [] },
  ];
  const PREVIEW = {
    implemented: true,
    message: 'Automatic dispatch will offer this delivery to the highest-ranked driver.',
    candidateCount: 2,
    candidates: ELIGIBLE,
  };

  async function openReassign() {
    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Reassign');
    await act(async () => { btn!.click(); });
    await tick();
  }

  it('renders the server message and candidates in the API order, without re-sorting', async () => {
    stubFetch(['deliveries.assign'], { '/eligible-drivers': ELIGIBLE, '/excluded-drivers': [], '/auto-assign-preview': PREVIEW });
    await mount();
    await openReassign();
    expect(requested.some((u) => u.endsWith('/api/admin/deliveries/delivery_1/auto-assign-preview'))).toBe(true);
    const panel = document.body.querySelector('[data-testid="auto-assign-preview"]')!;
    expect(panel.textContent).toContain('Automatic dispatch will offer this delivery to the highest-ranked driver.');
    expect(panel.textContent).toContain('2 candidates');
    const items = Array.from(panel.querySelectorAll('li')).map((li) => li.textContent);
    expect(items).toEqual(['Ana Pop · 2 live jobs', 'Zed Cho · 0 live jobs']); // API order, not fewest-jobs order
  });

  it('shows the server message and an explicit empty line when there are no candidates', async () => {
    stubFetch(['deliveries.assign'], {
      '/eligible-drivers': [],
      '/excluded-drivers': [],
      '/auto-assign-preview': { implemented: true, message: 'No eligible driver is online for this district right now.', candidateCount: 0, candidates: [] },
    });
    await mount();
    await openReassign();
    const panel = document.body.querySelector('[data-testid="auto-assign-preview"]')!;
    expect(panel.textContent).toContain('No eligible driver is online for this district right now.');
    expect(panel.textContent).toContain('No candidates');
  });

  it('a failed preview shows its error and the assign flow still works', async () => {
    stubFetch(['deliveries.assign'], { '/eligible-drivers': ELIGIBLE, '/excluded-drivers': [] });
    await mount();
    await openReassign();
    const panel = document.body.querySelector('[data-testid="auto-assign-preview"]')!;
    expect(panel.textContent).toMatch(/unexpected response|Could not load/);
    expect(document.body.textContent).toContain('Select a driver');
  });

  it('without deliveries.assign the preview is never requested', async () => {
    stubFetch(['deliveries.read'], { '/auto-assign-preview': PREVIEW });
    await mount();
    expect(requested.some((u) => u.includes('auto-assign-preview'))).toBe(false);
    expect(document.body.textContent).not.toContain('Automatic dispatch preview');
  });
});

/**
 * MDF-1844: cancelling a delivery does not release the customer's payment
 * hold. The screen says what the API says about it, on every visit.
 */
describe('DispatchDetailPage - money still held after a cancelled delivery (MDF-1844)', () => {
  const cancelled = { ...DELIVERY, status: 'CANCELLED', statusLabel: 'Cancelled', orderId: 'order_9' };

  async function visit(fields: Record<string, unknown>) {
    stubFetch(['deliveries.read'], { '/api/admin/deliveries/delivery_1': { ...cancelled, ...fields } });
    await mount();
    return document.body.textContent ?? '';
  }

  it('warns that the money is held and links to the order that releases it', async () => {
    const text = await visit({ fundsStillHeld: true });
    expect(text).toContain('money is still held');
    expect(document.querySelector('a[href="/dashboard/orders/order_9"]')).not.toBeNull();
  });

  it.each([{ fundsStillHeld: false }, {}])('says nothing about held money when the API does not (%o)', async (fields) => {
    expect(await visit(fields)).not.toContain('money is still held');
  });
});
