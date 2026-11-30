/**
 * The alert scheduler TIMER (the matcher is covered in saved-search-alerts.integration.spec.ts):
 *  1. the real timer fires, via the real production bootstrap path (NODE_ENV != test), not a direct runOnce call;
 *  2. the only guard is NODE_ENV=test, and the default interval is 15 minutes;
 *  3. two instances on one Redis: exactly one does the work, the loser never calls runOnce (the only thing
 *     that advances a cursor), and the lock is the shared one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, type TestContext } from './helpers';
import { RedisService } from '../src/redis/redis.service';
import { SavedSearchAlertsService } from '../src/saved-searches/saved-search-alerts.service';
import { LOCK_KEY, SavedSearchAlertsScheduler, alertsTickMs } from '../src/saved-searches/saved-search-alerts.scheduler';

let ctx: TestContext;
let redis: RedisService;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const counting = () => {
  const stub = { runs: 0, async runOnce() { stub.runs += 1; return { examined: 0, alerted: 0 }; } };
  return stub;
};
const make = (alerts: { runOnce: () => Promise<{ examined: number; alerted: number }> }) =>
  new SavedSearchAlertsScheduler(alerts as unknown as SavedSearchAlertsService, redis);
const clearLock = () => redis.client.del(redis.lockKey(LOCK_KEY));

beforeAll(async () => {
  ctx = await bootApp();
  redis = ctx.app.get(RedisService);
});
afterAll(async () => { await ctx.app.close(); });

describe('saved-search alert scheduler timer', () => {
  it('registers in the app, is off only under NODE_ENV=test, and defaults to 15 minutes', () => {
    expect(ctx.app.get(SavedSearchAlertsScheduler)).toBeInstanceOf(SavedSearchAlertsScheduler);
    expect(alertsTickMs(undefined)).toBe(15 * 60 * 1000);
    expect(alertsTickMs('garbage')).toBe(15 * 60 * 1000);
    expect(alertsTickMs('0')).toBe(15 * 60 * 1000);
    expect(alertsTickMs('250')).toBe(250);
    // under test the bootstrap starts nothing
    const idle = make(counting());
    idle.onApplicationBootstrap();
    expect((idle as unknown as { timer: unknown }).timer).toBeNull();
  });

  it('the production bootstrap path starts a timer that really fires and runs the alert pass', async () => {
    await clearLock();
    const alerts = counting();
    const s = make(alerts);
    const prevEnv = process.env.NODE_ENV;
    const prevTick = process.env.SAVED_SEARCH_ALERTS_TICK_MS;
    process.env.NODE_ENV = 'production';
    process.env.SAVED_SEARCH_ALERTS_TICK_MS = '40';
    try {
      s.onApplicationBootstrap();
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevTick === undefined) delete process.env.SAVED_SEARCH_ALERTS_TICK_MS; else process.env.SAVED_SEARCH_ALERTS_TICK_MS = prevTick;
    }
    try {
      await wait(400);
      expect(alerts.runs).toBeGreaterThanOrEqual(1); // the timer fired on its own
      expect(alerts.runs).toBe(1); // and the held lock made every later tick decline
    } finally {
      s.onModuleDestroy();
      await clearLock();
    }
  });

  it('two instances on one Redis: exactly one runs, the loser never touches a cursor', async () => {
    await clearLock();
    const a = counting();
    const b = counting();
    await Promise.all([make(a).tick(), make(b).tick()]);
    expect(a.runs + b.runs).toBe(1);
    // while the lock is held neither instance runs again
    await Promise.all([make(a).tick(), make(b).tick()]);
    expect(a.runs + b.runs).toBe(1);
    // once it is released (TTL expiry in production) the next tick runs again
    await clearLock();
    await make(a).tick();
    expect(a.runs + b.runs).toBe(2);
    await clearLock();
  });
});
