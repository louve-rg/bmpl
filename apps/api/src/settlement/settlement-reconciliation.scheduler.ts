import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SettlementService } from './settlement.service';

/** Hourly. Same cadence as PaymentsReconciliationScheduler — an imbalance that
 * has sat unnoticed is already a slow problem, not a page-someone-now one. */
const TICK_MS = 60 * 60 * 1000;
const LOCK_KEY = 'bmpl:settlement:reconciliation-sweep';
const LOCK_TTL_SECONDS = 15 * 60;

/**
 * `SettlementService.reconciliation()` already computes, per currency,
 * whether the global ledger nets to zero (`byCurrency[].balanced`) — but
 * nothing ever read that automatically. The only caller was the admin
 * dashboard's on-demand `GET /admin/settlements/reconciliation`, so an
 * imbalance was noticed only if a human happened to open that page. MDF-1763.
 *
 * Follows `PaymentsReconciliationScheduler`'s shape deliberately — plain
 * interval, Redis lock, skip rather than run unguarded — so there is one
 * scheduling pattern in this codebase rather than two.
 *
 * Alerts only. Never writes anything, never adjusts a balance: a ledger that
 * disagrees with itself is a signal to investigate, not something a sweep is
 * allowed to quietly correct. Uses `balanced` exactly as computed — no
 * tolerance or threshold is introduced here; that is a settlement-policy
 * question for the owner, not an engineering one.
 */
@Injectable()
export class SettlementReconciliationScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(SettlementReconciliationScheduler.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly settlement: SettlementService,
    private readonly notifications: NotificationsService,
    private readonly redis: RedisService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    let locked = false;
    try {
      const res = await this.redis.client.set(this.redis.lockKey(LOCK_KEY), '1', 'EX', LOCK_TTL_SECONDS, 'NX');
      locked = res === 'OK';
    } catch {
      return; // Redis unreachable: skip rather than sweep unguarded.
    }
    if (!locked) return;

    try {
      await this.checkNow();
    } catch (e) {
      this.log.error(`reconciliation check failed: ${(e as Error).message}`);
    }
  }

  /**
   * The actual check, split out from `tick()` so a test can run it directly
   * without waiting on the timer or taking the Redis lock.
   */
  async checkNow(): Promise<{ alerted: boolean }> {
    const result = await this.settlement.reconciliation();
    const imbalanced = result.byCurrency.filter((c) => !c.balanced);
    if (imbalanced.length === 0) return { alerted: false };

    for (const c of imbalanced) {
      this.log.error(`ledger imbalance: ${c.currency} net ${c.globalLedgerNetMinor} minor units`);
    }
    await this.notifications.notifyAdmins('settlements.read', {
      type: 'SECURITY',
      category: 'ADMIN_ALERT',
      event: 'ADMIN_LEDGER_IMBALANCE',
      title: 'Wallet ledger is out of balance',
      body: imbalanced
        .map((c) => `${c.currency}: net ${c.globalLedgerNetMinor > 0 ? '+' : ''}${c.globalLedgerNetMinor} minor units (credits ${c.globalLedgerNetMinor > 0 ? 'exceed' : 'are short of'} debits by that amount)`)
        .join('; '),
      data: { imbalanced: imbalanced.map((c) => ({ currency: c.currency, globalLedgerNetMinor: c.globalLedgerNetMinor })) },
    });
    return { alerted: true };
  }
}
