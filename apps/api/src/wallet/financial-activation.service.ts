import { Inject, Injectable, Logger } from '@nestjs/common';
import { LedgerError } from '@bmpl/wallet';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';

const SINGLETON = 'singleton';

type Posting = { type: string; reference: string; currency: string; amountMinor: bigint };

/**
 * The server-enforced activation control for REAL-money movement.
 *
 * WalletService.postTransaction is the only code that writes ledger
 * transactions; it asks this service before every posting whose money is not
 * simulation (`isTest = false`). Real money moves only when BOTH keys agree:
 *   1. the FINANCIAL_REAL_MONEY_ACTIVATION environment variable is "enabled"
 *   2. the singleton FinancialActivation row has realMoneyEnabled = true
 * Everything else - no row, unreadable row, unset variable, any error -
 * refuses (fail closed). Simulation (`isTest`) postings are not governed here.
 *
 * This service deliberately has NO method that turns real money on. Turning it
 * off is always available. An enable path is a separate, owner-approved change.
 */
@Injectable()
export class FinancialActivationService {
  private readonly logger = new Logger(FinancialActivationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private envKeyEnabled(): boolean {
    return this.env.FINANCIAL_REAL_MONEY_ACTIVATION === 'enabled';
  }

  /** True only when both keys agree. Never throws; any failure reads as false. */
  async isRealMoneyEffective(): Promise<boolean> {
    try {
      if (!this.envKeyEnabled()) return false;
      const row = await this.prisma.financialActivation.findUnique({ where: { id: SINGLETON } });
      return row?.realMoneyEnabled === true;
    } catch (e) {
      this.logger.error(`activation state unreadable, refusing real money: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Called by WalletService.postTransaction for non-simulation postings.
   * Throws LedgerError('MONEY_MOVEMENT_DISABLED') unless activation is
   * effective. The refusal is audited on the service's own connection, never
   * the caller's transaction, so the row survives that transaction's rollback.
   */
  async assertRealMoneyAllowed(posting: Posting): Promise<void> {
    if (await this.isRealMoneyEffective()) return;
    await this.recordRefusal(posting);
    throw new LedgerError('Real-money wallet movement is not enabled.', 'MONEY_MOVEMENT_DISABLED');
  }

  private async recordRefusal(p: Posting) {
    try {
      // One row per reference per hour: a retry loop must not flood the trail.
      const since = new Date(Date.now() - 60 * 60 * 1000);
      const dup = await this.prisma.auditLog.findFirst({
        where: { action: 'WALLET_MONEY_MOVEMENT_REFUSED', createdAt: { gte: since }, newValue: { path: ['reference'], equals: p.reference } },
        select: { id: true },
      });
      if (dup) return;
      await this.audit.record({
        action: 'WALLET_MONEY_MOVEMENT_REFUSED',
        actorId: null,
        newValue: { type: p.type, reference: p.reference, currency: p.currency, amountMinor: Number(p.amountMinor), reason: 'real-money activation is off' },
      });
    } catch (e) {
      // The refusal itself must still be thrown even if the trail write fails.
      this.logger.error(`could not audit a refused posting: ${(e as Error).message}`);
    }
  }

  /** Administrator-visible state. Read-only. */
  async status() {
    const row = await this.prisma.financialActivation.findUnique({ where: { id: SINGLETON } });
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [refusals24h, last] = await Promise.all([
      this.prisma.auditLog.count({ where: { action: 'WALLET_MONEY_MOVEMENT_REFUSED', createdAt: { gte: since } } }),
      this.prisma.auditLog.findFirst({ where: { action: 'WALLET_MONEY_MOVEMENT_REFUSED' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    ]);
    const envKeyEnabled = this.envKeyEnabled();
    const realMoneyEnabled = row?.realMoneyEnabled === true;
    return {
      realMoneyEnabled,
      envKeyEnabled,
      effective: envKeyEnabled && realMoneyEnabled,
      reason: row?.reason ?? null,
      updatedById: row?.updatedById ?? null,
      updatedAt: row?.updatedAt ?? null,
      refusals24h,
      lastRefusalAt: last?.createdAt ?? null,
    };
  }

  /**
   * Turn real-money activation OFF. Idempotent; audited only when the state
   * actually changes. There is intentionally no enable counterpart.
   */
  async disable(actor: { userId: string; ipAddress?: string | null; sessionId?: string | null }, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.financialActivation.findUnique({ where: { id: SINGLETON } });
      if (row?.realMoneyEnabled !== true) return; // already off (or never set): nothing changes
      await tx.financialActivation.update({ where: { id: SINGLETON }, data: { realMoneyEnabled: false, reason, updatedById: actor.userId } });
      await this.audit.record(
        {
          action: 'FINANCIAL_ACTIVATION_CHANGED',
          actorId: actor.userId,
          previousValue: { realMoneyEnabled: true },
          newValue: { realMoneyEnabled: false },
          reason,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
        },
        tx,
      );
    });
    return this.status();
  }
}
