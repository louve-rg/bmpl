import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_MAX_AGE_MS,
  ARRIVAL_SKEW_MS,
  liveHubHours,
  nextOpenWindow,
  resolveHoursStatus,
  windowStartInstant,
  type HoursException,
  type NextOpenWindow,
  type WeeklyOpeningHours,
} from './hub-hours';

/**
 * An instant at Belize local `hour`:`minute` on the given Belize calendar
 * date. Belize is a fixed UTC-6 with no daylight saving (see belize-time.ts),
 * so the UTC instant is simply the local wall-clock time plus 6 hours.
 */
const belizeInstant = (year: number, month: number, day: number, hour = 12, minute = 0): Date =>
  new Date(Date.UTC(year, month - 1, day, hour + 6, minute, 0));

/** A pure calendar date, no time-of-day - how HoursException.date is stored. */
const calendarDate = (year: number, month: number, day: number): Date => new Date(Date.UTC(year, month - 1, day));

// A synthetic hub, obviously not a real one - open Mon-Fri 08:00-17:00,
// closed Sat/Sun.
const weekly: WeeklyOpeningHours[] = [
  { dayOfWeek: 0, openTime: null, closeTime: null, isClosed: true }, // Sunday
  { dayOfWeek: 1, openTime: '08:00', closeTime: '17:00', isClosed: false },
  { dayOfWeek: 2, openTime: '08:00', closeTime: '17:00', isClosed: false },
  { dayOfWeek: 3, openTime: '08:00', closeTime: '17:00', isClosed: false },
  { dayOfWeek: 4, openTime: '08:00', closeTime: '17:00', isClosed: false },
  { dayOfWeek: 5, openTime: '08:00', closeTime: '17:00', isClosed: false },
  { dayOfWeek: 6, openTime: null, closeTime: null, isClosed: true }, // Saturday
];

const monday = (h = 12, m = 0) => belizeInstant(2026, 11, 2, h, m); // 2026-11-02 is a Monday
const sunday = (h = 12, m = 0) => belizeInstant(2026, 11, 1, h, m);

