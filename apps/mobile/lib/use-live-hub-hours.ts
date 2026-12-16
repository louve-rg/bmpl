import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { liveHubHours, type HubHoursStatusView } from '@bmpl/shared';

/** How often a shown open/closed label is re-read against the clock. */
const TICK_MS = 30_000;

/** Between automatic re-reads while the data stays out of date (a wrong device clock can keep it so: bounded, not a loop). */
export const STALE_REFETCH_GAP_MS = 60_000;
/** Between re-reads when the person comes back to the screen. */
export const FOREGROUND_REFETCH_GAP_MS = 15_000;

/**
 * MDF-1829: the oldest data a screen left in front keeps showing. Past this the hours are read again, so a change made
 * at the terminal (an edit, a same-day closure) arrives with no action. Only while the screen is visible.
 */
export const MAX_SHOWN_AGE_MS = 5 * 60_000;
/**
 * While an age-driven re-read keeps failing, the data stays old: it is retried this often, not at the 60s stale gap,
 * so open screens do not press a failing server. So the cadence is five minutes whether the read succeeds or fails.
 */
const AGED_RETRY_GAP_MS = MAX_SHOWN_AGE_MS;
/** Per loader: rows sharing one make one request a period, and another screen's loader cannot use up this one's turn. */
const agedAskedAt = new WeakMap<() => unknown, number>();

let lastRefetchAt = 0;
/** Test seam: forget when hours were last re-read. */
export function resetHubHoursRefetchThrottle(): void {
  lastRefetchAt = 0;
}
/**
 * Re-read the hours unless they were re-read within `gapMs`. One clock for the whole page on purpose: every row of a
 * list asks, one request goes out, and a `refetch` that is not memoised cannot turn into a request loop.
 */
function runRefetch(refetch: () => unknown, gapMs: number): boolean {
  const now = Date.now();
  if (lastRefetchAt && now - lastRefetchAt < gapMs) return false;
  lastRefetchAt = now;
  void refetch();
  return true;
}

/**
 * MDF-1783: the staleness DETECTOR is the trigger; this is what resolves it. When the shown hours are out of date,
 * and whenever the app returns to the foreground, read them again through `refetch` (the screen's own loader).
 * While that is pending or fails, the label stays neutral rather than guessing.
 */
function useRefetchTriggers(live: boolean, stale: boolean, aged: boolean, tick: number, refetch: (() => unknown) | undefined) {
  const latest = useRef(refetch);
  latest.current = refetch;
  const on = !!refetch;
  /** This screen's own last age-driven ask: holds the cadence even for a loader that is a new function each render. */
  const askedAt = useRef(0);
  useEffect(() => {
    const load = latest.current;
    if (!live || !load) return;
    if (stale) {
      runRefetch(load, STALE_REFETCH_GAP_MS);
      return;
    }
    if (!aged || AppState.currentState !== 'active') return;
    const now = Date.now();
    if (now - Math.max(askedAt.current, agedAskedAt.get(load) ?? 0) < AGED_RETRY_GAP_MS) return;
    if (runRefetch(load, STALE_REFETCH_GAP_MS)) {
      askedAt.current = now;
      agedAskedAt.set(load, now);
    }
  }, [live, stale, aged, tick, on]);
  useEffect(() => {
    if (!live || !on) return undefined;
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active' && latest.current) runRefetch(latest.current, FOREGROUND_REFETCH_GAP_MS);
    });
    return () => sub.remove();
  }, [live, on]);
}

/**
 * MDF-1776: an opening-hours label that stays true while the screen stays open.
 * The server's snapshot is "open or closed at `at`"; this re-interprets it as
 * time passes (see `liveHubHours` in @bmpl/shared). Elapsed time is measured on
 * this device's own clock from the moment the snapshot arrived, so the device's
 * clock or timezone being wrong cannot shift the result. `stale` means the
 * Belize day has changed: show a neutral state until the data is read again.
 */
export function useLiveHubHours<T extends HubHoursStatusView>(
  hours: T | null | undefined,
  /** The screen's own loader (MDF-1783). With it, out-of-date hours re-read themselves; without it they stay neutral. */
  refetch?: () => unknown,
): { hours: T | null; stale: boolean; selfUpdating: boolean } {
  const arrived = useRef<{ at: string; t: number; age: number } | null>(null);
  // `age` is the device clock against the server's `at` at the moment this screen first saw the snapshot. It is
  // a STALENESS DETECTOR only (see liveHubHours): old data, a remount from cache, or a wrong device clock make it
  // fall outside the plausible range and the label goes neutral. It never decides open or closed.
  if (hours && arrived.current?.at !== hours.at) arrived.current = { at: hours.at, t: Date.now(), age: Date.now() - Date.parse(hours.at) };
  const [tick, setTick] = useState(0);
  // MDF-1830: any terminal snapshot is watched, scheduled or not, so a first schedule arrives on an open screen.
  // A row with no terminal has no snapshot, and so no timer.
  const watched = !!hours;
  useEffect(() => {
    if (!watched) return undefined;
    const id = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(id);
  }, [watched, hours?.at]);
  const r = hours ? liveHubHours(hours, Date.now() - (arrived.current?.t ?? Date.now()), arrived.current?.age ?? 0) : null;
  const aged = !!arrived.current && Date.now() - arrived.current.t >= MAX_SHOWN_AGE_MS;
  useRefetchTriggers(watched, !!r?.stale, aged, tick, refetch);
  if (!hours || !r) return { hours: null, stale: false, selfUpdating: !!refetch };
  return { hours: r.hours as T, stale: r.stale, selfUpdating: !!refetch };
}
