import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { assertBalanced, buildTransfer, signedAmount, type DraftTransaction } from '@bmpl/wallet';
import type { Currency, Prisma, WalletAccount, WalletAccountType } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { FinancialActivationService } from './financial-activation.service';
import { NotificationsService } from '../notifications/notifications.service';

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaService;
const money = (v: bigint) => Number(v);

/**
 * The description that identifies a self-issued UAT credit, and therefore what
 * counts against a person's own allowance. Distinct from "Administrative Test
 * Credit", which an administrator grants and which does NOT consume it.
 */
export const SELF_SERVICE_TEST_CREDIT = 'Self-Service Test Credit';

/**
 * MDF-512. `adminTestCredit`'s fallback idempotency window when the caller
 * supplies no explicit key: two requests landing in the same
 * `ADMIN_TEST_CREDIT_WINDOW_MS` bucket collide on the transaction reference
 * and the second replays the first's credit rather than posting a second
 * one. A deliberate second grant made after the window elapses still posts
 * normally. See `adminTestCredit`'s own comment for why this — rather than
 * a purely state-derived reference — is the right shape for money an
 * administrator may legitimately grant twice on purpose.
 */
export const ADMIN_TEST_CREDIT_WINDOW_MS = 10_000;

/**
 * WALLET-P2P-API. Shaped from the CALLER's point of view — the sender sees
 * SENT plus the recipient's name, the recipient sees RECEIVED plus the
 * sender's name. `counterpartyName` is "First L." only; nothing else about
 * the other party ever leaves the server through this shape — including
 * `reference`, which until MDF-1148 was found to violate exactly this: it
 * carried the OTHER party's internal user id and idempotency key, raw. It
 * is now an opaque, generated-for-display code (`uniquePublicReference`),
 * never derived from either party's identity or key material, so stating
 * this invariant and having it hold are the same thing again.
 */
export interface TransferReceipt {
  transactionId: string;
  reference: string | null;
  direction: 'SENT' | 'RECEIVED';
  amountMinor: number;
  currency: Currency;
  status: string;
  counterpartyName: string;
  note: string | null;
  postedAt: Date | null;
  isTest: boolean;
  replayed?: true;
}

/**
 * Persistence layer for the double-entry ledger — the FIRST real money movement
 * (M12). Reuses the `@bmpl/wallet` primitives (`assertBalanced`) so the balancing rules live in one place. Every
 * posted transaction MUST net to zero, and real-money movement is gated
 * centrally inside `postTransaction` by FinancialActivationService.
 */
