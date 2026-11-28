import { Body, Controller, Get, Param, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { adminTestCreditSchema, adminWalletLockSchema, type AdminWalletLockInput } from '@bmpl/validation';
import { ZodBody } from '../common/zod-validation.pipe';
import { CurrentUser, RequirePermission } from '../common/decorators';
import { StrictThrottle } from '../throttling/throttle.decorators';
import type { AuthContext } from '../common/auth-context';
import { WalletService } from './wallet.service';
import { FinancialActivationService } from './financial-activation.service';

/**
 * Admin wallet visibility, plus the few operational actions that exist.
 *
 * Reads are read-only and always were. The test-credit write is not a manual
 * balance adjustment: it posts a labelled simulation credit through the
 * ordinary ledger. The lock/unlock pair is the fraud control over the
 * wallet's EXISTING status vocabulary and never touches an amount. There is
 * still no way for an administrator to set a balance. Releasing stale holds
 * lives on the admin payments controller, next to the rest of the payment
 * lifecycle.
 */
/**
 * `adminTestCreditSchema` lives in `@bmpl/validation` (shared with the
 * browser) and stays as-is — the admin console does not send an
 * idempotency key yet. Extending it HERE, locally, keeps the optional key
 * entirely inside `apps/api`: no shared package changes, so no Vercel
 * build cost, and no change forced onto a console that cannot be touched
 * right now. Once the console starts sending a key, this still parses it
 * the same way.
 */
const adminTestCreditWithKeySchema = adminTestCreditSchema.extend({
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});
const financialActivationDisableSchema = z.object({ enabled: z.literal(false), reason: z.string().trim().min(3).max(500) });
type AdminTestCreditWithKeyInput = z.infer<typeof adminTestCreditWithKeySchema>;

@Controller('admin/wallet')
export class AdminWalletController {
  constructor(
    private readonly wallet: WalletService,
    private readonly activation: FinancialActivationService,
  ) {}

  /** Whether real-money movement is permitted, and what the gate has refused. Read-only. */
  @Get('financial-activation')
  @RequirePermission('wallet.read')
  financialActivation() {
    return this.activation.status();
  }

  /**
   * Turn real-money activation OFF. This contract can only ever say `false`;
   * the schema rejects `true`. Enabling is a separate, owner-approved change.
   */
  @Put('financial-activation')
  @RequirePermission('wallet.lock')
  @StrictThrottle()
  disableFinancialActivation(
    @CurrentUser() u: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(financialActivationDisableSchema)) dto: z.infer<typeof financialActivationDisableSchema>,
  ) {
    return this.activation.disable({ userId: u.userId, ipAddress: req.ip, sessionId: u.sessionId }, dto.reason);
  }

  @Get('transactions')
  @RequirePermission('wallet.read')
  transactions() {
    return this.wallet.adminList();
  }

  @Get('accounts')
  @RequirePermission('wallet.read')
  accounts() {
    return this.wallet.adminAccounts();
  }

  /** One user's own wallet account(s) — read-only, no audit row, no notification. */
  @Get('users/:userId/accounts')
  @RequirePermission('wallet.read')
  userAccounts(@Param('userId') userId: string) {
    return this.wallet.adminAccountsForUser(userId);
  }

  /**
   * Post simulation credit to somebody's wallet.
   *
   * Every safeguard the self-service route has, this one keeps: the money moves
   * through a balanced TOPUP, the transaction is marked as test money whoever
   * receives it, and the audit row names the administrator and their reason.
   * The recipient's own account is not reclassified — a real customer stays a
   * real customer, and only the credit is simulated.
   */
  @Post('test-credit')
  @RequirePermission('wallet.credit_test')
  @StrictThrottle()
  testCredit(@CurrentUser() u: AuthContext, @Body(ZodBody(adminTestCreditWithKeySchema)) dto: AdminTestCreditWithKeyInput) {
    return this.wallet.adminTestCredit(u.userId, dto.userId, BigInt(dto.amountMinor), dto.reason, 'BZD', dto.idempotencyKey);
  }

  // ---- the fraud/security lock. Addressed by USER (the id an administrator
  // can see), reason required both ways, both directions audited.

  @Post('users/:userId/lock')
  @RequirePermission('wallet.lock')
  lock(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('userId') userId: string, @Body(ZodBody(adminWalletLockSchema)) dto: AdminWalletLockInput) {
    return this.wallet.setUserWalletLock({ userId: u.userId, ipAddress: req.ip, sessionId: u.sessionId }, userId, 'lock', dto.reason);
  }

  @Post('users/:userId/unlock')
  @RequirePermission('wallet.lock')
  unlock(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('userId') userId: string, @Body(ZodBody(adminWalletLockSchema)) dto: AdminWalletLockInput) {
    return this.wallet.setUserWalletLock({ userId: u.userId, ipAddress: req.ip, sessionId: u.sessionId }, userId, 'unlock', dto.reason);
  }
}