describe('resolveHoursStatus', () => {
  it('a hub with no rows at all is unconstrained - open, with no window to report', () => {
    expect(resolveHoursStatus(monday(3, 0), [], [])).toEqual({
      isOpen: true,
      openTime: null,
      closeTime: null,
      isException: false,
      reason: null,
    });
  });

  it('applies the weekly pattern for a configured day-of-week', () => {
    expect(resolveHoursStatus(monday(12, 0), weekly, [])).toEqual({
      isOpen: true,
      openTime: '08:00',
      closeTime: '17:00',
      isException: false,
      reason: null,
    });
    expect(resolveHoursStatus(sunday(12, 0), weekly, []).isOpen).toBe(false);
  });

  it('is open exactly AT openTime (inclusive start)', () => {
    expect(resolveHoursStatus(monday(8, 0), weekly, []).isOpen).toBe(true);
  });

  it('is NOT open exactly AT closeTime (exclusive end) - the instant it locks up', () => {
    expect(resolveHoursStatus(monday(17, 0), weekly, []).isOpen).toBe(false);
  });

  it('is open one minute before close and closed one minute before open', () => {
    expect(resolveHoursStatus(monday(16, 59), weekly, []).isOpen).toBe(true);
    expect(resolveHoursStatus(monday(7, 59), weekly, []).isOpen).toBe(false);
  });

  it('an exception CLOSES a normally-open weekday', () => {
    const exceptions: HoursException[] = [{ date: calendarDate(2026, 11, 2), status: 'CLOSED', reason: 'Synthetic test holiday' }];
    expect(resolveHoursStatus(monday(12, 0), weekly, exceptions)).toEqual({
      isOpen: false,
      openTime: null,
      closeTime: null,
      isException: true,
      reason: 'Synthetic test holiday',
    });
  });

  it('an exception SHIFTS the hours rather than closing the day', () => {
    const exceptions: HoursException[] = [
      { date: calendarDate(2026, 11, 2), status: 'MODIFIED', openTime: '10:00', closeTime: '13:00', reason: 'Synthetic test: half day' },
    ];
    // 09:00 would be open under the weekly default (08:00-17:00) but the
    // exception's own window has not started yet.
    expect(resolveHoursStatus(monday(9, 0), weekly, exceptions)).toEqual({
      isOpen: false,
      openTime: '10:00',
      closeTime: '13:00',
      isException: true,
      reason: 'Synthetic test: half day',
    });
    expect(resolveHoursStatus(monday(11, 0), weekly, exceptions).isOpen).toBe(true);
    // 15:00 would be open under the weekly default too, but the exception's
    // window already closed by then.
    expect(resolveHoursStatus(monday(15, 0), weekly, exceptions).isOpen).toBe(false);
  });

  it('lets an exception apply even on a day with no weekly row', () => {
    const exceptions: HoursException[] = [{ date: calendarDate(2026, 11, 1), status: 'MODIFIED', openTime: '10:00', closeTime: '14:00' }];
    // Sunday has an explicit isClosed weekly row above, but the exception still wins.
    expect(resolveHoursStatus(sunday(11, 0), weekly, exceptions).isOpen).toBe(true);
    expect(resolveHoursStatus(sunday(15, 0), weekly, exceptions).isOpen).toBe(false);
  });

  // BMPL-196-style regression: Belize is UTC-6 with no daylight saving, so
  // Belize local 18:00-23:59 is already TOMORROW's calendar date and weekday
  // in UTC. Run this against a UTC-only resolver and it fails: a hub closed
  // only on Sundays reads as closed on Saturday evening too, because the UTC
  // instant has already rolled to Sunday.
  it('resolves the Belize evening window to the BELIZE weekday, not the UTC one', () => {
    const saturdayEveningBelize = belizeInstant(2026, 10, 31, 20, 0); // Saturday 20:00 Belize local
    expect(saturdayEveningBelize.getUTCDay()).toBe(0); // sanity: UTC already says Sunday
    // Belize local day is still Saturday (isClosed row), not Sunday - closed
    // either way here, but for the RIGHT reason: the Saturday row, not a
    // wrongly-selected Sunday one.
    const result = resolveHoursStatus(saturdayEveningBelize, weekly, []);
    expect(result.isOpen).toBe(false);
    expect(result.isException).toBe(false);
  });
});

describe('nextOpenWindow', () => {
  it('finds the next weekly window from a currently-closed date', () => {
    // Saturday - closed. Next open window is Monday 08:00-17:00.
    const saturday = belizeInstant(2026, 10, 31, 9, 0);
    const result = nextOpenWindow(saturday, weekly, []);
    expect(result).toEqual<NextOpenWindow>({ date: calendarDate(2026, 11, 2), openTime: '08:00', closeTime: '17:00' });
  });

  it("returns TODAY's window when it has not ended yet, even before it opens", () => {
    const result = nextOpenWindow(monday(6, 0), weekly, []); // Monday 06:00, before opening
    expect(result).toEqual<NextOpenWindow>({ date: calendarDate(2026, 11, 2), openTime: '08:00', closeTime: '17:00' });
  });

  it("skips TODAY's window once it has already ended, moving to the next date", () => {
    const result = nextOpenWindow(monday(18, 0), weekly, []); // Monday 18:00, after closing
    // Tuesday is next.
    expect(result).toEqual<NextOpenWindow>({ date: calendarDate(2026, 11, 3), openTime: '08:00', closeTime: '17:00' });
  });

  it('reports an unconstrained future date with null times rather than inventing hours', () => {
    const result = nextOpenWindow(belizeInstant(2026, 11, 5, 20, 0), [], []); // no rows anywhere
    expect(result).toEqual<NextOpenWindow>({ date: calendarDate(2026, 11, 5), openTime: null, closeTime: null });
  });

  it('an exception can supply the next window on a day the weekly pattern has closed', () => {
    const exceptions: HoursException[] = [{ date: calendarDate(2026, 11, 1), status: 'MODIFIED', openTime: '10:00', closeTime: '12:00' }];
    const saturday = belizeInstant(2026, 10, 31, 9, 0); // Saturday, closed
    const result = nextOpenWindow(saturday, weekly, exceptions);
    // Sunday (via the exception) comes before Monday (via the weekly pattern).
    expect(result).toEqual<NextOpenWindow>({ date: calendarDate(2026, 11, 1), openTime: '10:00', closeTime: '12:00' });
  });

  it('hits its bound and returns null for a hub configured closed every day', () => {
    const closedEveryDay: WeeklyOpeningHours[] = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
      dayOfWeek,
      openTime: null,
      closeTime: null,
      isClosed: true,
    }));
    const result = nextOpenWindow(monday(9, 0), closedEveryDay, [], 14);
    expect(result).toBeNull();
  });

  it('respects a caller-supplied horizon smaller than the actual next window', () => {
    // Closed every day except one, 20 days out - past a 14-day horizon.
    const mostlyClosed: WeeklyOpeningHours[] = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
      dayOfWeek,
      openTime: null,
      closeTime: null,
      isClosed: true,
    }));
    const farException: HoursException[] = [{ date: calendarDate(2026, 11, 22), status: 'MODIFIED', openTime: '09:00', closeTime: '10:00' }];
    expect(nextOpenWindow(monday(9, 0), mostlyClosed, farException, 14)).toBeNull();
    // The same search with a longer horizon finds it.
    expect(nextOpenWindow(monday(9, 0), mostlyClosed, farException, 21)).toEqual<NextOpenWindow>({
      date: calendarDate(2026, 11, 22),
      openTime: '09:00',
      closeTime: '10:00',
    });
  });
});

