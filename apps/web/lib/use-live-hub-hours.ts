import { useEffect, useRef, useState } from 'react';
import { liveHubHours, type HubHoursStatusView } from '@bmpl/shared';

/** How often a shown open/closed label is re-read against the clock. */
const TICK_MS = 30_000;

/**
 * MDF-1776: an opening-hours label that stays true while the screen stays open.
 * The server's snapshot is "open or closed at `at`"; this re-interprets it as
 * time passes (see `liveHubHours` in @bmpl/shared). Elapsed time is measured on
 * this device's own clock from the moment the snapshot arrived, so the device's
 * clock or timezone being wrong cannot shift the result. `stale` means the
 * Belize day has changed: show a neutral state until the data is read again.
 */
export function useLiveHubHours<T extends HubHoursStatusView>(hours: T | null | undefined): { hours: T | null; stale: boolean } {
  const arrived = useRef<{ at: string; t: number; age: number } | null>(null);
  // `age` is the device clock against the server's `at` at the moment this screen first saw the snapshot. It is
  // a STALENESS DETECTOR only (see liveHubHours): old data, a remount from cache, or a wrong device clock make it
  // fall outside the plausible range and the label goes neutral. It never decides open or closed.
  if (hours && arrived.current?.at !== hours.at) arrived.current = { at: hours.at, t: Date.now(), age: Date.now() - Date.parse(hours.at) };
  const [, setTick] = useState(0);
  const live = !!hours?.configured;
  useEffect(() => {
    if (!live) return undefined;
    const id = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(id);
  }, [live, hours?.at]);
  if (!hours) return { hours: null, stale: false };
  const r = liveHubHours(hours, Date.now() - (arrived.current?.t ?? Date.now()), arrived.current?.age ?? 0);
  return { hours: r.hours as T, stale: r.stale };
}

/**
 * The same, for a LIST of hubs shown at once (a terminal picker), where one hook
 * call per row is not possible. Returns a lookup by hub id.
 */
export function useLiveHubHoursById<T extends { id: string; hours: HubHoursStatusView | null }>(
  hubs: readonly T[],
): (id: string | undefined) => { hours: HubHoursStatusView | null; stale: boolean } {
  const arrived = useRef(new Map<string, { at: string; t: number; age: number }>());
  const [, setTick] = useState(0);
  for (const h of hubs) {
    if (h.hours && arrived.current.get(h.id)?.at !== h.hours.at) {
      arrived.current.set(h.id, { at: h.hours.at, t: Date.now(), age: Date.now() - Date.parse(h.hours.at) });
    }
  }
  const live = hubs.some((h) => h.hours?.configured);
  useEffect(() => {
    if (!live) return undefined;
    const id = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(id);
  }, [live]);
  return (id) => {
    const h = hubs.find((x) => x.id === id);
    if (!h?.hours) return { hours: null, stale: false };
    const a = arrived.current.get(h.id);
    return liveHubHours(h.hours, Date.now() - (a?.t ?? Date.now()), a?.age ?? 0);
  };
}
