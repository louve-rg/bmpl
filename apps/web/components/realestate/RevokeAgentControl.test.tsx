// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ListingAssignment, ManagedProperty } from '../../lib/realestate';
import { RevokeAgentControl, canRevoke, revokedMessage } from './RevokeAgentControl';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const asn = (status: ListingAssignment['status']): ListingAssignment => ({
  id: 'as1',
  status,
  agent: { id: 'ag1', displayName: 'Ana Agent', slug: 'ana' },
  assignedAt: '2026-11-01T00:00:00Z',
  acceptedAt: null,
  endedAt: null,
});
const listing = (extra: Partial<ManagedProperty> = {}) => ({ id: 'l1', ...extra }) as ManagedProperty;

function setup(assignment: ListingAssignment, revoke: (id: string, reason?: string) => Promise<ManagedProperty>) {
  const reload = vi.fn(async () => {});
  const onChanged = vi.fn();
  const onDone = vi.fn();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<RevokeAgentControl assignment={assignment} revoke={revoke} reload={reload} onChanged={onChanged} onDone={onDone} />);
  });
  return { reload, onChanged, onDone };
}
const click = (label: string) => {
  const b = Array.from(host!.querySelectorAll('button')).find((x) => x.textContent === label)!;
  act(() => b.click());
};
const flush = () => act(async () => {});

describe('RevokeAgentControl', () => {
  it('only PENDING and ACCEPTED assignments can be revoked', () => {
    expect(canRevoke({ status: 'PENDING' })).toBe(true);
    expect(canRevoke({ status: 'ACCEPTED' })).toBe(true);
    expect(canRevoke({ status: 'ENDED' })).toBe(false);
    expect(canRevoke({ status: 'DECLINED' })).toBe(false);
    setup(asn('ENDED'), vi.fn());
    expect(host!.querySelector('button')).toBeNull();
  });

  it('asks first, calls nothing until confirmed, then re-renders from the response', async () => {
    const updated = listing({ openViewingCount: 2, openEnquiryCount: 1 });
    const revoke = vi.fn(async () => updated);
    const { onChanged, onDone, reload } = setup(asn('ACCEPTED'), revoke);
    click('Remove agent');
    expect(host!.textContent).toContain('Remove Ana Agent from this listing? They lose access to the listing right away.');
    expect(host!.textContent).toContain('They can still read, but not send in, threads they’re already in.');
    expect(host!.textContent).not.toContain('access immediately');
    expect(revoke).not.toHaveBeenCalled();
    click('Remove agent');
    await flush();
    expect(revoke).toHaveBeenCalledWith('as1', undefined);
    expect(onChanged).toHaveBeenCalledWith(updated);
    expect(onDone).toHaveBeenCalledWith(
      'Agent removed. You now handle this listing. 2 viewing requests and 1 open enquiry are in your inbox.',
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it('keeping the agent cancels without a call', () => {
    const revoke = vi.fn();
    setup(asn('ACCEPTED'), revoke);
    click('Remove agent');
    click('Keep agent');
    expect(revoke).not.toHaveBeenCalled();
    expect(host!.textContent).not.toContain('lose access');
  });

  it.each([
    ['Listing not found.'],
    ['Only the listing owner can revoke an agent.'],
    ['Assignment not found.'],
    ['This assignment has already ended.'],
  ])('renders the server message verbatim: %s', async (message) => {
    const revoke = vi.fn(async () => {
      throw Object.assign(new Error(message), { message, status: 400 });
    });
    const { onChanged, reload } = setup(asn('ACCEPTED'), revoke);
    click('Remove agent');
    click('Remove agent');
    await flush();
    expect(host!.textContent).toContain(message);
    expect(onChanged).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(message === 'This assignment has already ended.' ? 1 : 0);
  });

  it('without counts it does not invent them', () => {
    expect(revokedMessage({})).toBe('Agent removed. You now handle this listing.');
  });
});