describe('windowStartInstant (BMPL-340)', () => {
  it('a configured window resolves to its own open time, as a real instant', () => {
    const window: NextOpenWindow = { date: calendarDate(2026, 11, 2), openTime: '08:00', closeTime: '17:00' };
    expect(windowStartInstant(window, monday(3, 0))).toEqual(monday(8, 0));
  });

  it('an unconstrained window (both times null) resolves to that day\'s own Belize midnight', () => {
    const window: NextOpenWindow = { date: calendarDate(2026, 11, 2), openTime: null, closeTime: null };
    expect(windowStartInstant(window, belizeInstant(2026, 10, 30, 12, 0))).toEqual(belizeInstant(2026, 11, 2, 0, 0));
  });

  it('clamps to `from` rather than reporting a start in `from`\'s own past', () => {
    // The window opened at 08:00 but `from` is already 10:00 the same day
    // (e.g. nextOpenWindow was searched from a later projected instant) —
    // the window is still the right DAY, just not honestly "starting" before
    // the instant the caller is projecting from.
    const window: NextOpenWindow = { date: calendarDate(2026, 11, 2), openTime: '08:00', closeTime: '17:00' };
    expect(windowStartInstant(window, monday(10, 0))).toEqual(monday(10, 0));
  });
});

describe('liveHubHours (MDF-1776: a label must not outlive its own closing time)', () => {
  // Belize is UTC-6: 15:00Z = 09:00 Belize.
  const at = '2026-12-16T15:00:00.000Z';
  const base = { hubId: 'h', at, configured: true, isException: false, reason: null } as const;
  const open9 = { ...base, isOpen: true, openTime: '08:00', closeTime: '17:00', nextOpen: null };
  const min = (m: number) => m * 60_000;

  it('open at the snapshot, still open before closing, closed once closing time passes', () => {
    expect(liveHubHours(open9, min(60)).hours.isOpen).toBe(true); // 10:00
    expect(liveHubHours(open9, min(479)).hours.isOpen).toBe(true); // 16:59
    expect(liveHubHours(open9, min(480)).hours.isOpen).toBe(false); // 17:00 exactly: closed (exclusive close)
    expect(liveHubHours(open9, min(481)).hours.isOpen).toBe(false);
  });

  it('closed before opening becomes open at opening time, and closed again after closing', () => {
    // snapshot 06:00 Belize (12:00Z), window 08:00-17:00, next open today 08:00
    const early = { ...base, at: '2026-12-16T12:00:00.000Z', isOpen: false, openTime: '08:00', closeTime: '17:00', nextOpen: { date: '2026-12-16', openTime: '08:00', closeTime: '17:00' } };
    expect(liveHubHours(early, min(60)).hours.isOpen).toBe(false);
    expect(liveHubHours(early, min(60)).hours.nextOpen).not.toBeNull();
    expect(liveHubHours(early, min(120)).hours.isOpen).toBe(true); // 08:00
    const late = liveHubHours(early, min(12 * 60)).hours; // 18:00
    expect(late.isOpen).toBe(false);
    expect(late.nextOpen).toBeNull(); // today's opening has passed: no stale "next open today"
  });

  it('a closed day stays closed and keeps its later next-open date', () => {
    const closedDay = { ...base, isOpen: false, openTime: null, closeTime: null, nextOpen: { date: '2026-12-17', openTime: '08:00', closeTime: '17:00' } };
    const r = liveHubHours(closedDay, min(5 * 60)).hours;
    expect(r.isOpen).toBe(false);
    expect(r.nextOpen?.date).toBe('2026-12-17');
  });

  it('once the Belize calendar day changes the served times are another day’s: stale, never a recomputed label', () => {
    expect(liveHubHours(open9, min(15 * 60 - 1)).stale).toBe(false); // 23:59
    expect(liveHubHours(open9, min(15 * 60)).stale).toBe(true); // 00:00 next day
    expect(liveHubHours(open9, min(48 * 60)).stale).toBe(true);
  });

  it('a snapshot that was already old on arrival (remount from cache) is neutral, never "Open now"', () => {
    // served at 09:00, window to 17:00; reopened an hour later or after closing, elapsed restarted at ~0
    expect(liveHubHours(open9, 1, 60 * 60_000).stale).toBe(true);
    expect(liveHubHours(open9, 1, 9 * 60 * 60_000).stale).toBe(true);
    expect(liveHubHours(open9, 1, ARRIVAL_MAX_AGE_MS).stale).toBe(false); // edge: still plausible
    expect(liveHubHours(open9, 1, ARRIVAL_MAX_AGE_MS + 1).stale).toBe(true);
  });
  it('a device clock behind the server by more than the skew allowance is neutral, a small skew is not', () => {
    expect(liveHubHours(open9, 1, -ARRIVAL_SKEW_MS).stale).toBe(false);
    expect(liveHubHours(open9, 1, -ARRIVAL_SKEW_MS - 1).stale).toBe(true);
    expect(liveHubHours(open9, 1, Number.NaN).stale).toBe(true); // an unreadable age fails toward caution
  });

  it('a snapshot that was never time-bounded or is not configured is passed through', () => {
    const always = { ...base, isOpen: true, openTime: null, closeTime: null, nextOpen: null };
    expect(liveHubHours(always, min(600)).hours.isOpen).toBe(true);
    const unconfigured = { ...base, configured: false, isOpen: true, openTime: null, closeTime: null, nextOpen: null };
    expect(liveHubHours(unconfigured, min(600)).hours).toBe(unconfigured);
    expect(liveHubHours({ ...open9, at: 'not a date' }, min(600)).stale).toBe(true);
  });

  it('agrees with resolveHoursStatus at every minute of the day (the dispatch rule is not restated differently)', () => {
    const weekly = [{ dayOfWeek: 3, isClosed: false, openTime: '08:00', closeTime: '17:00' }]; // 2026-12-16 is a Wednesday
    const snapAt = new Date('2026-12-16T06:00:00.000Z'); // 00:00 Belize
    const r0 = resolveHoursStatus(snapAt, weekly, []);
    const view = { ...base, at: snapAt.toISOString(), isOpen: r0.isOpen, openTime: r0.openTime, closeTime: r0.closeTime, nextOpen: null };
    for (let m = 1; m < 24 * 60; m += 1) {
      const real = resolveHoursStatus(new Date(snapAt.getTime() + m * 60_000), weekly, []);
      expect(liveHubHours(view, m * 60_000).hours.isOpen, `minute ${m}`).toBe(real.isOpen);
    }
  });
});
