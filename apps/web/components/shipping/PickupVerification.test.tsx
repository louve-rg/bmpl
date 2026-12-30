// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { PickupVerification } from './PickupVerification';
import type { ShipmentView } from '../../lib/shipping';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function text(...legs: Array<Record<string, unknown>>) {
  const el = document.createElement('div');
  const root = createRoot(el);
  act(() => root.render(<PickupVerification shipment={{ legs } as unknown as ShipmentView} />));
  const out = el.textContent ?? '';
  act(() => root.unmount());
  return out;
}

const leg = (status: string, legStatus: string, verifiedAt: string | null = null) => ({
  status: legStatus,
  pickupVerification: { status, verifiedAt },
});

describe('PickupVerification', () => {
  it('shows nothing when the API sends no field, or the sender hands nothing over', () => {
    expect(text({ status: 'READY' })).toBe('');
    expect(text({ status: 'READY', pickupVerification: null })).toBe('');
  });

  it('says verified, with the time, only for VERIFIED', () => {
    const out = text({ status: 'X', pickupVerification: null }, leg('VERIFIED', 'IN_PROGRESS', '2026-12-29T15:00:00.000Z'));
    expect(out).toContain('Collection verified');
    expect(out).toContain('2026');
  });

  it('names a staff override as such', () => {
    expect(text(leg('OVERRIDDEN', 'COMPLETED'))).toContain('confirmed by BML staff');
  });

  it('before collection says it has not been verified yet', () => {
    expect(text(leg('PENDING', 'READY'))).toContain('Not verified yet');
  });

  it.each(['IN_PROGRESS', 'COMPLETED'])('collected (%s) without a code check is neither verified nor uncollected', (s) => {
    const out = text(leg('PENDING', s));
    expect(out).toContain('Collected, but no pickup code was checked');
    expect(out).not.toContain('Collection verified');
    expect(out).not.toContain('Not verified yet');
  });

  it('sends a failed check to support', () => {
    expect(text(leg('FAILED', 'EXCEPTION'))).toContain('contact support');
  });

  it('says nothing about a cancelled leg that was never verified', () => {
    expect(text(leg('PENDING', 'CANCELLED'))).toBe('');
  });
});
