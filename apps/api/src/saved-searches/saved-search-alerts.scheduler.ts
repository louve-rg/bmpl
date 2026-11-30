import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { SavedSearchAlertsService } from './saved-search-alerts.service';

/** Every 15 minutes: an alert a few minutes late is fine, and the cursor makes a missed tick self-correcting. */
const DEFAULT_TICK_MS = 15 * 60 * 1000;

/** SAVED_SEARCH_ALERTS_TICK_MS overrides the interval (local observation, tests); anything unusable falls back to 15 minutes. */
export function alertsTickMs(raw = process.env.SAVED_SEARCH_ALERTS_TICK_MS): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 10 ? Math.floor(n) : DEFAULT_TICK_MS;
}
export const LOCK_KEY = 'bmpl:saved-search:alerts';
const LOCK_TTL_SECONDS = 10 * 60;

/** Same shape as the other schedulers: plain interval, Redis lock, skip rather than run unguarded. */
@Injectable()
export class SavedSearchAlertsScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(SavedSearchAlertsScheduler.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly alerts: SavedSearchAlertsService,
    private readonly redis: RedisService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.start();
  }

  /** Begin ticking (idempotent). Public so the timer path can be exercised directly. */
  start(tickMs = alertsTickMs()): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    try {
      const res = await this.redis.client.set(this.redis.lockKey(LOCK_KEY), '1', 'EX', LOCK_TTL_SECONDS, 'NX');
      if (res !== 'OK') return;
    } catch {
      return; // Redis unreachable: skip rather than run unguarded.
    }
    try {
      const r = await this.alerts.runOnce();
      if (r.alerted > 0) this.log.log(`sent ${r.alerted} saved-search alert(s) of ${r.examined} examined`);
    } catch (e) {
      this.log.error(`saved-search alert run failed: ${(e as Error).message}`);
    }
  }
}
