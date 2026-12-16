// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubHoursStatus } from './shipping';
import { hubHoursSummary } from './shipping';
import { FOREGROUND_REFETCH_GAP_MS, MAX_SHOWN_AGE_MS, resetHubHoursRefetchThrottle, STALE_REFETCH_GAP_MS, useLiveHubHours, useLiveHubHoursById } from './use-live-hub-hours';

// MDF-1783: out-of-date hours re-read themselves; nobody has to refresh by hand. jsdom, not a device.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = '2026-12-16T15:00:00.000Z'; // 09:00 in Belize
const snap = (at: string): HubHoursStatus =>
  ({ hubId: 'h1', at, configured: true, isOpen: true, openTime: '08:00', closeTime: '17:30', isException: false, reason: null, nextOpen: null }) as HubHoursStatus;

let host: HTMLDivElement;
let root: Root;
let shown: { hours: HubHoursStatus | null; stale: boolean; selfUpdating: boolean } | null = null;

function Probe({ hours, refetch }: { hours: HubHoursStatus | null; refetch?: () => unknown }) {
  shown = useLiveHubHours(hours, refetch);
  return <p>{shown.stale ? 'STALE' : 'FRESH'}</p>;
}
const mount = (hours: HubHoursStatus | null, refetch?: () => unknown) => act(() => root.render(<Probe hours={hours} refetch={refetch} />));
const later = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const text = () => host.textContent;
/** One tick at a time, so React renders between them as it would in a browser. */
const ticks = (ms: number) => { for (let t = 0; t < ms; t += 30_000) later(30_000); };
function visibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(AT));
  resetHubHoursRefetchThrottle();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  shown = null;
  visibility('visible');
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('out-of-date hours re-read themselves', () => {
  it('a snapshot that is already old on arrival triggers one re-read, and the label stays neutral meanwhile', () => {
    const refetch = vi.fn();
    mount(snap('2026-12-16T14:50:00.000Z'), refetch); // served 10 minutes ago by the device clock
    expect(text()).toBe('STALE');
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('fresh hours are not re-read before they reach the age limit', () => {
    const refetch = vi.fn();
    mount(snap(AT), refetch);
    later(MAX_SHOWN_AGE_MS - 30_000);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('when the Belize day rolls over while the screen sits open, it re-reads without being asked', () => {
    const refetch = vi.fn();
    mount(snap(AT), refetch);
    expect(refetch).not.toHaveBeenCalled();
    later(16 * 3_600_000); // 01:00 the next Belize day
    expect(text()).toBe('STALE');
    expect(refetch).toHaveBeenCalled();
  });

  it('keeps asking while still stale, but no more often than the gap, and stops once fresh data arrives', () => {
    const refetch = vi.fn();
    const old = snap('2026-12-16T14:50:00.000Z');
    mount(old, refetch);
    expect(refetch).toHaveBeenCalledTimes(1);
    later(30_000); // one tick, inside the gap
    expect(refetch).toHaveBeenCalledTimes(1);
    later(STALE_REFETCH_GAP_MS); // past the gap
    expect(refetch).toHaveBeenCalledTimes(2);
    mount(snap(new Date(Date.now()).toISOString()), refetch); // the answer comes back fresh
    expect(text()).toBe('FRESH');
    later(MAX_SHOWN_AGE_MS - 30_000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('with no loader to call, nothing is re-read and the label still goes neutral (the detector alone)', () => {
    mount(snap('2026-12-16T14:50:00.000Z'));
    expect(text()).toBe('STALE');
    expect(shown?.selfUpdating).toBe(false);
  });

  it('a loader that is a new function every render cannot cause a request loop', () => {
    const calls = vi.fn();
    const old = snap('2026-12-16T14:50:00.000Z');
    mount(old, () => calls());
    mount(old, () => calls());
    mount(old, () => calls());
    expect(calls).toHaveBeenCalledTimes(1);
  });
});

describe('coming back to the screen re-reads the hours', () => {
  it('a tab becoming visible re-reads even when the hours looked fine', () => {
    const refetch = vi.fn();
    mount(snap(AT), refetch);
    visibility('hidden');
    expect(refetch).not.toHaveBeenCalled(); // hiding costs nothing
    later(FOREGROUND_REFETCH_GAP_MS + 1);
    visibility('visible');
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('flicking back and forth does not hammer the server', () => {
    const refetch = vi.fn();
    mount(snap(AT), refetch);
    later(FOREGROUND_REFETCH_GAP_MS + 1);
    visibility('visible');
    visibility('hidden');
    visibility('visible');
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('window focus re-reads too, and unmounting stops listening', () => {
    const refetch = vi.fn();
    mount(snap(AT), refetch);
    later(FOREGROUND_REFETCH_GAP_MS + 1);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(refetch).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    root = createRoot(host);
    later(FOREGROUND_REFETCH_GAP_MS + 1);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

});

describe('hours on a screen left open have a maximum age', () => {
  it('re-reads once the data is that old, keeping the label meanwhile, and starts again from the new data', () => {
    const refetch = vi.fn();
    mount(snap(AT), refetch);
    later(MAX_SHOWN_AGE_MS);
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(text()).toBe('FRESH'); // ageing is not staleness: nothing flickers
    mount(snap(new Date(Date.now()).toISOString()), refetch);
    later(MAX_SHOWN_AGE_MS - 30_000);
    expect(refetch).toHaveBeenCalledTimes(1);
    later(30_000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('asks nothing while the tab is hidden', () => {
    const refetch = vi.fn();
    mount(snap(AT), refetch);
    visibility('hidden');
    later(3 * MAX_SHOWN_AGE_MS);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('a re-read that keeps failing is retried every five minutes, not every minute', () => {
    const refetch = vi.fn(); // the data never changes: every attempt fails
    mount(snap(AT), refetch);
    later(MAX_SHOWN_AGE_MS);
    expect(refetch).toHaveBeenCalledTimes(1);
    later(MAX_SHOWN_AGE_MS - 30_000);
    expect(refetch).toHaveBeenCalledTimes(1);
    later(30_000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('rows sharing one loader make one request per period while it fails', () => {
    const refetch = vi.fn();
    act(() => root.render(<><Probe hours={snap(AT)} refetch={refetch} /><Probe hours={snap(AT)} refetch={refetch} /></>));
    ticks(2 * MAX_SHOWN_AGE_MS - 30_000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('a screen left mounted behind another cannot starve its re-reads', () => {
    const list = vi.fn();
    const detail = vi.fn();
    act(() => root.render(<><Probe hours={snap(AT)} refetch={list} /><Probe hours={snap(AT)} refetch={detail} /></>));
    ticks(MAX_SHOWN_AGE_MS + STALE_REFETCH_GAP_MS);
    expect(list).toHaveBeenCalledTimes(1);
    expect(detail).toHaveBeenCalledTimes(1);
  });

  it('covers a list of terminals with one request', () => {
    const refetch = vi.fn();
    const hubs = [{ id: 'a', hours: snap(AT) }, { id: 'b', hours: snap(AT) }];
    function List() {
      useLiveHubHoursById(hubs, refetch);
      return null;
    }
    act(() => root.render(<List />));
    later(MAX_SHOWN_AGE_MS - 30_000);
    expect(refetch).not.toHaveBeenCalled();
    later(30_000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

describe('a terminal with no schedule yet is still watched (MDF-1830)', () => {
  const unscheduled = () => ({ ...snap(AT), configured: false });

  it('is re-read at the age limit, so a first schedule arrives on an open screen', () => {
    const refetch = vi.fn();
    mount(unscheduled(), refetch);
    ticks(MAX_SHOWN_AGE_MS - 30_000);
    expect(refetch).not.toHaveBeenCalled();
    ticks(30_000);
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(text()).toBe('FRESH'); // nothing is shown as out of date: there was nothing to show
    mount(snap(new Date(Date.now()).toISOString()), refetch);
    expect(hubHoursSummary(shown!.hours, shown!.stale, true)?.text).toMatch(/^Open now/);
  });

  it('is re-read on coming back to the screen', () => {
    const refetch = vi.fn();
    mount(unscheduled(), refetch);
    later(FOREGROUND_REFETCH_GAP_MS + 1);
    visibility('visible');
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('a list made only of such terminals is re-read too', () => {
    const refetch = vi.fn();
    const hubs = [{ id: 'a', hours: unscheduled() }];
    function List() {
      useLiveHubHoursById(hubs, refetch);
      return null;
    }
    act(() => root.render(<List />));
    ticks(MAX_SHOWN_AGE_MS);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('a row with no terminal at all gets no timer and asks nothing', () => {
    const refetch = vi.fn();
    mount(null, refetch);
    expect(vi.getTimerCount()).toBe(0);
    visibility('visible');
    ticks(2 * MAX_SHOWN_AGE_MS);
    expect(refetch).not.toHaveBeenCalled();
  });
});

describe('the words', () => {
  it('say "updating" when the screen is re-reading, and still "refresh to update" when nothing will', () => {
    const h = snap(AT);
    expect(hubHoursSummary(h, true, true)?.text).toBe('Hours may be out of date · updating');
    expect(hubHoursSummary(h, true)?.text).toBe('Hours may be out of date · refresh to update');
    expect(hubHoursSummary(h, false, true)?.text).toMatch(/^Open now/);
  });
});
