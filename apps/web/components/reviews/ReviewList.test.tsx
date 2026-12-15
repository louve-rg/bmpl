// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Review, ReviewListResponse } from '../../lib/reviews';

// react-dom's act() checks this flag; see StorefrontView.test.tsx / ApplyForm.test.tsx
// for the same convention (no @testing-library/react dependency in this repo).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiGet = vi.fn();
const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
}));

const { ReviewList } = await import('./ReviewList');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  apiGet.mockReset();
  apiPost.mockReset();
});

function baseReview(overrides: Partial<Review> = {}): Review {
  return {
    id: 'r1',
    subjectType: 'PRODUCT',
    subjectId: 'p1',
    rating: 2,
    title: 'Not great',
    body: 'Arrived late and damaged.',
    status: 'PUBLISHED',
    verifiedPurchase: true,
    helpfulCount: 0,
    votedHelpful: false,
    variantName: null,
    sku: null,
    media: [],
    response: null,
    reviewer: { name: 'A. Customer', initials: 'AC', avatarUrl: null },
    isMine: false,
    createdAt: new Date().toISOString(),
    editedAt: null,
    ...overrides,
  };
}

function listResponse(reviews: Review[]): ReviewListResponse {
  return {
    aggregate: { average: 2, count: reviews.length, distribution: { '1': 0, '2': 1, '3': 0, '4': 0, '5': 0 } },
    total: reviews.length,
    page: 1,
    pageSize: 10,
    reviews,
  };
}

async function mount(props: { canRespond?: boolean }) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<ReviewList subjectType="PRODUCT" subjectId="p1" canRespond={props.canRespond} />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

function findButton(root: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent === text);
  if (!btn) throw new Error(`no button "${text}"`);
  return btn as HTMLButtonElement;
}

async function setTextarea(root: HTMLElement, value: string) {
  const el = root.querySelector('textarea') as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('ReviewList — vendor response control (MDF-530)', () => {
  it('shows no respond control on a public list (canRespond omitted)', async () => {
    apiGet.mockResolvedValue(listResponse([baseReview()]));
    const el = await mount({});

    expect(el.textContent).toContain('Arrived late and damaged.');
    expect(Array.from(el.querySelectorAll('button')).some((b) => b.textContent === 'Respond')).toBe(false);
  });

  it('lets a vendor respond to a review with no existing response, via POST /vendor/reviews/:id/response', async () => {
    apiGet.mockResolvedValue(listResponse([baseReview()]));
    const responded = baseReview({ response: { body: 'Sorry about that — please contact us.', createdAt: new Date().toISOString(), editedAt: null } });
    apiPost.mockResolvedValue(responded);
    const el = await mount({ canRespond: true });

    const respondBtn = findButton(el, 'Respond');
    await act(async () => {
      respondBtn.click();
    });
    await setTextarea(el, 'Sorry about that — please contact us.');

    const submitBtn = findButton(el, 'Submit response');
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiPost).toHaveBeenCalledWith('/vendor/reviews/r1/response', { body: 'Sorry about that — please contact us.' });
    expect(el.textContent).toContain('Response from the seller');
    expect(el.textContent).toContain('Sorry about that — please contact us.');
    expect(Array.from(el.querySelectorAll('button')).some((b) => b.textContent === 'Edit response')).toBe(true);
  });

  it('lets a vendor edit an existing response, pre-filling the current text', async () => {
    const existing = baseReview({ response: { body: 'Original reply.', createdAt: new Date().toISOString(), editedAt: null } });
    apiGet.mockResolvedValue(listResponse([existing]));
    const edited = baseReview({ response: { body: 'Updated reply.', createdAt: existing.response!.createdAt, editedAt: new Date().toISOString() } });
    apiPost.mockResolvedValue(edited);
    const el = await mount({ canRespond: true });

    const editBtn = findButton(el, 'Edit response');
    await act(async () => {
      editBtn.click();
    });

    const textarea = el.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Original reply.');

    await setTextarea(el, 'Updated reply.');
    const submitBtn = findButton(el, 'Submit response');
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiPost).toHaveBeenCalledWith('/vendor/reviews/r1/response', { body: 'Updated reply.' });
    expect(el.textContent).toContain('Updated reply.');
    expect(el.textContent).not.toContain('Original reply.');
  });
});