@Injectable()
export class WalletService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly activation: FinancialActivationService,
  ) {}

  /** Derived balance (minor units) = Σ signed ledger entries. The source of truth. */
  async balanceMinor(accountId: string, db: Db = this.prisma): Promise<bigint> {
    const entries = await db.walletLedgerEntry.findMany({ where: { accountId }, select: { direction: true, amountMinor: true } });
    return entries.reduce((sum, e) => sum + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
  }

  /**
   * MDF-777 exclusion #3 (financial reporting). NOT a replacement for
   * `balanceMinor` above — a USER wallet's balance must keep counting a
   * test-funded customer's own simulation money; that money is genuinely
   * theirs to spend inside the sandbox. This exists only for a pooled SYSTEM
   * account (escrow, platform fees) read for financial reporting, where
   * simulation and real money both land in the one account and reporting
   * needs to see only the real share. `transaction.isTest` is a direct FK on
   * `WalletLedgerEntry`, already indexed (`@@index([isTest, createdAt])` on
   * `WalletTransaction`) for exactly this read.
   */
  async realBalanceMinor(accountId: string, db: Db = this.prisma): Promise<bigint> {
    const entries = await db.walletLedgerEntry.findMany({
      where: { accountId, transaction: { isTest: false } },
      select: { direction: true, amountMinor: true },
    });
    return entries.reduce((sum, e) => sum + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
  }

  /** Get-or-create a SYSTEM account (e.g. escrow) for a currency (userId = null). */
  async ensureSystemAccount(type: WalletAccountType, currency: Currency, tx: Tx): Promise<WalletAccount> {
    const existing = await tx.walletAccount.findFirst({ where: { type, userId: null, currency } });
    return existing ?? tx.walletAccount.create({ data: { type, currency } });
  }

  /** Get-or-create a user's USER wallet account for a currency (settlement payee). */
  async ensureUserAccount(userId: string, currency: Currency, tx: Tx): Promise<WalletAccount> {
    const existing = await tx.walletAccount.findFirst({ where: { userId, type: 'USER', currency } });
    return existing ?? tx.walletAccount.create({ data: { userId, type: 'USER', currency } });
  }

  /**
   * Persist a BALANCED transaction + its ledger entries and update cached
   * balances. `reference` is unique → duplicate posts collide (P2002), giving
   * ledger-level idempotency.
   *
   * MDF-1148 (finding A): `reference` is whatever shape the caller needed for
   * ITS OWN collision-safety (for a transfer, literally
   * `transfer:<senderUserId>:<idempotencyKey>`) and must never be sent to a
   * client. `publicReference`, generated here for EVERY posted transaction
   * regardless of type, is the one that can be — see `uniquePublicReference`.
   *
   * THE ACTIVATION GATE LIVES HERE and nowhere else. There is no "enabled"
   * argument a caller could pass or forget: a posting of REAL money
   * (`isTest = false`) is refused unless the server-side activation control
   * says real money may move (FinancialActivationService). Simulation money
   * (`isTest = true`) is not governed by it. `isTest` is REQUIRED so a
   * forgotten flag is a compile error rather than silently "real".
   */
  async postTransaction(tx: Tx, draft: DraftTransaction & { reference: string }, isTest: boolean) {
    if (!isTest) {
      await this.activation.assertRealMoneyAllowed({
        type: draft.type,
        reference: draft.reference,
        currency: draft.currency,
        amountMinor: draft.lines.filter((l) => l.direction === 'DEBIT').reduce((a, l) => a + l.amountMinor, 0n),
      });
    }
    assertBalanced(draft); // throws LedgerError unless debits == credits, net 0
    const publicReference = await this.uniquePublicReference(tx);
    const transaction = await tx.walletTransaction.create({
      data: {
        type: draft.type,
        status: 'POSTED',
        currency: draft.currency,
        // Inherited from the account owner by the caller, never from a request.
        isTest,
        reference: draft.reference,
        publicReference,
        description: draft.description ?? null,
        postedAt: new Date(),
        entries: { create: draft.lines.map((l) => ({ accountId: l.accountId, direction: l.direction, amountMinor: l.amountMinor })) },
      },
      include: { entries: true },
    });
    for (const line of draft.lines) {
      await tx.walletAccount.update({ where: { id: line.accountId }, data: { cachedBalanceMinor: { increment: signedAmount(line) } } });
    }
    return transaction;
  }

  /**
   * A short, human-quotable reference for anything this service posts — the
   * value a customer or support agent can actually read out, as opposed to
   * `reference` above, which is the idempotency write-guard and must never
   * leave the server. Same alphabet and collision discipline as every other
   * `BML-…` reference in this repo (shipment tracking codes, passenger
   * ticket/booking codes): a reference names exactly one thing anywhere in
   * the product, so — matching exactly how a ticket/booking reference also
   * checks against `shipment` — this checks uniqueness against `shipment`
   * too, not only against this table. A shipment's own reference is 8 FREE
   * characters with no fixed sub-letter, so it could otherwise coincide with
   * the fixed `W` this format always starts with.
   */
  private async uniquePublicReference(tx: Tx): Promise<string> {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
    for (let attempt = 0; attempt < 8; attempt++) {
      const body = Array.from({ length: 7 }, () => alphabet[randomInt(0, alphabet.length)]).join('');
      const reference = `BML-W${body}`;
      const [asTransaction, asShipment] = await Promise.all([
        tx.walletTransaction.findUnique({ where: { publicReference: reference }, select: { id: true } }),
        tx.shipment.findUnique({ where: { reference }, select: { id: true } }),
      ]);
      if (!asTransaction && !asShipment) return reference;
    }
    throw new BadRequestException('Could not allocate a transaction reference. Please try again.');
  }

  // ---- Funding ----

  /**
   * Put money into a user's wallet.
   *
   * Posts a real, balanced TOPUP through the same engine everything else uses:
   * the customer's account is CREDITED and the topup clearing account is
   * DEBITED. There is no shortcut here — no direct balance write, no ledger
   * bypass — because the whole point of a rehearsal is to exercise the
   * accounting, not to route around it.
   *
   * `isTest` is read from the USER, never from the caller. A customer cannot
   * hand us a flag that mints them money.
   */
  async topUp(
    userId: string,
    amountMinor: bigint,
    currency: Currency,
    opts: { reference: string; description: string; actorId?: string | null; forceIsTest?: boolean },
  ) {
    if (amountMinor <= 0n) throw new BadRequestException('Enter an amount greater than zero.');

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, isTest: true } });
    if (!user) throw new NotFoundException('Account not found.');

    const result = await this.prisma.$transaction(async (tx) => {
      const wallet = await this.ensureUserAccount(userId, currency, tx);
      if (wallet.status !== 'ACTIVE') throw new BadRequestException('This wallet is not active.');
      const clearing = await this.ensureSystemAccount('SYSTEM_TOPUP_CLEARING', currency, tx);

      const txn = await this.postTransaction(
        tx,
        {
          type: 'TOPUP',
          currency,
          // Unique, so a retried request lands once rather than twice.
          reference: opts.reference,
          description: opts.description,
          lines: [
            { accountId: wallet.id, direction: 'CREDIT', amountMinor },
            { accountId: clearing.id, direction: 'DEBIT', amountMinor },
          ],
        },
        // Simulation money is a property of the CREDIT, not of the recipient. An
        // administrative test credit to a real customer is still test money, and
        // marking it from the recipient's flag would file it as real.
        opts.forceIsTest ?? user.isTest,
      );
      return { txn, walletId: wallet.id };
    });

    await this.audit.record({
      action: 'WALLET_TOPUP_POSTED',
      // Absent and explicitly-none are different claims. Omitting the actor
      // means "the account holder did this themselves", which is right for a
      // self-service top-up. Passing null means "no signed-in person did this",
      // and collapsing that to the recipient would put Edward's name on a
      // movement he did not make.
      actorId: opts.actorId === null ? null : (opts.actorId ?? userId),
      targetUserId: userId,
      newValue: { walletTransactionId: result.txn.id, amountMinor: money(amountMinor), currency, isTest: opts.forceIsTest ?? user.isTest },
    });
    return this.summary(userId, currency);
  }

  /**
   * Credit a wallet with clearly-labelled simulation money, on an
   * administrator's authority.
   *
   * This exists so a real person can exercise a real checkout without a real
   * payment rail. Everything about it is deliberately visible: it posts a
   * balanced TOPUP through the ordinary ledger (no balance is written
   * directly), the transaction is marked as test money regardless of who
   * receives it, the description says what it is in words, and the audit row
   * names the administrator and their reason.
   *
   * The recipient's own `isTest` flag is untouched — a real customer stays a
   * real customer; only this credit is simulated.
   */
  /**
   * `actorId` is the administrator who authorised this. It may be null in
   * exactly one situation: an owner-authorised maintenance operation carried
   * out while the Admin console is unreachable, where there genuinely is no
   * signed-in administrator to name. Null records that honestly rather than
   * crediting the action to someone who did not perform it — it does not
   * relax the HTTP route, which still requires `wallet.credit_test` and always
   * passes the authenticated caller.
   */
  async adminTestCredit(
    actorId: string | null,
    userId: string,
    amountMinor: bigint,
    reason: string,
    currency: Currency = 'BZD',
    idempotencyKey?: string,
  ) {
    if (amountMinor <= 0n) throw new BadRequestException('Enter an amount greater than zero.');
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new NotFoundException('Account not found.');

    // MDF-512 (two defences, parity with selfServiceTestCredit's own pair —
    // see that method's comment): a FOR UPDATE row lock below serialises
    // concurrent grants to the same wallet, and this reference is the second
    // line. It deliberately does NOT copy selfServiceTestCredit's
    // state-derived reference: a cap makes a repeat illegitimate there, but
    // an administrator may legitimately grant the same amount to the same
    // user twice, on purpose, as two separate decisions. An explicit
    // caller-supplied key (once a UI sends one) makes that exact-once. With
    // no key, a short wall-clock bucket still refuses the accidental
    // double-click this exists to close, while a deliberate second grant a
    // few seconds later still posts normally.
    const reference = idempotencyKey
      ? `admin-test-credit:${userId}:key:${idempotencyKey}`
      : `admin-test-credit:${userId}:${amountMinor}:${actorId ?? 'owner'}:${Math.floor(Date.now() / ADMIN_TEST_CREDIT_WINDOW_MS)}`;

    let replay = false;
    const result = await this.prisma
      .$transaction(async (tx) => {
        const wallet = await this.ensureUserAccount(userId, currency, tx);
        if (wallet.status !== 'ACTIVE') throw new BadRequestException('This wallet is not active.');
        // Parity with selfServiceTestCredit: taken BEFORE the post, so two
        // simultaneous grants to the same wallet serialise rather than race.
        await tx.$queryRaw`SELECT id FROM wallet_accounts WHERE id = ${wallet.id} FOR UPDATE`;

        // The bucketed reference above is NOT a dedupe guarantee on its own:
        // two requests 1ms apart can straddle a bucket boundary, get two
        // DIFFERENT references, and both legitimately post — a probabilistic
        // gap on money, and "never happens" is not a probability. This read
        // is the deterministic layer: it runs only once the row lock above
        // is held, so a second racer can never reach it until the first has
        // committed, and it therefore always sees the first credit — no
        // boundary, no window of luck. Skipped when an explicit key was
        // supplied, because that key is already exact-once on its own.
        if (!idempotencyKey) {
          const recent = await tx.walletTransaction.findFirst({
            where: {
              type: 'TOPUP',
              currency,
              reference: { startsWith: `admin-test-credit:${userId}:${amountMinor}:${actorId ?? 'owner'}:` },
              createdAt: { gte: new Date(Date.now() - ADMIN_TEST_CREDIT_WINDOW_MS) },
            },
            orderBy: { createdAt: 'desc' },
          });
          if (recent) {
            replay = true;
            return { txn: recent, walletId: wallet.id };
          }
        }

        const clearing = await this.ensureSystemAccount('SYSTEM_TOPUP_CLEARING', currency, tx);
        const txn = await this.postTransaction(
          tx,
          {
            type: 'TOPUP',
            currency,
            reference,
            description: 'Administrative Test Credit',
            lines: [
              { accountId: wallet.id, direction: 'CREDIT', amountMinor },
              { accountId: clearing.id, direction: 'DEBIT', amountMinor },
            ],
          },
          // Always simulation money regardless of who receives it — same
          // rule topUp applies via forceIsTest, inlined here because the
          // lock has to sit inside this same transaction.
          true,
        );

        // MDF-1730: the recipient previously learned about this only by
        // noticing their balance changed. Same placement and reasoning as
        // transferFunds' WALLET_TRANSFER_RECEIVED notification above — in-tx,
        // recipient only (the administrator already gets a 2xx receipt for
        // the action they just took), and naturally skipped on both replay
        // paths below since this line is never reached for either.
        await this.notifications.notifyUsers(
          [userId],
          {
            type: 'SYSTEM',
            category: 'PAYMENT',
            event: 'WALLET_TEST_CREDIT_GRANTED',
            title: 'Test credit added',
            body: 'An administrator added test credit to your wallet.',
            data: { walletTransactionId: txn.id },
          },
          tx,
        );

        return { txn, walletId: wallet.id };
      })
      .catch(async (err: unknown) => {
        // The owner named this explicitly: a losing racer must never surface
        // as a raw 500. Unlike selfServiceTestCredit (where a collision is a
        // refusal — "you already claimed your cap"), a collision here is an
        // idempotent REPLAY: the administrator already authorised exactly
        // this credit, so the honest answer is to hand back the SAME credit
        // that posted, not a new one and not an error.
        if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
          const existing = await this.prisma.walletTransaction.findUnique({ where: { reference } });
          if (existing) {
            replay = true;
            const wallet = await this.prisma.walletAccount.findFirstOrThrow({ where: { userId, type: 'USER', currency } });
            return { txn: existing, walletId: wallet.id };
          }
        }
        throw err;
      });

    if (!replay) {
      // Same shape topUp() records for every TOPUP, inlined here because
      // this path no longer calls topUp() (the row lock has to live inside
      // the same transaction as the post). actorId is passed directly
      // (not topUp's `opts.actorId === null ? null : (opts.actorId ?? userId)`
      // guard) because this parameter is typed `string | null` and can never
      // be `undefined` at this call site — identical result, not a
      // regression.
      await this.audit.record({
        action: 'WALLET_TOPUP_POSTED',
        actorId,
        targetUserId: userId,
        newValue: { walletTransactionId: result.txn.id, amountMinor: money(amountMinor), currency, isTest: true },
      });
      await this.audit.record({
        action: 'WALLET_TEST_FUNDING_GRANTED',
        actorId,
        targetUserId: userId,
        reason,
        newValue: {
          amountMinor: money(amountMinor),
          currency,
          reason,
          label: 'Administrative Test Credit',
          // Says which door this came through, so a null actor reads as a
          // recorded fact rather than missing data.
          source: actorId ? 'ADMIN_CONSOLE' : 'OWNER_AUTHORIZED_MAINTENANCE',
        },
      });
    }
    // MDF-854: an admin test-credit returned only a wallet summary — no way
    // to reconcile this ONE call to the ONE ledger transaction it posted (or
    // replayed). `publicReference` already exists on every WalletTransaction
    // (see `postTransaction`'s own comment, and `shapeTransferReceipt`'s
    // identical use of it) — this is a new caller of an existing field, not
    // a new mechanism.
    return { ...(await this.summary(userId, currency)), transactionId: result.txn.id, reference: result.txn.publicReference };
  }

  /**
   * TEMPORARY UAT FEATURE — MUST BE DISABLED BEFORE COMMERCIAL LAUNCH.
   *
   * Simulation money a person puts into their OWN wallet so they can exercise
   * Marketplace and Shipping without a payment rail, an administrator, or
   * working email. The recipient is always the caller: this method takes a user
   * id from the session and nothing from the request body, so there is no field
   * to tamper with to fund somebody else.
   *
   * The cap is CUMULATIVE and per person — spending does not restore headroom.
   * Getting that right under concurrency is the whole difficulty, because a
   * plain "read the total, then post" is the same check-then-act shape that let
   * a BZ$30 wallet buy three BZ$15 parcels earlier in this project. Two
   * defences, either of which is sufficient:
   *
   *   1. The wallet row is locked FOR UPDATE before the total is read, so two
   *      simultaneous claims serialise and the second sees the first's credit.
   *   2. The transaction reference is derived from how much has already been
   *      granted, and references are unique. Two racers that somehow computed
   *      the same figure would collide on the index rather than both post.
   *
   * Everything else is the ordinary engine: a balanced TOPUP through
   * `postTransaction`, marked test money, no balance column written anywhere.
   */
  async selfServiceTestCredit(userId: string, amountMinor: bigint, capMinor: bigint, currency: Currency = 'BZD') {
    if (amountMinor <= 0n) throw new BadRequestException('Enter an amount greater than zero.');

    const result = await this.prisma.$transaction(async (tx) => {
      const wallet = await this.ensureUserAccount(userId, currency, tx);
      if (wallet.status !== 'ACTIVE') throw new BadRequestException('This wallet is not active.');
      // Serialises concurrent claims on this wallet. Taken BEFORE the total is
      // read, which is the only ordering that makes the read trustworthy.
      await tx.$queryRaw`SELECT id FROM wallet_accounts WHERE id = ${wallet.id} FOR UPDATE`;

      const granted = await this.selfServiceGrantedMinor(userId, wallet.id, tx);
      const remaining = capMinor - granted;
      if (remaining <= 0n) {
        throw new ConflictException('Your test credit has already been issued.');
      }
      const credit = amountMinor < remaining ? amountMinor : remaining;

      const clearing = await this.ensureSystemAccount('SYSTEM_TOPUP_CLEARING', currency, tx);
      const txn = await this.postTransaction(
        tx,
        {
          type: 'TOPUP',
          currency,
          // Derived from what has already been granted, so a replayed request
          // lands on a reference that already exists and collides.
          reference: `self-service-test-credit:${userId}:${granted}`,
          description: SELF_SERVICE_TEST_CREDIT,
          lines: [
            { accountId: wallet.id, direction: 'CREDIT', amountMinor: credit },
            { accountId: clearing.id, direction: 'DEBIT', amountMinor: credit },
          ],
        },
        // Always simulation money, whoever receives it. The recipient's own
        // account classification is NOT read here and NOT changed: a real
        // person stays a real person and only this credit is simulated.
        true,
      );
      return { txn, walletId: wallet.id, credit, grantedAfter: granted + credit };
    }).catch((err: unknown) => {
      // The unique reference is the second line of defence, and it has to fail
      // in a way the caller can read. A racer that got past the lock — a second
      // API instance, say — collides on the index, and without this that
      // surfaces as a 500 rather than "you already have your credit". Same
      // outcome as the lock, said properly.
      if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
        throw new ConflictException('Your test credit has already been issued.');
      }
      throw err;
    });

    await this.audit.record({
      action: 'WALLET_SELF_SERVICE_TEST_FUNDING_GRANTED',
      // The person asked for their own test credit, so they are honestly the
      // actor. No administrator was involved and none is named.
      actorId: userId,
      targetUserId: userId,
      reason: 'Temporary UAT wallet funding',
      newValue: {
        walletId: result.walletId,
        walletTransactionId: result.txn.id,
        amountMinor: money(result.credit),
        currency,
        source: 'SELF_SERVICE_UAT',
        cumulativeMinor: money(result.grantedAfter),
      },
    });

    return {
      transactionId: result.txn.id,
      creditedMinor: money(result.credit),
      cumulativeMinor: money(result.grantedAfter),
      remainingMinor: money(capMinor - result.grantedAfter),
      wallet: await this.summary(userId, currency),
    };
  }

  /**
   * How much self-service test credit this person has already been issued.
   *
   * Counts only SELF-SERVICE credits, identified by description. An
   * administrator's grant is a different thing with a different audit action,
   * and must not eat into somebody's UAT allowance — Edward's BZ$80 stays his.
   */
  async selfServiceGrantedMinor(userId: string, walletId?: string, db: Db = this.prisma): Promise<bigint> {
    const accountId = walletId ?? (await db.walletAccount.findFirst({ where: { userId, type: 'USER', currency: 'BZD' }, select: { id: true } }))?.id;
    if (!accountId) return 0n;
    const entries = await db.walletLedgerEntry.findMany({
      where: {
        accountId,
        direction: 'CREDIT',
        transaction: { type: 'TOPUP', description: SELF_SERVICE_TEST_CREDIT },
      },
      select: { amountMinor: true },
    });
    return entries.reduce((sum, e) => sum + e.amountMinor, 0n);
  }

  /**
   * Is this wallet holding simulation money?
   *
   * True when every credit it has ever received was test money. That is the
   * honest way to classify what leaves it: simulation money is a property of
   * the MONEY, not of the person holding it. A real customer who was given
   * BZ$250 of UAT credit is still a real customer, but the BZ$250 they spend is
   * still simulated, and recording its escrow movement as real revenue is how
   * a rehearsal contaminates the books.
   *
   * A single real credit makes this false, so it turns itself off the day a
   * genuine funding rail is connected — no flag to remember to flip.
   */
  async isTestFunded(accountId: string, db: Db = this.prisma): Promise<boolean> {
    const [testCredits, realCredits] = await Promise.all([
      db.walletLedgerEntry.count({ where: { accountId, direction: 'CREDIT', transaction: { isTest: true } } }),
      db.walletLedgerEntry.count({ where: { accountId, direction: 'CREDIT', transaction: { isTest: false } } }),
    ]);
    return testCredits > 0 && realCredits === 0;
  }

  /**
   * How the money for this payment was classified when it went into escrow.
   *
   * Every later movement of the same money — releasing it, settling it, paying
   * the driver out of it — mirrors this rather than re-deriving it, so one
   * decision is made once and the whole chain agrees with itself.
   */
  async escrowIsTest(paymentId: string, db: Db = this.prisma): Promise<boolean> {
    const hold = await db.walletTransaction.findFirst({
      where: { reference: `payment:${paymentId}:auth` },
      select: { isTest: true },
    });
    return hold?.isTest ?? false;
  }

  // ---- Transfers (WALLET-P2P-API) ----

  /**
   * Resolve a transfer recipient by their exact email address — the ONLY
   * identifier this feature accepts (no partial search, no autocomplete, no
   * phone lookup: the owner's ruling). Eligibility is a single condition,
   * checked in one query so every reason to refuse gets the SAME answer:
   * `status !== 'ACTIVE'` covers both a suspended account and the
   * DEACTIVATED status a real self-service deletion (MDF-924) leaves behind,
   * and `deletedAt` is the structural marker that same path sets. Collapsing
   * "not found", "suspended" and "ineligible" into one message is
   * deliberate — a sender must never be able to tell which of the three they
   * hit for somebody else's email address.
   *
   * Deliberately does NOT call `ensureUserAccount`: a lookup is a read, and a
   * read must not materialise a wallet row for someone who has never had
   * one. Only the real movement in `transferFunds` below does that, exactly
   * as every other funding path already only touches `WalletAccount` on an
   * actual movement.
   */
  async lookupTransferRecipient(email: string): Promise<{ recipientUserId: string; displayName: string }> {
    const recipient = await this.prisma.user.findFirst({
      where: { email, status: 'ACTIVE', deletedAt: null },
      select: { id: true, firstName: true, lastName: true },
    });
    if (!recipient) {
      throw new NotFoundException('No eligible BML account for that email address.');
    }
    return { recipientUserId: recipient.id, displayName: this.displayName(recipient) };
  }

  /**
   * The first user-to-user ledger movement BML has ever posted. Same engine
   * as every other wallet write — a balanced TRANSFER through
   * `postTransaction`, no balance written directly — with three things that
   * are specific to moving money between two PEOPLE rather than between a
   * person and a system account:
   *
   *   1. Debited against AVAILABLE balance (ledger minus active HELD
   *      reservations), never raw balance. A transfer that outran an escrow
   *      hold would strand the payment that hold exists to protect.
   *   2. Both account rows are locked FOR UPDATE in a DETERMINISTIC order
   *      (sorted account ids, not call-argument order) before either
   *      balance is read, so two opposite-direction transfers racing the
   *      same pair of wallets serialise instead of deadlocking.
   *   3. Idempotent on `reference = transfer:<senderUserId>:<idempotencyKey>`
   *      — `WalletTransaction.reference`'s own unique index. A BYTE-EQUAL
   *      retry with the same key replays the ORIGINAL receipt, never a
   *      second movement and never a raw 500 — same shape as
   *      `adminTestCredit`'s P2002 handling above. MDF-1148 (finding B): the
   *      same key reused for a DIFFERENT amount or recipient is REFUSED
   *      (409), not silently answered with the wrong receipt — see
   *      `resolveTransferReplay`.
   *
   * `isTest` is read from the SENDER's funds (`isTestFunded`), never from
   * the request and never from either party's own `User.isTest` flag — the
   * same rule `topUp`'s own comment states: simulation money is a property
   * of the MOVEMENT, not of whoever receives it. The recipient's `isTest`
   * flag is never read and never written here.
   */
  async transferFunds(
    senderUserId: string,
    dto: { recipientUserId: string; amountMinor: number; idempotencyKey: string; note?: string },
    currency: Currency = 'BZD',
  ): Promise<TransferReceipt> {
    const amountMinor = BigInt(dto.amountMinor);
    if (amountMinor <= 0n) throw new BadRequestException('Enter an amount greater than zero.');
    if (dto.recipientUserId === senderUserId) throw new BadRequestException('You cannot send money to yourself.');

    // Same eligibility test as lookupTransferRecipient, under the SAME
    // "unknown recipient" answer — a recipient id obtained from a prior
    // lookup that has since become ineligible must not quietly still work.
    const recipient = await this.prisma.user.findFirst({
      where: { id: dto.recipientUserId, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    if (!recipient) throw new NotFoundException('Unknown recipient.');

    const reference = `transfer:${senderUserId}:${dto.idempotencyKey}`;

    // MDF-1148 (finding B): resolved BEFORE taking any lock or re-checking
    // balance. A plain sequential retry — Oscar's web client retries a
    // dropped connection with the identical key AND body on purpose
    // (`CONFIRM_RETRY_DELAYS_MS`, apps/web/app/wallet/send/page.tsx) — must
    // replay successfully even if the sender's balance has since moved
    // (including to exactly zero, the case the original transfer itself
    // would have left it in); checking the balance again first would
    // refuse that retry as "insufficient", which is the wrong answer to a
    // transfer that already succeeded. A mismatched reuse is refused here
    // too, which covers the common (non-racing) case of Stanley's finding.
    const early = await this.resolveTransferReplay(reference, amountMinor, dto.recipientUserId);
    if (early) {
      return this.shapeTransferReceipt(early.transactionId, senderUserId, true);
    }

    let replay = false;
    const result = await this.prisma
      .$transaction(async (tx) => {
        const senderWallet = await this.ensureUserAccount(senderUserId, currency, tx);
        const recipientWallet = await this.ensureUserAccount(dto.recipientUserId, currency, tx);

        if (senderWallet.status !== 'ACTIVE') throw new BadRequestException('Your wallet is not active.');
        if (recipientWallet.status !== 'ACTIVE') {
          throw new BadRequestException("That recipient's wallet is not active.");
        }

        // Deterministic order — NOT argument order — so a simultaneous
        // transfer running the opposite direction between this same pair of
        // wallets takes the same two locks in the same sequence rather than
        // deadlocking against this one.
        const [firstId, secondId] = [senderWallet.id, recipientWallet.id].sort();
        await tx.$queryRaw`SELECT id FROM wallet_accounts WHERE id = ${firstId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM wallet_accounts WHERE id = ${secondId} FOR UPDATE`;

        const available = await this.transferAvailableMinor(senderWallet.id, tx);
        if (amountMinor > available) {
          throw new BadRequestException('You do not have enough available balance for this transfer.');
        }

        const isTest = await this.isTestFunded(senderWallet.id, tx);

        // A transfer never mixes simulation and real money in one wallet.
        // Simulation money must not land in a wallet that holds real money (it
        // would then be spendable as real), and real money must not land in a
        // wallet that holds simulation money (it would be filed as test). Refused
        // whatever the activation gate says. Not reachable today (no real-money
        // funding path exists); it keeps the ledger honest if one ever does.
        const [recipientRealCredits, recipientTestCredits] = await Promise.all([
          tx.walletLedgerEntry.count({ where: { accountId: recipientWallet.id, direction: 'CREDIT', transaction: { isTest: false } } }),
          tx.walletLedgerEntry.count({ where: { accountId: recipientWallet.id, direction: 'CREDIT', transaction: { isTest: true } } }),
        ]);
        if ((isTest && recipientRealCredits > 0) || (!isTest && recipientTestCredits > 0)) {
          throw new ConflictException('This transfer cannot be completed between these two wallets.');
        }

        const txn = await this.postTransaction(
          tx,
          // `reference` is always supplied above — `buildTransfer`'s own
          // return type just doesn't know that, since it accepts an
          // optional one for callers who post without one.
          buildTransfer({
            type: 'TRANSFER',
            currency,
            fromAccountId: senderWallet.id,
            toAccountId: recipientWallet.id,
            amountMinor,
            reference,
            description: dto.note,
          }) as DraftTransaction & { reference: string },
          isTest,
        );

        // Recipient only — the sender already gets a 2xx receipt for the
        // action they just took, and notifying them of their own transfer
        // would be noise. In-tx: a notification for a post that then rolls
        // back (caught by the P2002 replay branch below) must never exist.
        const sender = await tx.user.findUniqueOrThrow({ where: { id: senderUserId }, select: { firstName: true, lastName: true } });
        await this.notifications.notifyUsers(
          [dto.recipientUserId],
          {
            type: 'SYSTEM',
            category: 'PAYMENT',
            event: 'WALLET_TRANSFER_RECEIVED',
            title: 'Money received',
            body: `${this.displayName(sender)} sent you money. It's been credited to your wallet.`,
            data: { walletTransactionId: txn.id },
          },
          tx,
        );

        return { transactionId: txn.id };
      })
      .catch(async (err: unknown) => {
        // A genuine RACE on the unique reference — two requests reached the
        // insert concurrently and both passed the early check above before
        // either had written anything. The loser resolves it exactly the
        // same way the early check does (match → replay, mismatch → 409),
        // since by the time we get here the winner has already committed.
        if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
          const existing = await this.resolveTransferReplay(reference, amountMinor, dto.recipientUserId);
          if (existing) {
            replay = true;
            return existing;
          }
        }
        throw err;
      });

    if (!replay) {
      await this.audit.record({
        action: 'WALLET_TRANSACTION_POSTED',
        actorId: senderUserId,
        newValue: { walletTransactionId: result.transactionId, type: 'TRANSFER' },
      });
    }

    return this.shapeTransferReceipt(result.transactionId, senderUserId, replay);
  }

  /**
   * A transfer receipt the caller is party to — sender or recipient, nothing
   * else. Anyone else gets the SAME 404 a nonexistent id gets, never a 403:
   * a 403 would confirm the transfer exists. Scoped to `type: 'TRANSFER'` so
   * this route cannot be used to peek at a non-transfer transaction's detail
   * by id.
   */
  async getTransferReceipt(userId: string, transactionId: string): Promise<TransferReceipt> {
    const t = await this.prisma.walletTransaction.findUnique({ where: { id: transactionId }, select: { id: true, type: true } });
    if (!t || t.type !== 'TRANSFER') throw new NotFoundException('Wallet transaction not found.');
    return this.shapeTransferReceipt(transactionId, userId, false);
  }

  /**
   * Spendable balance for a transfer debit: ledger balance minus soft HELD
   * reservations, floored at zero — the same "available" formula `summary()`
   * reports to the customer. Deliberately NOT a call to `summary()`, which
   * always reads via `this.prisma` outside any transaction; this runs
   * against the SAME transaction client that just took the row lock above,
   * so it can never see a pre-lock, possibly-stale balance. AUTHORIZED holds
   * need no separate subtraction here — unlike a HELD hold, an AUTHORIZED
   * one has already left the ledger balance this reads.
   */
  private async transferAvailableMinor(accountId: string, tx: Tx): Promise<bigint> {
    const ledgerBalance = await this.balanceMinor(accountId, tx);
    const held = await tx.walletHold.aggregate({
      where: { walletAccountId: accountId, status: 'HELD' },
      _sum: { amountMinor: true },
    });
    const soft = held._sum.amountMinor ?? 0n;
    const raw = ledgerBalance - soft;
    return raw > 0n ? raw : 0n;
  }

  /** "First L." — first name plus last-initial only. Nothing else about a
   *  counterparty ever leaves the server through a transfer-related
   *  response — see `TransferReceipt`'s own doc comment for the one place
   *  this was false (MDF-1148) and what makes it true again. */
  private displayName(u: { firstName: string; lastName: string }): string {
    return `${u.firstName} ${u.lastName.charAt(0)}.`;
  }

  /**
   * MDF-1148 (finding B). Looks up whatever already posted under this
   * transfer `reference`, if anything, and decides what that means for THIS
   * request:
   *
   *   - no row posted yet          → null, caller proceeds to post normally.
   *   - row posted, SAME amount
   *     and SAME recipient         → `{ transactionId }` — a byte-equal
   *                                   retry; replay it, no new work, no
   *                                   balance re-check.
   *   - row posted, a DIFFERENT
   *     amount or recipient        → throws ConflictException. The same key
   *                                   was already used for a different
   *                                   transfer; refused, not silently
   *                                   answered with the wrong receipt. The
   *                                   message never states the original
   *                                   amount or counterparty — the caller
   *                                   has just proven they don't know what
   *                                   this key actually did.
   *
   * Deliberately compares ONLY amount and recipient, never `note` — a
   * legitimate retry of an otherwise-identical request must never be
   * refused over something like whitespace/trim differences in free text.
   *
   * Called twice from `transferFunds`: once BEFORE the posting transaction
   * (the common case — a plain sequential retry, resolved without ever
   * re-checking the sender's balance, which may have genuinely moved since
   * the original post), and once from the `$transaction`'s own `.catch` for
   * the rarer genuine concurrent race, where two requests both passed the
   * first check before either had written anything. Same logic both times —
   * this is the only place that logic lives.
   */
  private async resolveTransferReplay(
    reference: string,
    amountMinor: bigint,
    recipientUserId: string,
  ): Promise<{ transactionId: string } | null> {
    const existing = await this.prisma.walletTransaction.findUnique({
      where: { reference },
      select: { id: true, entries: { select: { direction: true, amountMinor: true, account: { select: { userId: true } } } } },
    });
    if (!existing) return null;
    const credit = existing.entries.find((e) => e.direction === 'CREDIT');
    const matches = !!credit && credit.amountMinor === amountMinor && credit.account.userId === recipientUserId;
    if (!matches) {
      throw new ConflictException('This request key was already used for a different transfer.');
    }
    return { transactionId: existing.id };
  }

  /** Shared by `transferFunds` (a fresh post or a replay) and
   *  `getTransferReceipt` (a later read) so both return identically-shaped
   *  receipts built the same way. Throws the SAME "not found" the caller
   *  gets for an id that does not exist at all when they are not actually
   *  party to this transaction — see `getTransferReceipt`'s own comment on
   *  why that must never be a 403. */
  private async shapeTransferReceipt(transactionId: string, viewerUserId: string, replayed: boolean): Promise<TransferReceipt> {
    const t = await this.prisma.walletTransaction.findUniqueOrThrow({
      where: { id: transactionId },
      include: { entries: { include: { account: { select: { userId: true } } } } },
    });
    const mine = t.entries.find((e) => e.account.userId === viewerUserId);
    const theirs = t.entries.find((e) => e.account.userId !== viewerUserId);
    if (!mine || !theirs?.account.userId) {
      throw new NotFoundException('Wallet transaction not found.');
    }
    const counterparty = await this.prisma.user.findUniqueOrThrow({
      where: { id: theirs.account.userId },
      select: { firstName: true, lastName: true },
    });
    return {
      transactionId: t.id,
      // MDF-1148 finding A: NEVER t.reference — that is the sender's
      // idempotency key, raw. publicReference is the opaque, support-quotable
      // stand-in, identical for both sides since both read the same row.
      reference: t.publicReference,
      direction: mine.direction === 'CREDIT' ? 'RECEIVED' : 'SENT',
      amountMinor: money(mine.amountMinor),
      currency: t.currency,
      status: t.status,
      counterpartyName: this.displayName(counterparty),
      note: t.description,
      postedAt: t.postedAt,
      isTest: t.isTest,
      ...(replayed ? { replayed: true as const } : {}),
    };
  }

  // ---- Reads ----

  /**
   * What the customer sees on the Wallet screen.
   *
   * Three numbers that have to add up, and mean what they say:
   *
   *   available — what can be spent right now
   *   on hold   — committed to orders in flight
   *   total     — the two together
   *
   * The subtlety is that a wallet hold has two lives. A HELD hold is intent
   * only: no money has moved, so the funds are still sitting in the ledger
   * balance and must be SUBTRACTED to get what is genuinely spendable. An
   * AUTHORIZED hold has already been debited into escrow, so it has left the
   * balance and must be ADDED BACK to show the customer their money still
   * exists. Getting this wrong in either direction shows somebody the wrong
   * number about their own money.
   */
  async summary(userId: string, currency: Currency = 'BZD') {
    const wallet = await this.prisma.walletAccount.findFirst({ where: { userId, type: 'USER', currency } });
    if (!wallet) {
      return { currency, availableMinor: 0, onHoldMinor: 0, totalMinor: 0, status: 'ACTIVE' as const, exists: false };
    }
    const ledgerBalance = await this.balanceMinor(wallet.id);
    const holds = await this.prisma.walletHold.groupBy({
      by: ['status'],
      where: { walletAccountId: wallet.id, status: { in: ['HELD', 'AUTHORIZED'] } },
      _sum: { amountMinor: true },
    });
    const sum = (status: string) => holds.find((h) => h.status === status)?._sum.amountMinor ?? 0n;
    const soft = sum('HELD');
    const escrowed = sum('AUTHORIZED');

    const raw = ledgerBalance - soft;
    const available = raw > 0n ? raw : 0n;

    // A soft hold reserves money the customer HAS. It cannot reserve money that
    // was never there, and reporting it as though it could is how a customer
    // with an empty wallet came to be shown "On hold BZ$55.00 · Total BZ$55.00"
    // — money that did not exist, could not be spent, and could not be got back.
    // Holds are therefore reported only up to the balance that backs them; any
    // excess is an unbacked reservation, which `expireStaleHolds` clears.
    const backedSoft = soft < ledgerBalance ? soft : ledgerBalance > 0n ? ledgerBalance : 0n;

    return {
      currency,
      availableMinor: money(available),
      onHoldMinor: money(backedSoft + escrowed),
      // What the customer actually has: their ledger balance plus anything
      // already moved into escrow on their behalf.
      totalMinor: money((ledgerBalance > 0n ? ledgerBalance : 0n) + escrowed),
      status: wallet.status,
      exists: true,
    };
  }

  /** The customer's own transaction history, newest first, server-paginated. */
  async listForUser(userId: string, pagination: { page?: number; pageSize?: number } = {}) {
    const page = pagination.page ?? 1;
    const pageSize = pagination.pageSize ?? 20;
    const where: Prisma.WalletTransactionWhereInput = { entries: { some: { account: { userId } } } };
    const [rows, total] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where,
        // Two keys, not one. createdAt is not unique - transactions posted in the
        // same millisecond have no defined order, so with skip/take a tied row
        // could repeat on one page and vanish from the next. id breaks every tie.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { entries: { include: { account: { select: { id: true, type: true, userId: true } } } } },
      }),
      this.prisma.walletTransaction.count({ where }),
    ]);

    // WALLET-P2P-API: the counterparty's name on a TRANSFER row, so history
    // can read "Sent to Pamela B." / "Received from Edward B." instead of a
    // bare "TRANSFER". Batched once for the whole page rather than one
    // query per row. Deliberately does NOT rename or reuse the existing
    // `direction: IN|OUT` field below — that field already carries the sign
    // for every transaction type, not just TRANSFER, and the contract this
    // satisfies needs only the name to go with it.
    const counterpartyIds = new Set<string>();
    for (const t of rows) {
      if (t.type !== 'TRANSFER') continue;
      const theirs = t.entries.find((e) => e.account.userId !== userId);
      if (theirs?.account.userId) counterpartyIds.add(theirs.account.userId);
    }
    const counterparties = counterpartyIds.size
      ? await this.prisma.user.findMany({ where: { id: { in: [...counterpartyIds] } }, select: { id: true, firstName: true, lastName: true } })
      : [];
    const counterpartyNameById = new Map(counterparties.map((u) => [u.id, this.displayName(u)]));

    return {
      rows: rows.map((t) => {
        const mine = t.entries.filter((e) => e.account.userId === userId);
        // Signed from the CUSTOMER's point of view: a credit to their account is
        // money in, a debit is money out. The raw entries are symmetrical; the
        // customer only cares about their own side of them.
        const signedMinor = mine.reduce((acc, e) => acc + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
        const theirs = t.type === 'TRANSFER' ? t.entries.find((e) => e.account.userId !== userId) : undefined;
        const counterpartyName = theirs?.account.userId ? counterpartyNameById.get(theirs.account.userId) ?? null : null;
        return {
          id: t.id,
          type: t.type,
          status: t.status,
          currency: t.currency,
          description: t.description,
          isTest: t.isTest,
          signedMinor: money(signedMinor),
          direction: signedMinor >= 0n ? ('IN' as const) : ('OUT' as const),
          counterpartyName,
          postedAt: t.postedAt,
          createdAt: t.createdAt,
        };
      }),
      total,
      page,
      pageSize,
    };
  }


  /** A wallet transaction the caller is party to (owns one of the entry accounts). */
  async getForUser(userId: string, transactionId: string) {
    const t = await this.prisma.walletTransaction.findUnique({
      where: { id: transactionId },
      include: { entries: { include: { account: { select: { id: true, type: true, userId: true, currency: true } } } } },
    });
    if (!t || !t.entries.some((e) => e.account.userId === userId)) throw new NotFoundException('Wallet transaction not found.');
    return this.shape(t, userId);
  }

  async adminList() {
    const rows = await this.prisma.walletTransaction.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { entries: { include: { account: { select: { type: true, userId: true } } } } },
    });
    return rows.map((t) => this.shape(t));
  }

  /**
   * The fraud/security lever over an EXISTING state: WalletAccountStatus has
   * carried LOCKED since the wallet shipped, and the movement paths already
   * refuse a non-ACTIVE wallet — this is the authorized, audited way to SET
   * it, which never existed. Addressed by USER (the fraud subject is a
   * person, and that is the id an administrator can actually see), flipping
   * every USER wallet the person holds; system, clearing and escrow accounts
   * are the ledger's own plumbing and are unreachable from here.
   *
   * What this deliberately is NOT: a balance operation. No ledger entry is
   * posted, no hold is touched, no amount is read or written. Locking
   * removes the wallet's permission to ORIGINATE new movement — spend
   * authorization, top-up, test credit — and money already authorized keeps
   * moving on its existing rails. SUSPENDED is a different state with no
   * product semantics defined; this lever refuses to walk through it rather
   * than quietly defining them.
   */
  async setUserWalletLock(
    actor: { userId: string; ipAddress?: string | null; sessionId?: string | null },
    targetUserId: string,
    action: 'lock' | 'unlock',
    reason: string,
  ) {
    const from = action === 'lock' ? 'ACTIVE' : 'LOCKED';
    const to = action === 'lock' ? 'LOCKED' : 'ACTIVE';
    const accounts = await this.prisma.walletAccount.findMany({
      where: { userId: targetUserId, type: 'USER' },
      select: { id: true, status: true, currency: true },
    });
    if (accounts.length === 0) throw new NotFoundException('This user has no wallet account.');
    if (accounts.every((a) => a.status === 'SUSPENDED')) {
      throw new BadRequestException('This wallet is suspended; suspension is not managed by the lock control.');
    }
    const result = await this.prisma.$transaction(async (tx) => {
      // Conditional, like every status transition: only wallets in the
      // expected state move, so a concurrent change loses instead of being
      // silently overwritten, and a double-lock refuses instead of writing
      // a second, misleading audit row.
      const changed = await tx.walletAccount.updateMany({
        where: { userId: targetUserId, type: 'USER', status: from },
        data: { status: to },
      });
      if (changed.count === 0) {
        throw new BadRequestException(
          action === 'lock' ? 'This wallet is not active, so there is nothing to lock.' : 'This wallet is not locked.',
        );
      }
      await this.audit.record(
        {
          action: 'WALLET_ACCOUNT_STATUS_CHANGED',
          actorId: actor.userId,
          targetUserId,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
          reason,
          previousValue: { status: from },
          newValue: { status: to, action, reason, walletAccountsChanged: changed.count },
        },
        tx,
      );
      // BMPL-232 (owner ruling 4): this is a real, auditable security event —
      // a fraud/security lever already flipped by an admin, not a heuristic
      // guess — so it is exactly what ADMIN_SECURITY_ALERT exists for. Every
      // holder of wallet.lock (SUPER_ADMIN only) is told, including the actor:
      // the point is that no lock/unlock happens without every other holder
      // of the same lever knowing it occurred.
      await this.notifications.notifyAdmins(
        'wallet.lock',
        {
          type: 'SECURITY',
          category: 'SECURITY',
          event: 'ADMIN_SECURITY_ALERT',
          title: action === 'lock' ? 'Wallet locked' : 'Wallet unlocked',
          body: `A user's wallet was ${action === 'lock' ? 'locked' : 'unlocked'} as a fraud/security control. Reason: ${reason}`,
          data: { targetUserId, action, reason },
        },
        tx,
      );
      return changed.count;
    });
    return { userId: targetUserId, status: to, walletAccountsChanged: result };
  }

  /**
   * Escrow + system account balances (read-only).
   *
   * MDF-777 exclusion #3: each SYSTEM_* type is a single pooled row per
   * currency (`ensureSystemAccount` above never creates a second one), shared
   * by every transaction regardless of `isTest` — `cachedBalanceMinor` is
   * incremented unconditionally on every posted transaction, real or test.
   * The admin reconciliation tiles already hit this same gap and close it by
   * reading `realBalanceMinor` instead of the raw cached column
   * (`settlement.service.ts`'s `reconciliation()`); this list reuses the same
   * method so it agrees with those tiles rather than showing simulation
   * money unlabeled next to real.
   */
  async adminAccounts() {
    const rows = await this.prisma.walletAccount.findMany({ where: { userId: null }, orderBy: { type: 'asc' } });
    return Promise.all(
      rows.map(async (a) => ({
        id: a.id,
        type: a.type,
        currency: a.currency,
        status: a.status,
        cachedBalanceMinor: money(await this.realBalanceMinor(a.id)),
      })),
    );
  }

  /**
   * One person's own wallet account(s) (read-only).
   *
   * Addressed by USER id, symmetric with `setUserWalletLock` above — an
   * administrator deciding whether to lock a wallet needs to SEE its status
   * without firing the lock/unlock endpoint itself to probe it, which would
   * post a real audit row and alert every `wallet.lock` holder just to look.
   * Includes the balance deliberately: knowing whether there is money in the
   * wallet is part of the same decision as knowing whether it is locked.
   *
   * A user with no wallet account returns an empty array, not a 404 — this is
   * a normal, unremarkable state (plenty of accounts never transact), not a
   * fault.
   */
  async adminAccountsForUser(userId: string) {
    const rows = await this.prisma.walletAccount.findMany({ where: { userId, type: 'USER' }, orderBy: { currency: 'asc' } });
    return rows.map((a) => ({ id: a.id, type: a.type, currency: a.currency, status: a.status, cachedBalanceMinor: money(a.cachedBalanceMinor) }));
  }

  /**
   * @param viewerUserId the customer reading this, when there is exactly one.
   *   Given it, `isCustomer` means "this entry is YOUR wallet"; without it (the
   *   admin list, which has no single viewer) it keeps its older, weaker meaning
   *   of "some user's wallet rather than a system account".
   */
  private shape(t: {
    id: string; type: string; status: string; currency: string; isTest: boolean; publicReference: string | null; description: string | null; postedAt: Date | null; createdAt: Date;
    entries: Array<{ id: string; direction: string; amountMinor: bigint; account: { type: string; userId: string | null } }>;
  }, viewerUserId?: string) {
    return {
      id: t.id,
      type: t.type,
      status: t.status,
      currency: t.currency,
      // Whether this is simulation money. Operations has to be able to tell a
      // UAT credit from a real movement at a glance, and the description alone
      // ("Self-Service Test Credit") relies on reading the words carefully.
      isTest: t.isTest,
      // MDF-1148 finding A: never the raw idempotency `reference` column —
      // see `postTransaction`'s own comment. This is the generic detail
      // shape `getForUser`/`adminList` both route through, same rule as
      // `shapeTransferReceipt`.
      reference: t.publicReference,
      description: t.description,
      postedAt: t.postedAt,
      createdAt: t.createdAt,
      // "Is this MY wallet", not merely "is this somebody's wallet". The customer
      // detail page prints "Your wallet" for a true entry, so the weaker test
      // would mislabel a second person's wallet. WALLET-P2P-API is the
      // user-to-user movement this was originally written ahead of — this
      // method still isn't the one that shapes a transfer for a customer
      // (that's `shapeTransferReceipt`, which needs a counterparty NAME, not
      // just this boolean), but `getForUser`/`adminList` still route through
      // here for a TRANSFER row same as any other type, so the distinction
      // below is live now, not merely pre-emptive.
      entries: t.entries.map((e) => ({ direction: e.direction, amountMinor: money(e.amountMinor), accountType: e.account.type, isCustomer: viewerUserId ? e.account.userId === viewerUserId : !!e.account.userId })),
      balanced: t.entries.reduce((s, e) => s + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n) === 0n,
    };
  }
}
