import { randomBytes } from 'node:crypto';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { canTransitionPayment, type PaymentStatus } from '@bmpl/shared';
import { Prisma } from '@bmpl/database';
import type { Currency } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { InventoryService } from '../products/inventory.service';
import { WalletService } from '../wallet/wallet.service';

export interface ActorContext {
  userId: string;
  ipAddress?: string | null;
  sessionId?: string | null;
}

type Tx = Prisma.TransactionClient;
const money = (v: bigint) => Number(v);
const genPaymentNumber = () => `PAY-${randomBytes(5).toString('hex').toUpperCase()}`;

/**
 * Payment & wallet-hold FOUNDATION (M11). No money moves: no wallet ledger
 * entries are written, no balances change, no capture/settlement occurs. Reuses
 * the existing WalletAccount; holds and ledger references are metadata only.
 */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly inventory: InventoryService,
    private readonly wallet: WalletService,
    private readonly notifications: NotificationsService,
  ) {}

  // ===========================================================================
  // Write paths (called INSIDE the checkout / release transactions)
  // ===========================================================================

  /**
   * Create the payment graph for a freshly-created order: Payment (CREATED→
   * PENDING), a WALLET PaymentMethod, a soft WalletHold (HELD — no money moved),
   * and a PENDING LedgerReference (a planned movement, unposted). Emits payment
   * events + audit rows. Returns the payment.
   *
   * FIXED (SHIPPING-E2E, owner-approved): this function had the IDENTICAL
   * pair of races the shipping path (`createForShipment`) had — the
   * `tx.paymentMethod.upsert` first-ever-checkout P2002, and the
   * WalletHold/LedgerReference FK-then-`escrowInTx`-FOR-UPDATE wallet-row
   * deadlock. Both confirmed LIVE on unmodified `main` by reproducing them
   * with real concurrent HTTP checkouts (not inferred from the shipping fix)
   * — tracked, limited-stock products were incidentally shielded from the
   * deadlock by `InventoryService.reserve`'s own earlier `FOR UPDATE` on the
   * inventory row serializing concurrent checkouts before any of them could
   * race on the wallet; an UNLIMITED/untracked product has no such lock and
   * deadlocked exactly like shipping. `orders.service.ts`'s `runCheckout()`
   * now calls the same `PaymentsService.ensureWalletPaymentMethod` /
   * `PaymentsService.lockWalletForOrigination` pair shipping does, gated on
   * `payWithWallet` the same way.
   */
  async createForOrder(
    tx: Tx,
    order: { id: string; userId: string; totalMinor: bigint; currency: Currency },
    actor: ActorContext,
  ) {
    const wallet = await this.ensureUserWallet(tx, order.userId, order.currency);
    const method = await tx.paymentMethod.upsert({
      where: { userId_type: { userId: order.userId, type: 'WALLET' } },
      update: {},
      create: { userId: order.userId, type: 'WALLET', label: 'Platform wallet', isDefault: true },
    });

    const payment = await tx.payment.create({
      data: {
        paymentNumber: genPaymentNumber(),
        orderId: order.id,
        userId: order.userId,
        amountMinor: order.totalMinor,
        currency: order.currency,
        status: 'CREATED',
        methodType: 'WALLET',
        paymentMethodId: method.id,
      },
    });
    await tx.paymentEvent.create({ data: { paymentId: payment.id, type: 'CREATED', toStatus: 'CREATED' } });
    await this.audit.record(
      {
        action: 'PAYMENT_CREATED',
        actorId: actor.userId,
        ipAddress: actor.ipAddress ?? null,
        sessionId: actor.sessionId ?? null,
        newValue: { paymentId: payment.id, paymentNumber: payment.paymentNumber, orderId: order.id, amountMinor: money(order.totalMinor) },
      },
      tx,
    );

    // Soft wallet hold (reservation of intent) — NOT an escrow ledger entry.
    const hold = await tx.walletHold.create({
      data: { paymentId: payment.id, walletAccountId: wallet.id, amountMinor: order.totalMinor, currency: order.currency, status: 'HELD' },
    });
    await tx.paymentEvent.create({
      data: { paymentId: payment.id, type: 'HOLD_CREATED', data: { holdId: hold.id, amountMinor: money(order.totalMinor) } },
    });
    await this.audit.record(
      { action: 'WALLET_HOLD_CREATED', actorId: actor.userId, ipAddress: actor.ipAddress ?? null, sessionId: actor.sessionId ?? null, newValue: { holdId: hold.id, paymentId: payment.id, amountMinor: money(order.totalMinor) } },
      tx,
    );

    // Planned (unposted) ledger movement — filled in when capture happens (later).
    await tx.ledgerReference.create({
      data: { paymentId: payment.id, walletAccountId: wallet.id, purpose: 'CUSTOMER_PAYMENT', direction: 'DEBIT', amountMinor: order.totalMinor, currency: order.currency, status: 'PENDING' },
    });

    // CREATED → PENDING (awaiting processing; capture is a later milestone).
    await this.transition(tx, { id: payment.id, status: 'CREATED' }, 'PENDING', actor.userId, { reason: 'awaiting_processing' });
    return payment;
  }

  /**
   * Release a payment's wallet holds and CANCEL the payment. A soft (HELD) hold
   * releases with NO money movement; an AUTHORIZED hold is reversed with a
   * balanced escrow→customer transaction (returns the escrowed funds). Called
   * from the order reservation-release path. Idempotent (holds are picked only
   * while HELD/AUTHORIZED; the release reference is unique).
   */
  async releaseForOrder(tx: Tx, orderId: string, actorId: string | null) {
    return this.releaseFor(tx, { orderId }, actorId, 'order_reservation_released');
  }

  /**
   * The same release, for a shipment the customer cancelled before anybody
   * started work on it. Same holds, same escrow reversal, same idempotency —
   * only the reason recorded on the hold differs.
   */
  async releaseForShipment(tx: Tx, shipmentId: string, actorId: string | null) {
    return this.releaseFor(tx, { shipmentId }, actorId, 'shipment_cancelled');
  }

  /**
   * MDF-1819: why there is no concurrency test for this method, having
   * traced every caller and raced the one pair that is reachable.
   *
   * Callers, and what serialises them BEFORE they get here:
   *   - releaseForShipment, from ShipmentService.cancel - claimed by
   *     `shipment.updateMany({ where: { id, cancelledAt: null } })`, the loser
   *     refused before any leg, offer or wallet write (SHIP-CONCURRENT-CANCEL-
   *     TRIPLE-AUDIT).
   *   - releaseForOrder, from OrdersService.adminCancel and cancelOwn - both
   *     claim with `vendorOrder.updateMany({ status: PENDING })` and refuse on
   *     a count mismatch.
   *   - releaseForOrder, from finalizeFullyDeclinedOrderInTx - claims with
   *     `order.updateMany({ where: { id, status: PENDING } })` and returns
   *     finalized:false on count 0.
   *   - releaseForOrder, from releaseReservationsInTx, reached by the admin
   *     utility POST admin/orders/:id/release-reservations. THIS ONE IS NOT
   *     CLAIMED. Its `if (order.reservationsReleasedAt)` guard is a
   *     read-then-branch, and the CAS behind it
   *     (DispatchService.cancelForReleasedOrder) only fires per OrderDelivery
   *     row - so on an order with no delivery at all (a PICKUP order) there is
   *     no compare-and-set anywhere on the path.
   *
   * Measured, not reasoned: two concurrent admin releases on a PICKUP order
   * with an AUTHORIZED hold, at real database-level overlap, BOTH return 201
   * and both enter this method. The pair is genuinely reachable.
   *
   * The money property still holds, and that is why no test was added: it is
   * defended three times over, so no SINGLE mutation can redden a test that
   * claims it. Each defence was removed in turn and escrow still returned
   * exactly once (1 ESCROW_RELEASE, customer credited once):
   *   1. the hold-status allow-list in the query below - removed: still once,
   *      because (2) catches it;
   *   2. the in-loop `hold.status === AUTHORIZED` check - removed with (1):
   *      still once, because (3) catches it;
   *   3. `@@unique([reference])` on WalletTransaction - with (1) and (2) gone,
   *      the loser aborts on the constraint (a 500) and money is STILL right.
   * A green test here would therefore be a check nobody could ever watch fail,
   * which is the thing root CLAUDE.md s12 warns about. The defences are real;
   * a test asserting the property is not evidence about any of them.
   *
   * NOT a clean bill of health for that fourth caller: the unclaimed path
   * double-applies its NON-money work. Reported as a separate finding when
   * this comment was written - do not read this comment as saying the race is
   * harmless.
   */
  private async releaseFor(
    tx: Tx,
    where: { orderId: string } | { shipmentId: string },
    actorId: string | null,
    releaseReason: string,
  ) {
    const payment = await tx.payment.findUnique({
      where: where as never,
      include: { holds: { where: { status: { in: ['HELD', 'AUTHORIZED'] } } } },
    });
    if (!payment) return { released: false, holdsReleased: 0, escrowReturnedMinor: 0 };

    let escrowReturnedMinor = 0n;
    for (const hold of payment.holds) {
      if (hold.status === 'AUTHORIZED') {
        // Return escrowed funds: escrow → customer (balanced double-entry).
        const escrow = await this.wallet.ensureSystemAccount('SYSTEM_ESCROW', hold.currency, tx);
        const txn = await this.wallet.postTransaction(
          tx,
          {
            type: 'ESCROW_RELEASE',
            currency: hold.currency,
            reference: `payment:${payment.id}:release`,
            description: `Escrow release for payment ${payment.paymentNumber}`,
            lines: [
              { accountId: escrow.id, direction: 'DEBIT', amountMinor: hold.amountMinor },
              { accountId: hold.walletAccountId, direction: 'CREDIT', amountMinor: hold.amountMinor },
            ],
          },
          // Money does not change kind on the way back. Mirroring the hold
          // keeps a refund of simulation funds out of real reporting, which
          // deriving it again here would eventually get wrong.
          await this.wallet.escrowIsTest(payment.id, tx),
        );
        escrowReturnedMinor += hold.amountMinor;
        await this.audit.record({ action: 'ESCROW_FUNDS_RELEASED', actorId, newValue: { paymentId: payment.id, amountMinor: money(hold.amountMinor), walletTransactionId: txn.id, from: 'escrow', to: 'customer' } }, tx);
        await this.audit.record({ action: 'WALLET_TRANSACTION_POSTED', actorId, newValue: { walletTransactionId: txn.id, type: 'ESCROW_RELEASE' } }, tx);
      }
      await tx.walletHold.update({ where: { id: hold.id }, data: { status: 'RELEASED', releasedAt: new Date(), releaseReason } });
      await tx.paymentEvent.create({ data: { paymentId: payment.id, type: 'HOLD_RELEASED', data: { holdId: hold.id } } });
      await this.audit.record({ action: 'WALLET_HOLD_RELEASED', actorId, newValue: { holdId: hold.id, paymentId: payment.id } }, tx);
    }
    await tx.ledgerReference.updateMany({ where: { paymentId: payment.id, status: 'PENDING' }, data: { status: 'VOID' } });

    if (canTransitionPayment(payment.status, 'CANCELLED')) {
      await this.transition(tx, { id: payment.id, status: payment.status }, 'CANCELLED', actorId, { reason: releaseReason });
    }
    return { released: true, holdsReleased: payment.holds.length, escrowReturnedMinor: money(escrowReturnedMinor) };
  }

  // ===========================================================================
  // Wallet authorization & escrow (M12) — the first real money movement
  // ===========================================================================

  /**
   * Authorize a PENDING payment from the customer's wallet: validate the wallet,
   * move funds customer → escrow (balanced ledger), post the LedgerReference, and
   * transition PENDING → AUTHORIZED. Idempotent (replays an AUTHORIZED payment;
   * the escrow transaction reference is unique). On validation failure, the whole
   * order is rolled back atomically (see failAuthorization). Money moves ONLY
   * between the customer wallet and escrow — vendor balances are untouched.
   */
  async authorize(actor: ActorContext, paymentId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment || payment.userId !== actor.userId) throw new NotFoundException('Payment not found.');
    if (payment.status === 'AUTHORIZED') return this.getOwn(actor.userId, paymentId); // idempotent replay
    if (payment.status !== 'CREATED' && payment.status !== 'PENDING') {
      throw new ConflictException(`Cannot authorize a ${payment.status} payment.`);
    }

    // ---- Wallet validation ----
    // Pre-transaction early-out, kept even though escrowInTx below now enforces
    // the same LOCKED/SUSPENDED/not-ACTIVE and balance checks itself. This is
    // no longer the enforcement point — it is redundant on purpose: it lets a
    // missing wallet, a currency mismatch, or a locked/insufficient wallet
    // fail BEFORE opening a transaction, with failAuthorization's richer
    // rollback (releases holds, cancels the order, voids the ledger ref) and
    // its own audit trail. escrowInTx's check is what makes refusal correct
    // for every caller; this one is what makes it well-shaped for this one.
    // Do not remove it as "now covered by the sink" and do not read its
    // presence as proof the sink lacks its own check.
    const wallets = await this.prisma.walletAccount.findMany({ where: { userId: actor.userId, type: 'USER' } });
    const wallet = wallets.find((w) => w.currency === payment.currency);
    const reason = await this.walletRejectReason(wallet, wallets.length, payment.amountMinor);
    if (reason || !wallet) {
      await this.failAuthorization(actor, payment.id, reason ?? 'No wallet account found.');
      throw new ConflictException(reason ?? 'No wallet account found.');
    }

    // ---- Success: escrow authorization (one transaction) ----
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.escrowInTx(tx, payment.id, actor);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return this.getOwn(actor.userId, paymentId); // concurrent authorize (duplicate reference)
      }
      throw e;
    }
    return this.getOwn(actor.userId, paymentId);
  }

  /**
   * Move the money, inside the caller's transaction.
   *
   * Extracted so the standalone authorize endpoint and wallet checkout run the
   * SAME code. Two implementations of "debit the customer, credit escrow, mark
   * the holds authorized" is two things that can disagree about somebody's
   * money.
   *
   * The balance is re-read here, in-transaction, rather than trusted from a
   * pre-flight check: between a check and a write, another order can spend the
   * same funds.
   */
  async escrowInTx(tx: Tx, paymentId: string, actor: ActorContext): Promise<void> {
    const fresh = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { holds: { where: { status: 'HELD' } } } });
    const payment = fresh;

    // BMPL-375, owner ruling: staff action alone must never authorize a
    // wallet charge. `authorize()` below already refused a mismatched actor
    // before ever reaching here — but that was a copy of this rule each
    // caller had to remember, not the rule itself. returnToSender and
    // rerouteShipment reached this SAME sink through create() without ever
    // carrying that copy, which is exactly how staff action alone could
    // charge a customer. Enforced HERE instead, at the one place every
    // customer-wallet debit passes through, so a caller who forgets it is
    // refused rather than trusted. Every current caller already passes the
    // real paying customer as `actor` (authorize(): checked above it;
    // orders.checkout(): the session actor paying their own cart;
    // shipment.create(): the confirmed owner of the shipment being booked) —
    // this changes none of their behaviour, only what a future, forgetful
    // caller is allowed to do.
    if (payment.userId !== actor.userId) {
      throw new ForbiddenException('The authorizing actor does not own this payment.');
    }

    const wallet = await tx.walletAccount.findFirstOrThrow({ where: { userId: payment.userId, type: 'USER', currency: payment.currency } });
    if (fresh.status === 'AUTHORIZED') return; // concurrent replay
    if (fresh.status !== 'CREATED' && fresh.status !== 'PENDING') throw new ConflictException(`Cannot authorize a ${fresh.status} payment.`);

    // Locking a wallet is documented (WalletService.setUserWalletLock) as
    // removing its permission to ORIGINATE new movement. This is the one sink
    // every customer-wallet debit passes through (see the BMPL-375 comment
    // above), so it is enforced here rather than per caller: `authorize()`'s
    // own pre-check above is a copy of this same rule, and orders.checkout()
    // / shipment.create() reached this function directly, with no copy of
    // their own, which is how a locked wallet could still be charged. Reusing
    // walletRejectReason's status wording rather than writing a new message
    // keeps one refusal shape for one condition.
    //
    // This is a cheap early-out ONLY, on the pre-lock read above — it saves a
    // round-trip to ensureSystemAccount for the common case but is NOT the
    // enforcement point: an admin UPDATE can land between this read and the
    // row lock below, and this check cannot see it. The re-read under FOR
    // UPDATE, further down, is what actually enforces the lock.
    const lockReason = this.walletStatusRejectReason(wallet);
    if (lockReason) throw new ConflictException(lockReason);

    const escrow = await this.wallet.ensureSystemAccount('SYSTEM_ESCROW', payment.currency, tx);

    // Take a row lock on the wallet BEFORE reading its balance.
    //
    // Reading the ledger inside a transaction is not enough on its own: under
    // READ COMMITTED two concurrent authorizations both see the balance as it
    // was before either of them debited it, both decide there is enough, and
    // both post. A wallet holding BZ$30 paid for three BZ$15 parcels that way.
    //
    // Locking the account row serialises authorizations per wallet, so the
    // second one reads a balance the first has already reduced. Per wallet, not
    // globally: two different customers still authorize in parallel.
    await tx.$queryRaw`SELECT id FROM wallet_accounts WHERE id = ${wallet.id} FOR UPDATE`;

    // Status is RE-READ here, under the same row lock, for exactly the reason
    // the balance is re-read below rather than trusted from the pre-lock
    // `wallet` variable: an admin's lock is itself an UPDATE on this row, and
    // it can commit after the early-out above ran but before this point. The
    // row lock guarantees this read sees it. THIS is the enforcement point —
    // the earlier check is only a cheap, non-authoritative early-out.
    const lockedWallet = await tx.walletAccount.findUniqueOrThrow({ where: { id: wallet.id } });
    const lockReasonUnderLock = this.walletStatusRejectReason(lockedWallet);
    if (lockReasonUnderLock) throw new ConflictException(lockReasonUnderLock);

    // WS1-CHECKOUT-INTEGRITY: `fresh.status` above was read BEFORE any lock
    // was taken, so it cannot see a concurrent winner's commit — the same
    // gap the wallet status re-check just above closes for the wallet row.
    // The wallet row's lock, just acquired, is already a barrier the winner
    // committed behind (its OWN status transition to AUTHORIZED happens in
    // the same transaction as its wallet debit, before it releases this
    // lock) — so a plain re-read of payment.status here is authoritative,
    // not racy, with no second lock needed. Found by a true-concurrency
    // test, not reasoned from the pre-lock comment alone: without this, two
    // real concurrent authorize() calls on a wallet funded for exactly one
    // of them left the loser refused with "Insufficient wallet balance"
    // instead of silently replaying the winner's success — a correct retry
    // shown to the customer as a false failure.
    const currentPayment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (currentPayment.status === 'AUTHORIZED') return; // concurrent replay, now correctly observed
    if (currentPayment.status !== 'CREATED' && currentPayment.status !== 'PENDING') {
      throw new ConflictException(`Cannot authorize a ${currentPayment.status} payment.`);
    }

    const balance = await this.wallet.balanceMinor(wallet.id, tx); // authoritative, in-tx, now serialised
    if (balance < payment.amountMinor) throw new ConflictException('Insufficient wallet balance.');

    // What kind of money is this?
    //
    // Two ways it can be simulated, and either is enough. The account may be a
    // designated test account — a rehearsal, where everything it does is
    // pretend. Or the account may be a real person spending simulation funds
    // they were given for UAT, which is the ordinary case now that anyone can
    // credit themselves BZ$250. Reading only the person's flag marked that
    // second case as real revenue moving into escrow.
    const owner = await tx.user.findUniqueOrThrow({ where: { id: payment.userId }, select: { isTest: true } });
    const isTestMoney = owner.isTest || (await this.wallet.isTestFunded(wallet.id, tx));
    const txn = await this.wallet.postTransaction(
      tx,
      {
        type: 'ESCROW_HOLD',
        currency: payment.currency,
        reference: `payment:${payment.id}:auth`, // unique → ledger-level idempotency
        description: `Escrow authorization for payment ${payment.paymentNumber}`,
        lines: [
          { accountId: wallet.id, direction: 'DEBIT', amountMinor: payment.amountMinor },
          { accountId: escrow.id, direction: 'CREDIT', amountMinor: payment.amountMinor },
        ],
      },
      isTestMoney,
    );
    const customerEntry = txn.entries.find((e) => e.accountId === wallet.id);
    for (const hold of fresh.holds) {
      await tx.walletHold.update({ where: { id: hold.id }, data: { status: 'AUTHORIZED', authorizedAt: new Date(), walletTransactionId: txn.id } });
    }
    await tx.ledgerReference.updateMany({ where: { paymentId: payment.id, status: 'PENDING' }, data: { status: 'POSTED', walletTransactionId: txn.id, walletLedgerEntryId: customerEntry?.id ?? null, postedAt: new Date() } });
    await this.transition(tx, { id: payment.id, status: fresh.status }, 'AUTHORIZED', actor.userId, { walletTransactionId: txn.id });
    await this.audit.record({ action: 'ESCROW_FUNDS_HELD', actorId: actor.userId, newValue: { paymentId: payment.id, amountMinor: money(payment.amountMinor), walletTransactionId: txn.id, from: 'customer', to: 'escrow' } }, tx);
    await this.audit.record({ action: 'WALLET_TRANSACTION_POSTED', actorId: actor.userId, newValue: { walletTransactionId: txn.id, type: 'ESCROW_HOLD' } }, tx);
    await this.audit.record({ action: 'PAYMENT_AUTHORIZED', actorId: actor.userId, newValue: { paymentId: payment.id, paymentNumber: payment.paymentNumber, amountMinor: money(payment.amountMinor) } }, tx);
    // Customer payment-authorized notification (M16).
    await this.notifications.createInApp(
      {
        userId: payment.userId,
        type: 'MARKETPLACE',
        category: 'PAYMENT',
        event: 'PAYMENT_AUTHORIZED',
        title: 'Payment authorized',
        body: `Your payment ${payment.paymentNumber} was authorized.`,
        data: { paymentId: payment.id, orderId: payment.orderId },
      },
      tx,
    );
  }

  /** Returns a rejection reason for the wallet's STATUS alone (no balance check), or null. */
  private walletStatusRejectReason(wallet: { status: string }): string | null {
    if (wallet.status === 'LOCKED') return 'Wallet is locked.';
    if (wallet.status === 'SUSPENDED') return 'Wallet is suspended.';
    if (wallet.status !== 'ACTIVE') return 'Wallet is not active.';
    return null;
  }

  /** Returns a rejection reason if the wallet fails validation, else null. */
  private async walletRejectReason(
    wallet: { id: string; status: string; currency: Currency } | undefined,
    walletCount: number,
    amountMinor: bigint,
  ): Promise<string | null> {
    if (!wallet) return walletCount > 0 ? 'Wallet currency mismatch.' : 'No wallet account found.';
    const statusReason = this.walletStatusRejectReason(wallet);
    if (statusReason) return statusReason;
    const balance = await this.wallet.balanceMinor(wallet.id);
    if (balance < amountMinor) return 'Insufficient wallet balance.';
    return null;
  }

  /**
   * Authorization failed → roll the whole order back atomically: release the
   * (soft) holds, release the inventory reservation, cancel the order + vendor
   * orders, void the ledger references, and mark the payment FAILED. Idempotent
   * (a terminal payment is skipped). No money moved (holds were never authorized).
   */
  private async failAuthorization(
    actor: { userId: string | null; ipAddress?: string | null; sessionId?: string | null },
    paymentId: string,
    reason: string,
    // Expiry walks the same path as a failed authorization — release the hold,
    // put the stock back, cancel the order — and differs only in what the
    // payment is finally called and why the hold was let go. Giving expiry its
    // own copy of this method is how the two would drift.
    opts: { terminalStatus?: PaymentStatus; releaseReason?: string } = {},
  ) {
    const terminalStatus = opts.terminalStatus ?? 'FAILED';
    const releaseReason = opts.releaseReason ?? 'authorization_failed';
    await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        include: { holds: { where: { status: 'HELD' } }, order: { include: { vendorOrders: { include: { items: true } } } } },
      });
      if (!payment) return;
      if (payment.status !== 'CREATED' && payment.status !== 'PENDING') return; // already terminal — idempotent

      await this.audit.record({ action: 'WALLET_VALIDATION_FAILED', actorId: actor.userId, newValue: { paymentId, reason } }, tx);

      // ORD-RELEASE-NO-CAS, second site (MDF-1823): same flag, same defect as
      // #1313/MDF-1821 in orders.service.ts. An order payment's hold release
      // and inventory release must fire at most once, however many authorize
      // attempts fail at the same instant. The old code read-then-branched on
      // order.reservationsReleasedAt down at the inventory loop and only
      // wrote the flag at the very end — so concurrent callers all read it as
      // null, all passed, and all released: the hold loop's paymentEvent +
      // audit writes duplicated per caller, and the inventory loop released a
      // SECOND order's live reservation, the identical oversell path MDF-1821
      // closed in orders.service.ts. Claiming the row here, before the hold
      // loop as well as the inventory loop, closes both at once: the loser
      // sees count 0 and returns before touching a hold or an item — the
      // winner already released them. Kept BELOW the WALLET_VALIDATION_FAILED
      // audit above: that line is a PER-ATTEMPT fact (this attempt really did
      // fail wallet validation), not a per-order fact like the hold/inventory
      // release — deduplicating it would understate how many times the
      // customer was actually refused.
      // MDF-1825: this claim is deliberately ORDER-ONLY, and that is safe
      // only because of a fact that lives in a DIFFERENT file. A shipment
      // payment is never left at a committed CREATED/PENDING for this
      // method to be called against twice: createForShipment and
      // escrowInTx run as one atomic unit, in the same transaction, at
      // shipment.service.ts:1076-1087 — either both succeed (status ends
      // at AUTHORIZED) or the whole transaction rolls back and the payment
      // row never exists at all. So the race this claim guards against
      // (two concurrent failAuthorization calls on the SAME payment,
      // duplicating the hold-release below) has no shipment-payment case
      // to fire on today. Checked directly, not inferred: createForShipment
      // has exactly one production call site, and both returnToSender and
      // rerouteShipment book through that same atomic path.
      //
      // WHAT WOULD BREAK THIS: any future shipment flow that creates a
      // payment WITHOUT escrowing it in the same transaction — a
      // book-now-pay-later option for shipments, a partial-payment flow, a
      // retry that commits between the create and the escrow attempt.
      // createForOrder/escrowInTx already have exactly that split for
      // orders (createForOrder is unconditional at checkout; escrow is
      // gated separately on `payWithWallet`, see orders.service.ts:640-656)
      // — that asymmetry is WHY the order claim below exists and the
      // shipment side does not. The moment a shipment payment can durably
      // sit at PENDING the same way, this claim stops being sufficient and
      // the shipment path needs its own — do not assume this comment is
      // still true without re-checking it.
      let orderId: string | null = null;
      if (payment.orderId && payment.order) {
        const claimed = await tx.order.updateMany({
          where: { id: payment.orderId, reservationsReleasedAt: null },
          data: { status: 'CANCELLED', reservationsReleasedAt: new Date() },
        });
        if (claimed.count === 0) return;
        orderId = payment.orderId;
      }

      for (const hold of payment.holds) {
        await tx.walletHold.update({ where: { id: hold.id }, data: { status: 'RELEASED', releasedAt: new Date(), releaseReason } });
        await tx.paymentEvent.create({ data: { paymentId, type: 'HOLD_RELEASED', data: { holdId: hold.id } } });
        await this.audit.record({ action: 'WALLET_HOLD_RELEASED', actorId: actor.userId, newValue: { holdId: hold.id, paymentId } }, tx);
      }

      // Only an order payment unwinds stock and vendor orders. A shipment
      // payment has no inventory behind it; its own cancellation path deals
      // with the shipment.
      if (orderId && payment.order) {
        for (const vo of payment.order.vendorOrders) {
          for (const item of vo.items) {
            if (!item.productId) continue;
            const inv = await this.inventory.rowFor(item.productId, item.variantId, tx);
            if (!inv) continue;
            // BMPL-175: release against the SAME row reserve() used — see
            // OrdersService.releaseReservationsInTx's identical comment.
            const locRow = vo.originLocationId ? await this.inventory.rowForLocation(inv.id, vo.originLocationId, tx) : null;
            if (locRow) {
              await this.inventory.releaseAtLocation(locRow.id, item.quantity, tx);
            } else {
              await this.inventory.release(inv.id, item.quantity, tx);
            }
          }
        }
        await tx.vendorOrder.updateMany({ where: { orderId }, data: { status: 'CANCELLED' } });
        // Cancel the DELIVERIES too. Cancelling the order and its vendor orders
        // used to leave any attached delivery sitting in PENDING_ASSIGNMENT
        // forever: an order nobody would ever fulfil, still presenting itself as
        // work awaiting a driver. They accumulated silently in the dispatch queue,
        // and one of them was offered to a driver during M26.3 verification.
        //
        // Scoped to deliveries not yet collected: once a driver has physically
        // picked goods up, cancelling the row would misrepresent what happened.
        // Payment authorization failure happens long before pickup, so in practice
        // this always matches — the guard is here so a future caller cannot use
        // this path to erase a delivery already in progress.
        await tx.orderDelivery.updateMany({
          where: {
            vendorOrder: { orderId },
            status: { in: ['PENDING_ASSIGNMENT', 'ASSIGNED', 'DRIVER_ACCEPTED', 'DRIVER_DECLINED'] },
          },
          data: {
            status: 'CANCELLED',
            cancelledAt: new Date(),
            cancellationReason: 'Order cancelled — payment authorization failed',
            // Take it out of the dispatch engine's reach as well as the queue.
            readyForDispatchAt: null,
            offerExpiresAt: null,
            assignedDriverProfileId: null,
            assignedVehicleId: null,
          },
        });
        await this.audit.record({ action: 'ORDER_RESERVATION_RELEASED', actorId: actor.userId, newValue: { orderId, reason: releaseReason } }, tx);
      }

      await tx.ledgerReference.updateMany({ where: { paymentId, status: 'PENDING' }, data: { status: 'VOID' } });
      await this.transition(tx, { id: paymentId, status: payment.status }, terminalStatus, actor.userId, { reason });
      await this.audit.record({ action: 'PAYMENT_AUTHORIZATION_FAILED', actorId: actor.userId, newValue: { paymentId, reason } }, tx);
    });
  }

  /**
   * Ensure the customer's WALLET `PaymentMethod` row exists — call this
   * BEFORE opening the caller's own booking transaction, never from inside
   * it (SHIPPING-E2E: the raw-500 root cause).
   *
   * `createForShipment`/`createForOrder` below each do their own
   * `tx.paymentMethod.upsert(...)` already, but Prisma's `upsert` is not one
   * atomic statement — it SELECTs, then branches to INSERT or UPDATE. On a
   * customer's FIRST EVER wallet-paid booking there is no existing row, so
   * two concurrently-submitted requests both SELECT-find-nothing and both
   * attempt INSERT; Postgres blocks the second on the unique
   * `(userId, type)` index until the first commits, then raises
   * `P2002` on the one that waited. That happened INSIDE the booking
   * transaction, so the whole transaction (and the shipment it was
   * creating) rolled back cleanly — no orphan — but the loser got a raw,
   * unmapped 500: `LedgerErrorFilter` is the only global exception filter
   * and it catches only `LedgerError`, not a bare Prisma error.
   *
   * Simply calling the SAME upsert earlier does not fix this by itself —
   * two concurrent callers of THIS method would still race each other the
   * identical way. What fixes it is absorbing that race here, once, outside
   * any transaction the caller cares about: whichever call loses learns the
   * row already exists, which is all it ever needed to know, and returns
   * normally instead of throwing. By the time the caller opens its own
   * booking transaction the row is committed and visible, so
   * `createForShipment`/`createForOrder`'s own upsert always takes the
   * UPDATE branch there — which cannot itself raise P2002 — for every
   * concurrent request, not just the winner.
   */
  async ensureWalletPaymentMethod(userId: string): Promise<void> {
    try {
      await this.prisma.paymentMethod.upsert({
        where: { userId_type: { userId, type: 'WALLET' } },
        update: {},
        create: { userId, type: 'WALLET', label: 'Platform wallet', isDefault: true },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return;
      throw e;
    }
  }

  /**
   * Take the EXCLUSIVE row lock on a customer's USER wallet account as the
   * VERY FIRST thing done to it inside a booking transaction — before ANY
   * row carrying a foreign key to it is inserted elsewhere in that SAME
   * transaction (`createForShipment`/`createForOrder`'s own WalletHold and
   * LedgerReference, both FK'd to this wallet).
   *
   * SHIPPING-E2E — a second, pre-existing raw-500 found verifying the
   * PaymentMethod-race fix above, confirmed LIVE in production for a REPEAT
   * customer (one whose PaymentMethod row already exists, so that race
   * never fires for them at all): Postgres takes an implicit SHARE lock on
   * a row for every FK-referencing INSERT, held until the transaction ends.
   * `createForShipment`/`createForOrder` insert a WalletHold and a
   * LedgerReference against this wallet BEFORE `escrowInTx` ever runs, so
   * every concurrent booking by the SAME customer picks up that SHARE lock
   * early. When `escrowInTx`'s own `FOR UPDATE` (further below, UNCHANGED —
   * see its comment) then tries to upgrade to EXCLUSIVE, each concurrent
   * transaction is waiting on every OTHER one's still-held SHARE lock to
   * release — a genuine N-way deadlock (Postgres: "deadlock detected ...
   * ShareLock on transaction"), not a 2-row lock-ordering bug.
   *
   * The fix is not reordering around the upgrade — it is never creating a
   * SHARE lock in the first place. Call this BEFORE `createForShipment`/
   * `createForOrder`, so this transaction holds EXCLUSIVE on the wallet row
   * from its very first touch: every other concurrent transaction targeting
   * the SAME wallet blocks HERE, on this same early exclusive acquisition,
   * before it can create any FK-referencing row of its own — there is no
   * window left for a SHARE lock to be taken by a transaction that does not
   * already hold (or is not already queued for) the exclusive one. This
   * incidentally serialises a repeat customer's concurrent bookings end to
   * end, which on a money path is a feature, not a cost.
   *
   * `escrowInTx`'s OWN `FOR UPDATE` and its #540 post-lock status re-read
   * are left completely in place, untouched, in the same position relative
   * to each other — this method only adds an EARLIER acquisition of the
   * same lock, on the same row, by the same transaction. Postgres re-grants
   * a lock mode a transaction already holds on a row to itself without
   * blocking, so `escrowInTx`'s later `FOR UPDATE` becomes a same-transaction
   * no-op once this has already run — it does not weaken or relocate the
   * #540 enforcement check that follows it; if anything, the wallet's
   * status cannot change under a lock this transaction already exclusively
   * holds, from the moment this method returns.
   */
  async lockWalletForOrigination(tx: Tx, userId: string, currency: Currency): Promise<void> {
    const wallet = await this.ensureUserWallet(tx, userId, currency);
    await tx.$queryRaw`SELECT id FROM wallet_accounts WHERE id = ${wallet.id} FOR UPDATE`;
  }

  /**
   * The same thing as `createForOrder`, for a shipment.
   *
   * Deliberately the same shape: one Payment row, one soft hold, one planned
   * ledger reference, CREATED → PENDING. Everything downstream — authorization,
   * escrow, expiry, release, the audit trail — then works on a shipment payment
   * without knowing it is one, because there is only one payment machine.
   */
  async createForShipment(
    tx: Tx,
    shipment: { id: string; reference: string; userId: string; totalMinor: bigint; currency: Currency },
    actor: ActorContext,
  ) {
    const wallet = await this.ensureUserWallet(tx, shipment.userId, shipment.currency);
    const method = await tx.paymentMethod.upsert({
      where: { userId_type: { userId: shipment.userId, type: 'WALLET' } },
      update: {},
      create: { userId: shipment.userId, type: 'WALLET', label: 'Platform wallet', isDefault: true },
    });

    const payment = await tx.payment.create({
      data: {
        paymentNumber: genPaymentNumber(),
        shipmentId: shipment.id,
        userId: shipment.userId,
        amountMinor: shipment.totalMinor,
        currency: shipment.currency,
        status: 'CREATED',
        methodType: 'WALLET',
        paymentMethodId: method.id,
      },
    });
    await tx.paymentEvent.create({ data: { paymentId: payment.id, type: 'CREATED', toStatus: 'CREATED' } });
    await this.audit.record(
      { action: 'PAYMENT_CREATED', actorId: actor.userId, newValue: { paymentId: payment.id, shipmentId: shipment.id, reference: shipment.reference, amountMinor: money(shipment.totalMinor) } },
      tx,
    );

    const hold = await tx.walletHold.create({
      data: { paymentId: payment.id, walletAccountId: wallet.id, amountMinor: shipment.totalMinor, currency: shipment.currency, status: 'HELD' },
    });
    await tx.paymentEvent.create({
      data: { paymentId: payment.id, type: 'HOLD_CREATED', data: { holdId: hold.id, amountMinor: money(shipment.totalMinor) } },
    });
    await this.audit.record(
      { action: 'WALLET_HOLD_CREATED', actorId: actor.userId, newValue: { holdId: hold.id, paymentId: payment.id, amountMinor: money(shipment.totalMinor) } },
      tx,
    );

    await tx.ledgerReference.create({
      data: { paymentId: payment.id, walletAccountId: wallet.id, purpose: 'CUSTOMER_PAYMENT', direction: 'DEBIT', amountMinor: shipment.totalMinor, currency: shipment.currency, status: 'PENDING' },
    });

    await this.transition(tx, { id: payment.id, status: 'CREATED' }, 'PENDING', actor.userId, { reason: 'awaiting_processing' });
    return payment;
  }

  /**
   * Release soft holds whose payment never went anywhere.
   *
   * A soft hold is created at checkout as a statement of intent, before the
   * customer has authorized anything. If authorization then never happens — the
   * customer walked away, or, as happened in production, there was no funded way
   * to authorize at all — nothing ever released it. The reservation stayed on the
   * wallet permanently, and because the summary counted it, the customer was
   * shown money on hold that they did not have and could never get back.
   *
   * Sweeping them is not a cosmetic tidy-up. An unreleasable hold is a customer
   * looking at their own money and being told it is spoken for.
   *
   * Idempotent by construction: it only selects payments that are still in a
   * non-terminal state, and `failAuthorization` re-checks that inside the
   * transaction, so two sweeps racing cannot release the same hold twice —
   * `failAuthorization` claims `Order.reservationsReleasedAt` before touching
   * a hold or an item (MDF-1823), so the loser returns before either fires.
   */
  async expireStaleHolds(
    // Null actor means the scheduler did it. `AuditLog.actorId` is a foreign key
    // to users, so a made-up "system" string would violate it, fail the audit
    // write, roll the transaction back and quietly break the sweep every hour.
    actor: { userId: string | null },
    olderThanHours = 24,
  ): Promise<{ examined: number; expired: string[] }> {
    const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
    const stale = await this.prisma.payment.findMany({
      where: {
        status: { in: ['CREATED', 'PENDING'] },
        createdAt: { lt: cutoff },
        holds: { some: { status: 'HELD' } },
      },
      select: { id: true },
      take: 500,
    });

    const expired: string[] = [];
    for (const p of stale) {
      await this.failAuthorization(actor, p.id, 'payment_expired_unpaid', {
        terminalStatus: 'EXPIRED',
        releaseReason: 'expired_unpaid',
      });
      const after = await this.prisma.payment.findUnique({ where: { id: p.id }, select: { status: true } });
      if (after?.status === 'EXPIRED') expired.push(p.id);
    }
    return { examined: stale.length, expired };
  }

  /** Guarded payment state transition + event + audit. */
  private async transition(
    tx: Tx,
    payment: { id: string; status: PaymentStatus },
    to: PaymentStatus,
    actorId: string | null,
    data?: Record<string, unknown>,
  ) {
    if (!canTransitionPayment(payment.status, to)) {
      throw new ConflictException(`Illegal payment transition ${payment.status} → ${to}.`);
    }
    await tx.payment.update({
      where: { id: payment.id },
      data: { status: to, authorizedAt: to === 'AUTHORIZED' ? new Date() : undefined },
    });
    await tx.paymentEvent.create({ data: { paymentId: payment.id, type: 'STATE_CHANGED', fromStatus: payment.status, toStatus: to, data: data as Prisma.InputJsonValue } });
    await this.audit.record(
      { action: 'PAYMENT_STATE_CHANGED', actorId, previousValue: { status: payment.status }, newValue: { status: to } },
      tx,
    );
  }

  /** The customer's USER/BZD wallet account (created at registration; find-or-create). */
  private async ensureUserWallet(tx: Tx, userId: string, currency: Currency) {
    const existing = await tx.walletAccount.findFirst({ where: { userId, type: 'USER', currency } });
    if (existing) return existing;
    return tx.walletAccount.create({ data: { userId, type: 'USER', currency } });
  }

  // ===========================================================================
  // Customer reads (self-scoped)
  // ===========================================================================

  async listOwn(userId: string) {
    const rows = await this.prisma.payment.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        order: { select: { orderNumber: true, itemCount: true } },
        shipment: { select: { reference: true, service: true } },
        holds: true,
      },
    });
    return rows.map((p) => this.cardShape(p));
  }

  async getOwn(userId: string, id: string) {
    const p = await this.prisma.payment.findUnique({ where: { id }, ...PAYMENT_DETAIL_INCLUDE });
    if (!p || p.userId !== userId) throw new NotFoundException('Payment not found.');
    return this.detailShape(p);
  }

  async statusOwn(userId: string, id: string) {
    const p = await this.prisma.payment.findUnique({ where: { id }, select: { id: true, userId: true, paymentNumber: true, status: true } });
    if (!p || p.userId !== userId) throw new NotFoundException('Payment not found.');
    return { id: p.id, paymentNumber: p.paymentNumber, status: p.status };
  }

  async forOrder(userId: string, orderId: string) {
    const p = await this.prisma.payment.findUnique({ where: { orderId }, ...PAYMENT_DETAIL_INCLUDE });
    if (!p || p.userId !== userId) throw new NotFoundException('Payment not found.');
    return this.detailShape(p);
  }

  // ===========================================================================
  // Admin reads (read-only; `payments.read`)
  // ===========================================================================

  async adminList() {
    const rows = await this.prisma.payment.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        order: { select: { orderNumber: true } },
        shipment: { select: { reference: true } },
        user: { select: { firstName: true, lastName: true, email: true } },
        holds: true,
      },
    });
    return rows.map((p) => ({
      id: p.id,
      paymentNumber: p.paymentNumber,
      // Exactly one of these is set; the CHECK constraint guarantees it.
      resourceType: p.orderId ? ('ORDER' as const) : ('SHIPMENT' as const),
      resourceRef: p.order?.orderNumber ?? p.shipment?.reference ?? null,
      orderNumber: p.order?.orderNumber ?? null,
      shipmentReference: p.shipment?.reference ?? null,
      status: p.status,
      methodType: p.methodType,
      amountMinor: money(p.amountMinor),
      currency: p.currency,
      customer: `${p.user.firstName} ${p.user.lastName}`,
      customerEmail: p.user.email,
      holds: p.holds.map((h) => ({ status: h.status, amountMinor: money(h.amountMinor) })),
      createdAt: p.createdAt,
    }));
  }

  async adminGet(id: string) {
    const p = await this.prisma.payment.findUnique({
      where: { id },
      include: { ...PAYMENT_DETAIL_INCLUDE.include, user: { select: { firstName: true, lastName: true, email: true } } },
    });
    if (!p) throw new NotFoundException('Payment not found.');
    return { ...this.detailShape(p), customer: { name: `${p.user.firstName} ${p.user.lastName}`, email: p.user.email } };
  }

  /**
   * Wallet holds reserved against a customer for longer than the given
   * threshold — money never captured into escrow and never given back. This
   * is a READ ONLY preview for the stale-hold sweep: it does not release,
   * expire or otherwise touch a single row.
   *
   * Server-side filtered (status + age) and server-side counted (`count()`
   * run against the same `where` as the page, in the same `Promise.all`), so
   * the total can never be a count of the rows that happened to be returned —
   * the defect a client-side count over `GET /admin/payments` (200 rows, any
   * status, no filter) would have had once volume passed 200.
   *
   * "Reserved" defaults to HELD + AUTHORIZED — the two WalletHoldStatus values
   * `summary()` already treats as still outstanding against the wallet.
   * RELEASED is terminal and is never stale.
   */
  async adminListStaleHolds(opts: { status?: 'HELD' | 'AUTHORIZED'; olderThanHours: number; page: number; pageSize: number }) {
    const cutoff = new Date(Date.now() - opts.olderThanHours * 60 * 60 * 1000);
    const where: Prisma.WalletHoldWhereInput = {
      status: opts.status ? opts.status : { in: ['HELD', 'AUTHORIZED'] },
      heldAt: { lt: cutoff },
    };
    const [total, rows] = await Promise.all([
      this.prisma.walletHold.count({ where }),
      this.prisma.walletHold.findMany({
        where,
        // Oldest (most stale) first — the rows an operator should act on soonest.
        orderBy: { heldAt: 'asc' },
        skip: (opts.page - 1) * opts.pageSize,
        take: opts.pageSize,
        include: {
          walletAccount: { select: { userId: true, user: { select: { firstName: true, lastName: true, email: true } } } },
          payment: {
            select: {
              id: true,
              paymentNumber: true,
              status: true,
              orderId: true,
              shipmentId: true,
              order: { select: { orderNumber: true } },
              shipment: { select: { reference: true } },
            },
          },
        },
      }),
    ]);
    return {
      total,
      page: opts.page,
      pageSize: opts.pageSize,
      holds: rows.map((h) => ({
        id: h.id,
        status: h.status,
        amountMinor: money(h.amountMinor),
        currency: h.currency,
        heldAt: h.heldAt,
        ageHours: Math.floor((Date.now() - h.heldAt.getTime()) / (60 * 60 * 1000)),
        walletAccountId: h.walletAccountId,
        // The owning account, resolved by name/email so an administrator can
        // act without ever copying an internal id — same shape adminList/
        // adminGet above already resolve a payment's customer with.
        customer: h.walletAccount.user ? `${h.walletAccount.user.firstName} ${h.walletAccount.user.lastName}` : null,
        customerEmail: h.walletAccount.user?.email ?? null,
        payment: {
          id: h.payment.id,
          paymentNumber: h.payment.paymentNumber,
          status: h.payment.status,
          resourceType: h.payment.orderId ? ('ORDER' as const) : ('SHIPMENT' as const),
          resourceRef: h.payment.order?.orderNumber ?? h.payment.shipment?.reference ?? null,
        },
      })),
    };
  }

  // ===========================================================================
  // Serialization
  // ===========================================================================

  private cardShape(p: {
    id: string;
    paymentNumber: string;
    status: string;
    methodType: string;
    amountMinor: bigint;
    currency: string;
    createdAt: Date;
    order: { orderNumber: string; itemCount: number } | null;
    shipment?: { reference: string; service: string } | null;
    holds: Array<{ status: string; amountMinor: bigint }>;
  }) {
    return {
      id: p.id,
      paymentNumber: p.paymentNumber,
      // A payment belongs to an order or a shipment, never both.
      resourceType: p.order ? ('ORDER' as const) : ('SHIPMENT' as const),
      resourceRef: p.order?.orderNumber ?? p.shipment?.reference ?? null,
      orderNumber: p.order?.orderNumber ?? null,
      shipmentReference: p.shipment?.reference ?? null,
      itemCount: p.order?.itemCount ?? null,
      status: p.status,
      methodType: p.methodType,
      amountMinor: money(p.amountMinor),
      currency: p.currency,
      holdStatus: p.holds[0]?.status ?? null,
      createdAt: p.createdAt,
    };
  }

  private detailShape(p: PaymentWithDetail) {
    return {
      id: p.id,
      paymentNumber: p.paymentNumber,
      status: p.status,
      methodType: p.methodType,
      amountMinor: money(p.amountMinor),
      currency: p.currency,
      authorizedAt: p.authorizedAt,
      createdAt: p.createdAt,
      resourceType: p.orderId ? ('ORDER' as const) : ('SHIPMENT' as const),
      order: p.order
        ? { id: p.order.id, orderNumber: p.order.orderNumber, itemCount: p.order.itemCount, totalMinor: money(p.order.totalMinor), vendorOrders: p.order.vendorOrders.map((vo) => ({ id: vo.id, orderNumber: vo.orderNumber, businessName: vo.vendorProfile.businessName, subtotalMinor: money(vo.subtotalMinor) })) }
        : null,
      shipment: p.shipment
        ? { id: p.shipment.id, reference: p.shipment.reference, service: p.shipment.service, status: p.shipment.status, totalMinor: money(p.shipment.quotedTotalMinor) }
        : null,
      holds: p.holds.map((h) => ({ id: h.id, status: h.status, amountMinor: money(h.amountMinor), currency: h.currency, heldAt: h.heldAt, authorizedAt: h.authorizedAt, releasedAt: h.releasedAt, releaseReason: h.releaseReason, walletTransactionId: h.walletTransactionId })),
      ledgerReferences: p.ledgerRefs.map((l) => ({ id: l.id, purpose: l.purpose, direction: l.direction, amountMinor: money(l.amountMinor), status: l.status, walletTransactionId: l.walletTransactionId })),
      events: p.events.map((e) => ({ type: e.type, fromStatus: e.fromStatus, toStatus: e.toStatus, createdAt: e.createdAt })),
    };
  }
}

const PAYMENT_DETAIL_INCLUDE = {
  include: {
    order: { select: { id: true, orderNumber: true, itemCount: true, totalMinor: true, vendorOrders: { select: { id: true, orderNumber: true, subtotalMinor: true, vendorProfile: { select: { businessName: true } } } } } },
    shipment: { select: { id: true, reference: true, service: true, status: true, quotedTotalMinor: true } },
    holds: { orderBy: { createdAt: 'asc' as const } },
    ledgerRefs: true,
    events: { orderBy: { createdAt: 'asc' as const } },
  },
} satisfies { include: Prisma.PaymentInclude };

type PaymentWithDetail = Prisma.PaymentGetPayload<typeof PAYMENT_DETAIL_INCLUDE>;
