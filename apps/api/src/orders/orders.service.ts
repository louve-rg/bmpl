import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { CheckoutInput } from '@bmpl/validation';
import { DELIVERY_STAGE_LABELS, deliveryStage, type DeliveryStatus } from '@bmpl/shared';
import { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { InventoryService } from '../products/inventory.service';
import { ProductImagesService } from '../products/product-images.service';
import { OwnershipService } from '../products/ownership.service';
import { effectiveUnitPrice } from '../products/pricing.util';
import { PaymentsService } from '../payments/payments.service';
import { DeliveryPricingService } from '../delivery/delivery.pricing';
import { StorageService } from '../storage/storage.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { assertSameIdempotentRequest, hashIdempotentRequest } from '../common/idempotency-request-hash.util';

export interface ActorContext {
  userId: string;
  ipAddress?: string | null;
  sessionId?: string | null;
}

const money = (v: bigint) => Number(v);
const CHECKOUT_SCOPE = 'checkout';

// WS1-CHECKOUT-INTEGRITY (cart race): the loser of the cart-row lock race
// (see runCheckout) throws this instead of returning normally, carrying the
// order the winner already created, so checkout() can answer it the same
// honest way as an idempotency replay — never a bare 409 or empty-cart error.
class CartAlreadyCheckedOutError extends Error {
  constructor(public readonly orderId: string) {
    super('Cart already checked out by a concurrent request');
  }
}

/** A validated, priced, reserved line grouped under its vendor (and, since
 *  BMPL-175, its chosen fulfilment origin) during checkout. */
interface CheckoutLine {
  vendorProfileId: string;
  // Which vendor location this line reserved against — null for a product
  // that has not adopted per-location tracking (the overwhelming majority
  // today; see InventoryService.chooseLocation). Lines sharing one
  // (vendorProfileId, originLocationId) pair become ONE VendorOrder.
  originLocationId: string | null;
  productId: string;
  variantId: string | null;
  productTitle: string;
  variantTitle: string | null;
  sku: string | null;
  unitPriceMinor: bigint;
  quantity: number;
  subtotalMinor: bigint;
}

/** One VendorOrder-to-be: every line sharing a (vendor, origin) pair. */
const groupKey = (vendorProfileId: string, originLocationId: string | null) =>
  `${vendorProfileId}::${originLocationId ?? ''}`;

/**
 * Split `totalMinor` across `weights` so the outputs sum EXACTLY back to
 * `totalMinor` — no rounding dust created or destroyed (BMPL-351). This is
 * what keeps sum(OrderDelivery.feeMinor across a vendor's split origins)
 * equal to the ONE delivery fee actually charged and collected at
 * checkout: the customer is billed once per vendor, and settlement later
 * pays drivers out of exactly that pooled amount, never more.
 *
 * LARGEST-REMAINDER METHOD, DELIBERATELY, NOT "last share absorbs
 * whatever's left": floor every share, then hand the leftover minor units
 * (always fewer than weights.length, since each flooring loses strictly
 * less than one unit) one at a time to the shares with the LARGEST
 * fractional remainder. Flooring every share and dumping the WHOLE
 * remainder onto one arbitrary element (e.g. always the last, by
 * whatever order the caller's Map happens to iterate in) can leave a
 * heavily-weighted group with a near-zero share when a lighter group
 * absorbs a disproportionate chunk of the slack — the sum would still be
 * exact, but the DISTRIBUTION would misrepresent the weights it was
 * supposed to honour. Do not "simplify" this back to a plain round() or a
 * last-takes-remainder loop — both can pass a test built on an evenly-
 * divisible fee while silently breaking on one that is not (see this
 * function's own test for a fee that does NOT divide evenly).
 *
 * EVERY WEIGHT ZERO BUT A REAL TOTAL TO SPLIT: falls back to an EQUAL
 * split (same largest-remainder leftover pass, just on uniform weights)
 * rather than returning all zeros. Unreachable today — a group's subtotal
 * is always <= the pooled vendor subtotal it was drawn from, and the
 * free-delivery threshold is evaluated per VENDOR, so if every per-group
 * weight quoted free (0), the pooled quote already quoted free too and
 * `totalMinor` is 0 right alongside them. But that safety is a
 * COINCIDENCE of those two rules holding together, not something this
 * function can see — a future per-location threshold, a per-origin
 * promotion, or any non-monotonic rate would break it silently: an
 * all-zero return would drop the entire collected fee and
 * sum(feeMinor) would stop equaling what the customer actually paid,
 * with no error anywhere. An equal split preserves that invariant under
 * any future rule change this function doesn't know about, and can never
 * fail a live checkout the way throwing here could.
 */
export function allocateProportional(totalMinor: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 0) return [];
  const sumWeights = weights.reduce((s, w) => s + w, 0n);
  const [effWeights, effSum] = sumWeights === 0n ? [weights.map(() => 1n), BigInt(weights.length)] : [weights, sumWeights];
  const floors = effWeights.map((w) => (totalMinor * w) / effSum);
  const remainders = effWeights.map((w) => (totalMinor * w) % effSum);
  let leftover = totalMinor - floors.reduce((s, f) => s + f, 0n);
  const shares = [...floors];
  const byRemainderDesc = remainders
    .map((r, i) => i)
    .sort((a, b) => (remainders[b]! > remainders[a]! ? 1 : remainders[b]! < remainders[a]! ? -1 : a - b));
  for (const i of byRemainderDesc) {
    if (leftover <= 0n) break;
    shares[i] = shares[i]! + 1n;
    leftover -= 1n;
  }
  return shares;
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly inventory: InventoryService,
    private readonly images: ProductImagesService,
    private readonly ownership: OwnershipService,
    private readonly payments: PaymentsService,
    private readonly deliveryPricing: DeliveryPricingService,
    private readonly storage: StorageService,
    private readonly dispatch: DispatchService,
  ) {}

  // ===========================================================================
  // Checkout — cart → order graph, atomically (one transaction)
  // ===========================================================================

  async checkout(actor: ActorContext, dto: CheckoutInput, idempotencyKey?: string) {
    // WS1-CHECKOUT-INTEGRITY (requestHash): a replayed key with a DIFFERENT
    // body must be refused, not silently replayed as if it meant the
    // original request — identity (userId, scope, key) alone isn't enough.
    // Mirrors shipment.service.ts's `create()` exactly; see
    // `idempotency-request-hash.util.ts`.
    const requestHash = idempotencyKey ? hashIdempotentRequest(dto) : null;

    // Idempotency fast path: a completed key replays the original order/payment
    // instead of creating duplicates (safe under distributed retries).
    if (idempotencyKey) {
      const existing = await this.prisma.idempotencyKey.findUnique({
        where: { userId_scope_key: { userId: actor.userId, scope: CHECKOUT_SCOPE, key: idempotencyKey } },
      });
      if (existing?.resultOrderId) {
        assertSameIdempotentRequest(existing.requestHash, requestHash);
        await this.audit.record({ action: 'IDEMPOTENCY_KEY_REPLAYED', actorId: actor.userId, newValue: { scope: CHECKOUT_SCOPE, orderId: existing.resultOrderId } });
        return this.getOwn(actor.userId, existing.resultOrderId, true);
      }
      if (existing) throw new ConflictException('A checkout with this idempotency key is already in progress.');
    }

    let orderId: string;
    try {
      orderId = await this.runCheckout(actor, dto, idempotencyKey, requestHash);
    } catch (e) {
      // Concurrent duplicate: the unique (user, scope, key) lost the race.
      if (idempotencyKey && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const existing = await this.prisma.idempotencyKey.findUnique({
          where: { userId_scope_key: { userId: actor.userId, scope: CHECKOUT_SCOPE, key: idempotencyKey } },
        });
        if (existing?.resultOrderId) {
          assertSameIdempotentRequest(existing.requestHash, requestHash);
          return this.getOwn(actor.userId, existing.resultOrderId, true);
        }
        throw new ConflictException('A duplicate checkout is already in progress.');
      }
      // WS1-CHECKOUT-INTEGRITY (cart race): lost the cart-row lock race —
      // another request already checked out this exact cart. Same honest
      // answer as an idempotency replay: the real order, flagged replayed.
      // If THIS loser also supplied an idempotency key, it must still get
      // the different-body refusal, not a silent replay of a request it
      // never actually made — look up that key's own row (present only if
      // the winner happened to share it) and compare hashes exactly as the
      // other two replay sites do. A winner with no key, or a different
      // key (the ordinary two-tabs case), leaves no row to find here, so
      // this is skipped and the replay is simply honest.
      if (e instanceof CartAlreadyCheckedOutError) {
        if (idempotencyKey) {
          const existing = await this.prisma.idempotencyKey.findUnique({
            where: { userId_scope_key: { userId: actor.userId, scope: CHECKOUT_SCOPE, key: idempotencyKey } },
          });
          if (existing) assertSameIdempotentRequest(existing.requestHash, requestHash);
        }
        return this.getOwn(actor.userId, e.orderId, true);
      }
      throw e;
    }
    return this.getOwn(actor.userId, orderId);
  }

  private async runCheckout(actor: ActorContext, dto: CheckoutInput, idempotencyKey?: string, requestHash?: string | null): Promise<string> {
    const choiceByVendor = new Map(dto.vendors.map((v) => [v.vendorProfileId, v]));

    // SHIPPING-E2E — same fix as `ShipmentService.create`'s `payNow` path, for
    // the identical pair of races `PaymentsService.createForOrder`'s own
    // comment flags: a customer's FIRST-EVER wallet-paid checkout could race
    // two concurrent `paymentMethod.upsert`s into a raw P2002 500, and a
    // REPEAT customer's concurrent wallet-paid checkouts could deadlock
    // Postgres at `escrowInTx`'s `FOR UPDATE` — confirmed LIVE on unmodified
    // `main` by reproducing both with real concurrent HTTP checkouts.
    // `ensureWalletPaymentMethod` runs before this transaction opens, same as
    // shipping.
    if (dto.payWithWallet) {
      await this.payments.ensureWalletPaymentMethod(actor.userId);
    }

    const orderId = await this.prisma.$transaction(async (tx) => {
      // WS1-CHECKOUT-INTEGRITY (cart race): lock the cart row BEFORE reading
      // it, so a second concurrent checkout for the SAME cart blocks here
      // instead of reading the same non-empty items this transaction is
      // about to consume and clear. Authority at the lock, not at the
      // caller — same shape as escrowInTx's wallet-row lock. An idempotency
      // key cannot close this race: two independent browser tabs supply
      // two different, equally legitimate keys, so a key-scoped check is
      // right to allow both; only consuming the CART itself, once, does.
      await tx.$queryRaw`SELECT id FROM carts WHERE "userId" = ${actor.userId} FOR UPDATE`;
      const cart = await tx.cart.findUnique({ where: { userId: actor.userId }, include: { items: { orderBy: { createdAt: 'asc' } } } });
      if (!cart) throw new BadRequestException('Your cart is empty.');
      if (cart.items.length === 0) {
        // Lost the race: another transaction already consumed this exact
        // cart (cleared its items and set lastOrderId, in the same commit)
        // between this request arriving and the lock being granted.
        // lastOrderId can only be stale-empty here if the cart was simply
        // never filled — not a race, the ordinary empty-cart case.
        if (cart.lastOrderId) throw new CartAlreadyCheckedOutError(cart.lastOrderId);
        throw new BadRequestException('Your cart is empty.');
      }

      // Reserve the idempotency key up front — a concurrent duplicate hits the
      // unique constraint here (→ P2002, handled by the caller).
      const idemRow = idempotencyKey
        ? await tx.idempotencyKey.create({ data: { userId: actor.userId, scope: CHECKOUT_SCOPE, key: idempotencyKey, status: 'IN_PROGRESS', requestHash } })
        : null;

      // ---- Validate every line, recompute price, reserve inventory ----
      const linesByGroup = new Map<string, CheckoutLine[]>();
      for (const item of cart.items) {
        const product = await tx.product.findUnique({
          where: { id: item.productId },
          include: {
            vendorProfile: { select: { id: true, approvalStatus: true, storeStatus: true } },
            variants: { where: { isActive: true }, select: { id: true } },
          },
        });
        if (!product) throw new ConflictException('A product in your cart is no longer available.');
        if (product.status !== 'PUBLISHED') throw new ConflictException(`"${product.title}" is no longer available.`);
        if (product.vendorProfile.approvalStatus !== 'APPROVED') {
          throw new ConflictException(`The store for "${product.title}" is not currently active.`);
        }
        // MDF-216: CLOSED means temporarily not accepting NEW orders - it does
        // not revoke approval and must not touch any already-placed order
        // (fulfillment/pickup paths never read storeStatus). Checked here,
        // the one place every checkout line passes through.
        if (product.vendorProfile.storeStatus === 'CLOSED') {
          throw new ConflictException(`The store for "${product.title}" is currently closed and not accepting new orders.`);
        }

        let variant: { id: string; sku: string | null; priceMinor: bigint | null; salePriceMinor: bigint | null } | null = null;
        let variantTitle: string | null = null;
        if (item.variantId) {
          const v = await tx.productVariant.findUnique({
            where: { id: item.variantId },
            include: { inventory: true, optionValues: { select: { optionValue: { select: { value: true, option: { select: { position: true } } } } } } },
          });
          if (!v || v.productId !== item.productId || !v.isActive) {
            throw new ConflictException(`A selected option for "${product.title}" is unavailable.`);
          }
          variant = v;
          const optionLabel =
            v.optionValues
              .map((ov) => ov.optionValue)
              .sort((a, b) => a.option.position - b.option.position)
              .map((ov) => ov.value)
              .join(' / ') || null;
          // Snapshot the variant's marketplace title (displayName → option label),
          // so the order permanently shows the variant the customer purchased.
          variantTitle = v.displayName?.trim() || optionLabel;
        } else if (product.variants.length > 0) {
          throw new ConflictException(`"${product.title}" requires an option to be selected.`);
        }

        const unitPriceMinor = effectiveUnitPrice(product, variant);

        // Final inventory validation + reservation (skipped for untracked/unlimited).
        const inv = item.variantId
          ? await this.inventory.rowFor(item.productId, item.variantId, tx)
          : await this.inventory.rowFor(item.productId, null, tx);
        // BMPL-175: which location (if any) this line reserved against —
        // chosen BEFORE reserving, exactly once, against exactly one row.
        let originLocationId: string | null = null;
        if (inv && !inv.unlimited) {
          const pick = await this.inventory.chooseLocation(inv, item.quantity, tx);
          if (!pick.adopted) {
            // Legacy single-bucket path — byte-for-byte what this did before BMPL-175.
            const a = this.inventory.availability(inv);
            if (!a.allowBackorders && a.available !== null && a.available < item.quantity) {
              throw new ConflictException(`Not enough stock for "${product.title}".`);
            }
            await this.inventory.reserve(inv.id, item.quantity, tx); // rolls back with the tx on any later failure
          } else {
            if (!pick.choice) {
              throw new ConflictException(`Not enough stock for "${product.title}".`);
            }
            await this.inventory.reserveAtLocation(inv, pick.choice.inventoryLocationId, item.quantity, tx);
            originLocationId = pick.choice.locationId;
          }
        }

        const line: CheckoutLine = {
          vendorProfileId: product.vendorProfileId,
          originLocationId,
          productId: item.productId,
          variantId: item.variantId,
          productTitle: product.title,
          variantTitle,
          sku: variant?.sku ?? product.sku,
          unitPriceMinor,
          quantity: item.quantity,
          subtotalMinor: unitPriceMinor * BigInt(item.quantity),
        };
        const key = groupKey(product.vendorProfileId, originLocationId);
        const list = linesByGroup.get(key) ?? [];
        list.push(line);
        linesByGroup.set(key, list);
      }
      const vendorProfileIds = [...new Set([...linesByGroup.values()].map((lines) => lines[0]!.vendorProfileId))];

      // ---- Delivery (M13/BMPL-351): priced ONCE per VENDOR, pooling every
      // origin group under that vendor, never re-quoted per group. ----
      //
      // Owner ruling (BMPL-351): one checkout from one vendor is one
      // coherent purchase to the customer, however many locations BML
      // internally selected to fulfil it from. The deliverability check,
      // the free-delivery threshold, and the ONE fee charged are all
      // evaluated against the vendor's WHOLE subtotal — never a single
      // origin group's own share. Where that vendor's fulfilment still
      // splits into several OrderDelivery rows, the one fee is ALLOCATED
      // across them afterward (allocateProportional, below) rather than
      // re-derived — the internal split changes nothing about what the
      // customer is charged or whether free delivery applies.
      const address = dto.deliveryAddress;
      const anyDelivery = vendorProfileIds.some(
        (vpId) => (choiceByVendor.get(vpId)?.deliveryMethod ?? 'PICKUP') === 'DELIVERY',
      );
      if (anyDelivery && !address) {
        throw new BadRequestException('A delivery address is required for delivery orders.');
      }

      interface VendorDelivery {
        feeMinor: bigint;
        freeApplied: boolean;
        estimate: { minHours: number; maxHours: number; label: string | null } | null;
        appliedZoneId: string | null;
        instructions: string | null;
      }
      const linesByVendor = new Map<string, CheckoutLine[]>();
      for (const lines of linesByGroup.values()) {
        const vpId = lines[0]!.vendorProfileId;
        linesByVendor.set(vpId, [...(linesByVendor.get(vpId) ?? []), ...lines]);
      }
      const deliveryByVendor = new Map<string, VendorDelivery>();
      let deliveryFeeMinor = 0n;
      for (const vpId of vendorProfileIds) {
        const choice = choiceByVendor.get(vpId);
        const method = choice?.deliveryMethod ?? 'PICKUP';
        const settings = await tx.vendorSettings.findUnique({ where: { vendorProfileId: vpId } });
        if (method === 'PICKUP') {
          if (settings && !settings.pickupEnabled) throw new BadRequestException('This store does not offer pickup.');
          continue;
        }
        const vSubtotal = linesByVendor.get(vpId)!.reduce((s, l) => s + l.subtotalMinor, 0n);
        const q = await this.deliveryPricing.quote(vpId, address!.district, vSubtotal);
        if (!q.deliverable) {
          const msg =
            q.reason === 'PICKUP_ONLY'
              ? 'This store does not offer delivery.'
              : q.reason === 'BELOW_MINIMUM'
                ? `Order is below this store's minimum for delivery ($${(Number(q.minimumOrderMinor ?? 0n) / 100).toFixed(2)}).`
                : `This store does not deliver to ${address!.district.replace('_', ' ')}.`;
          throw new BadRequestException(msg);
        }
        deliveryByVendor.set(vpId, {
          feeMinor: q.feeMinor,
          freeApplied: q.freeApplied,
          estimate: q.estimate,
          appliedZoneId: q.appliedZoneId,
          instructions: choice?.deliveryInstructions?.trim() || null,
        });
        deliveryFeeMinor += q.feeMinor;
      }

      // Allocate each delivering vendor's ONE fee across its own split
      // origin groups by each group's OWN STANDALONE quoted fee — re-quoted
      // per group exactly as checkout did before this card, but now used
      // only as an ALLOCATION WEIGHT, never as the charged amount (the
      // pooled vendor-level quote above is the only fee actually billed).
      // Deliberately NOT subtotal share: a driver's work tracks the
      // DELIVERY (the zone/base rate for this vendor+district), not the
      // value of what is in the box — subtotal share would pay more for
      // carrying an expensive parcel a short distance than a cheap one a
      // long way, which is not what anyone is being paid for. The
      // zone/base rate itself depends only on (vendor, district), never on
      // subtotal, so two groups of one vendor delivering to the same
      // address normally weigh identically — only a group whose OWN
      // subtotal alone clears the vendor's free-delivery threshold weighs
      // differently (its standalone fee is 0).
      //
      // sum(feeByGroup for one vendor's groups) === deliveryByVendor.get
      // (vpId).feeMinor EXACTLY (allocateProportional's whole job), so
      // settlement never pays out more than this checkout ever charged. A
      // vendor with a single group (the overwhelming majority — 0/1
      // locations, or a cart that never splits) gets that group assigned
      // 100% of its own fee, unchanged from before.
      const feeByGroup = new Map<string, bigint>();
      for (const [vpId, dv] of deliveryByVendor) {
        const groupsForVendor = [...linesByGroup.entries()].filter(([, lines]) => lines[0]!.vendorProfileId === vpId);
        const weights: bigint[] = [];
        for (const [, lines] of groupsForVendor) {
          const groupSubtotal = lines.reduce((s, l) => s + l.subtotalMinor, 0n);
          const gq = await this.deliveryPricing.quote(vpId, address!.district, groupSubtotal);
          // A group whose OWN subtotal happens to fall under the vendor's
          // minimum-order gate still gets a real, positive weight —
          // minimumOrderMinor is a DELIVERABILITY gate, not a price, and
          // this group IS being delivered (the pooled subtotal already
          // cleared it at the vendor level above). Floored at 1n so
          // largest-remainder can never zero out a real leg entirely; a
          // legitimately free leg (gq.deliverable with feeMinor 0) stays
          // 0 on purpose — the "not deliverable standalone" case is the
          // only one this floor guards.
          weights.push(gq.deliverable ? gq.feeMinor : 1n);
        }
        const shares = allocateProportional(dv.feeMinor, weights);
        groupsForVendor.forEach(([key], i) => feeByGroup.set(key, shares[i]!));
      }

      // ---- Simulation flag: DERIVED from the storefront, never from the request ----
      //
      // An order is a simulation because of WHERE it was bought, not because the
      // client asked for it. `isTest` appears nowhere in CheckoutInput, so there
      // is no field to forge: buying from a real store can never produce a test
      // order however the request is crafted, and buying from a simulation store
      // yields nothing real — those storefronts stock nothing a customer wants,
      // and their deliveries can only ever reach a designated test driver.
      //
      // A cart mixing both is refused rather than silently resolved. Either
      // answer would be wrong: false would let a rehearsal delivery be offered to
      // a real driver, true would hide a genuine purchase from revenue.
      const vendorFlags = await tx.vendorProfile.findMany({
        where: { id: { in: vendorProfileIds } },
        select: { id: true, isTest: true, businessName: true },
      });
      const testVendors = vendorFlags.filter((v) => v.isTest);
      if (testVendors.length > 0 && testVendors.length !== vendorFlags.length) {
        throw new BadRequestException(
          'A simulation store cannot be checked out together with a real store. Please order from them separately.',
        );
      }
      const isTest = vendorFlags.length > 0 && testVendors.length === vendorFlags.length;

      // ---- Create the order graph ----
      const orderNumber = genOrderNumber();
      const allLines = [...linesByGroup.values()].flat();
      const subtotalMinor = allLines.reduce((s, l) => s + l.subtotalMinor, 0n);
      const itemCount = allLines.reduce((s, l) => s + l.quantity, 0);

      const totalMinor = subtotalMinor + deliveryFeeMinor;
      const order = await tx.order.create({
        data: {
          orderNumber,
          userId: actor.userId,
          status: 'PENDING',
          currency: 'BZD',
          itemCount,
          subtotalMinor,
          deliveryFeeMinor,
          totalMinor, // subtotal + delivery (no tax/discounts yet)
          isTest,
        },
      });

      if (anyDelivery && dto.deliveryAddress) {
        await tx.orderAddress.create({
          data: {
            orderId: order.id,
            type: 'SHIPPING',
            fullName: dto.deliveryAddress.fullName,
            phone: dto.deliveryAddress.phone ?? null,
            addressLine1: dto.deliveryAddress.addressLine1 ?? null,
            addressLine2: dto.deliveryAddress.addressLine2 ?? null,
            city: dto.deliveryAddress.city,
            district: dto.deliveryAddress.district,
            landmark: dto.deliveryAddress.landmark ?? null,
            latitude: dto.deliveryAddress.latitude ?? null,
            longitude: dto.deliveryAddress.longitude ?? null,
          },
        });
      }

      let idx = 0;
      for (const [key, lines] of linesByGroup) {
        idx += 1;
        const vpId = lines[0]!.vendorProfileId;
        const originLocationId = lines[0]!.originLocationId;
        const choice = choiceByVendor.get(vpId);
        const dv = deliveryByVendor.get(vpId);
        await tx.vendorOrder.create({
          data: {
            orderNumber: `${orderNumber}-${idx}`,
            orderId: order.id,
            vendorProfileId: vpId,
            originLocationId,
            status: 'PENDING',
            deliveryMethod: choice?.deliveryMethod ?? 'PICKUP',
            customerNotes: choice?.customerNotes ?? null,
            currency: 'BZD',
            itemCount: lines.reduce((s, l) => s + l.quantity, 0),
            subtotalMinor: lines.reduce((s, l) => s + l.subtotalMinor, 0n),
            items: {
              create: lines.map((l) => ({
                productId: l.productId,
                variantId: l.variantId,
                productTitle: l.productTitle,
                variantTitle: l.variantTitle,
                sku: l.sku,
                // imageStorageKey stays null here: the immutable snapshot copy
                // happens AFTER commit (snapshotOrderLineImages) — storage I/O
                // does not belong inside the checkout transaction.
                unitPriceMinor: l.unitPriceMinor,
                quantity: l.quantity,
                subtotalMinor: l.subtotalMinor,
                currency: 'BZD',
              })),
            },
            // Delivery snapshot (M13) — only for DELIVERY vendor-orders.
            // feeMinor is THIS GROUP's allocated share of the vendor's one
            // pooled fee (BMPL-351), never an independent quote — see
            // feeByGroup's own comment above for why the shares always sum
            // back to dv.feeMinor exactly.
            ...(dv
              ? {
                  delivery: {
                    create: {
                      status: 'PENDING_ASSIGNMENT',
                      feeMinor: feeByGroup.get(key) ?? 0n,
                      freeApplied: dv.freeApplied,
                      estimateMinHours: dv.estimate?.minHours ?? null,
                      estimateMaxHours: dv.estimate?.maxHours ?? null,
                      estimateLabel: dv.estimate?.label ?? null,
                      instructions: dv.instructions,
                      appliedZoneId: dv.appliedZoneId,
                    },
                  },
                }
              : {}),
          },
        });
      }

      // ---- Clear the cart (same transaction) ----
      // lastOrderId is set in this SAME statement-adjacent write, inside the
      // same transaction as the delete and still behind the lock taken
      // above — so a concurrent loser reading this cart afterward sees both
      // the empty items and the pointer to this order, or neither, never
      // one without the other.
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      await tx.cart.update({ where: { id: cart.id }, data: { lastOrderId: order.id } });

      await this.audit.record(
        {
          action: 'ORDER_CREATED',
          actorId: actor.userId,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
          newValue: { orderId: order.id, orderNumber, itemCount, subtotalMinor: money(subtotalMinor), vendorOrders: idx },
        },
        tx,
      );
      // Customer order-placed notification.
      await this.notifications.createInApp(
        {
          userId: actor.userId,
          type: 'MARKETPLACE',
          category: 'ORDER',
          event: 'ORDER_PLACED',
          title: 'Order placed',
          body: `Your order ${orderNumber} has been placed and is pending.`,
          data: { orderId: order.id, orderNumber },
        },
        tx,
      );
      // Vendor new-order notification, one per storefront in the order (M16)
      // — still one per VENDOR even if BMPL-175 split it into two
      // VendorOrders across origins; both are visible the moment the vendor
      // opens their dashboard.
      const vendorProfiles = await tx.vendorProfile.findMany({
        where: { id: { in: vendorProfileIds } },
        select: { id: true, userId: true, businessName: true },
      });
      for (const vp of vendorProfiles) {
        await this.notifications.createInApp(
          {
            userId: vp.userId,
            type: 'MARKETPLACE',
            category: 'VENDOR',
            event: 'VENDOR_NEW_ORDER',
            title: 'New order',
            body: `You have a new order (${orderNumber}) to fulfil.`,
            data: { orderId: order.id, orderNumber, vendorProfileId: vp.id },
          },
          tx,
        );
      }

      // ---- Payment ----
      // SHIPPING-E2E — take the EXCLUSIVE row lock on the wallet BEFORE
      // `createForOrder` inserts the WalletHold/LedgerReference that are FK'd
      // to it. This doesn't need to be the transaction's first statement
      // (unlike shipping's `create`, checkout does real work — cart,
      // inventory, order/vendor-order creation — before it ever touches the
      // wallet): the only requirement is that no row referencing this wallet
      // exists in THIS transaction before the lock is held, and nothing
      // earlier in this transaction touches wallet_accounts. See
      // PaymentsService.lockWalletForOrigination's own comment for the full
      // mechanism (#540's post-lock enforcement check, inside `escrowInTx`
      // below, is unaffected — same code, same position, same effect).
      if (dto.payWithWallet) {
        await this.payments.lockWalletForOrigination(tx, actor.userId, 'BZD');
      }

      // Without `payWithWallet` this is the original behaviour: a PENDING
      // payment and a SOFT hold, no money moved, settled later.
      const payment = await this.payments.createForOrder(
        tx,
        { id: order.id, userId: actor.userId, totalMinor, currency: 'BZD' },
        actor,
      );

      // With it, the escrow debit happens HERE, inside the same transaction that
      // created the order. That is deliberate: if the customer cannot pay, this
      // throws, the whole transaction rolls back, and there is no order, no
      // reservation, no vendor notification and no cancelled row to explain. An
      // order that exists only to be cancelled a moment later is a worse
      // experience than never creating one.
      if (dto.payWithWallet) {
        await this.payments.escrowInTx(tx, payment.id, actor);
      }
      if (idemRow) {
        await tx.idempotencyKey.update({ where: { id: idemRow.id }, data: { status: 'COMPLETED', resultOrderId: order.id, resultPaymentId: payment.id } });
        await tx.payment.update({ where: { id: payment.id }, data: { idempotencyKeyId: idemRow.id } });
      }

      return order.id;
    });

    // After the money and stock are safely committed, freeze each line's image.
    // Best-effort by design: a storage hiccup must never fail a paid checkout.
    await this.snapshotOrderLineImages(orderId);
    return orderId;
  }

  /**
   * Freeze each order line's image under an immutable key the vendor can never
   * touch: resolve the line's image (exact variant → the product's own
   * non-brand primary), COPY the object to orders/<vendorOrderId>/<orderItemId>.<ext>
   * in the public bucket, and point the line at the copy. Product-image
   * replace/delete removes the SOURCE object, so storing the source key alone
   * would leave order history with a dangling URL. Per line, a copy failure is
   * logged and the snapshot stays null — readers fall back to live resolution.
   */
  private async snapshotOrderLineImages(orderId: string): Promise<void> {
    const items = await this.prisma.orderItem.findMany({
      where: { vendorOrder: { orderId } },
      select: { id: true, vendorOrderId: true, productId: true, variantId: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!items.length) return;
    const sourceKeys = await this.images.orderLineImageKeys(items);
    await Promise.all(
      items.map(async (item, i) => {
        const srcKey = sourceKeys[i];
        if (!srcKey) return;
        const dot = srcKey.lastIndexOf('.');
        const ext = dot > srcKey.lastIndexOf('/') ? srcKey.slice(dot + 1) : 'bin';
        const dstKey = `orders/${item.vendorOrderId}/${item.id}.${ext}`;
        try {
          await this.storage.copyObject(srcKey, dstKey, 'public');
          await this.prisma.orderItem.update({ where: { id: item.id }, data: { imageStorageKey: dstKey } });
        } catch (err) {
          this.logger.warn(`Order-line image snapshot failed for item ${item.id} (source "${srcKey}"): ${String(err)}`);
        }
      }),
    );
  }

  // ===========================================================================
  // Operational: release an order's inventory reservations (M10.1)
  // ===========================================================================

  /**
   * Release the inventory reserved for an order (admin utility / maintenance).
   * Idempotent via `reservationsReleasedAt` — a second call is a no-op, so it can
   * never over-release another order's reservations. This is NOT customer
   * cancellation: the order row is left intact (status unchanged).
   */
  async releaseReservations(orderId: string, actorId?: string | null, reason?: string | null) {
    return this.prisma.$transaction(async (tx) => this.releaseReservationsInTx(tx, orderId, actorId ?? null, reason ?? null));
  }

  /**
   * The release itself, callable inside a caller's transaction so customer
   * cancellation can compose it atomically with the status writes. Behaviour
   * is byte-identical to what the public method always did: stock back,
   * wallet holds released — including the balanced escrow→customer return for
   * an AUTHORIZED payment — payment CANCELLED, all audited.
   *
   * ORD-RELEASE-AFTER-READY: a vendor-order can already be readied (and have
   * an OrderDelivery dispatched against it) by the time this runs — markReady()
   * being refused for an already-released order (#797) says nothing about the
   * reverse order of events. DispatchService.cancelForReleasedOrder is called
   * FIRST, inside this same transaction, so the one question — may this order
   * still be fulfilled — is decided before any stock/payment write below, and
   * a refusal there (an in-flight delivery that already has the parcel) rolls
   * back the whole release rather than leaving it half-applied.
   */
  private async releaseReservationsInTx(tx: Prisma.TransactionClient, orderId: string, actorId: string | null, reason: string | null = null) {
    {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { vendorOrders: { include: { items: true, delivery: { select: { status: true } } } } },
      });
      if (!order) throw new NotFoundException('Order not found.');
      if (order.reservationsReleasedAt) {
        return { orderId, orderNumber: order.orderNumber, released: false, alreadyReleased: true, itemsReleased: 0 };
      }
      // ADMIN-RELEASE-ON-PICKEDUP: this guard REFUSES, it never moves money
      // itself, so it carries none of the standing prohibitions on
      // forfeiture/sweep/transfer — but releasing past this point returns
      // the buyer's money AND leaves them holding goods they already
      // received, while the vendor is never paid. cancelOwn can never reach
      // here with a collected vendor-order — its own window (every
      // vendor-order still PENDING) closes this off by construction — so
      // this only ever fires for the admin utility below, which had no
      // completion check of its own at all. A delivery order's own
      // completion signal lives on OrderDelivery.status, not
      // VendorOrder.status (which never moves past READY_FOR_PICKUP for a
      // DELIVERY order) — mirrors the same dual check
      // SettlementService.settleVendorOrder uses to tell a pickup order's
      // completion from a delivery order's.
      await this.assertNothingCollected(order.vendorOrders, orderId, actorId, reason);
      await this.dispatch.cancelForReleasedOrder(tx, orderId, actorId);
      // ORD-RELEASE-NO-CAS: claim the row before touching inventory. The old
      // code did this write AFTER releaseItemsInTx, so the read-then-branch
      // check above (:742) left a window open — two concurrent calls could
      // both pass it and both decrement stock, the second decrement coming
      // out of a DIFFERENT order's live reservation. updateMany + count,
      // the same shape finalizeFullyDeclinedOrderInTx uses on `status` 27
      // lines below, closes it: the loser sees count 0 and returns before
      // any inventory or audit write.
      // ORD-RELEASE-NO-CAS: claim the row before touching inventory. The old
      // code did this write AFTER releaseItemsInTx, so the read-then-branch
      // check above (:742) left a window open — two concurrent calls could
      // both pass it and both decrement stock, the second decrement coming
      // out of a DIFFERENT order's live reservation. updateMany + count,
      // the same shape finalizeFullyDeclinedOrderInTx uses on `status` 27
      // lines below, closes it: the loser sees count 0 and returns before
      // any inventory or audit write.
      const claimed = await tx.order.updateMany({ where: { id: orderId, reservationsReleasedAt: null }, data: { reservationsReleasedAt: new Date() } });
      if (claimed.count === 0) {
        return { orderId, orderNumber: order.orderNumber, released: false, alreadyReleased: true, itemsReleased: 0 };
      }
      let itemsReleased = 0;
      for (const vo of order.vendorOrders) {
        // BMPL-175: release against the SAME row reserve() used — see
        // InventoryService.releaseItemsInTx's own doc for the fallback
        // (chosen child row, else the parent).
        itemsReleased += await this.inventory.releaseItemsInTx(tx, vo.items, vo.originLocationId);
      }
      // Also release the payment's wallet hold + cancel the payment (M11) — no money moves.
      const payment = await this.payments.releaseForOrder(tx, orderId, actorId ?? null);
      await this.audit.record(
        {
          action: 'ORDER_RESERVATION_RELEASED',
          actorId: actorId ?? null,
          reason: reason ?? undefined,
          newValue: { orderId, orderNumber: order.orderNumber, itemsReleased, holdsReleased: payment.holdsReleased },
        },
        tx,
      );
      return { orderId, orderNumber: order.orderNumber, released: true, alreadyReleased: false, itemsReleased, holdsReleased: payment.holdsReleased, escrowReturnedMinor: payment.escrowReturnedMinor };
    }
  }

  /**
   * VEND-ORDER-DECLINE, last vendor-order: when EVERY vendor-order on an order has been declined
   * there is nothing left to fulfil, so the order must reach the same terminal state a customer
   * cancellation does instead of sitting PENDING with its payment hold open forever. Called
   * inside the decline transaction (which has already locked the order and released each declined
   * vendor-order's own stock, so stock is NOT released again here). Uses the existing payment
   * release — the same one cancelOwn composes — so no new money rule: holds released, an
   * AUTHORIZED payment's escrow returned by the existing balanced reversal, payment CANCELLED.
   * Returns false (and does nothing) if the order is no longer PENDING.
   */
  async finalizeFullyDeclinedOrderInTx(tx: Prisma.TransactionClient, orderId: string, actorId: string) {
    const flipped = await tx.order.updateMany({ where: { id: orderId, status: 'PENDING' }, data: { status: 'CANCELLED', reservationsReleasedAt: new Date() } });
    if (flipped.count === 0) return { finalized: false as const };
    const payment = await this.payments.releaseForOrder(tx, orderId, actorId);
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true } });
    await this.audit.record(
      {
        action: 'ORDER_CANCELLED',
        actorId,
        newValue: { orderId, orderNumber: order.orderNumber, cancelledBy: 'VENDOR_DECLINE', holdsReleased: payment.holdsReleased, escrowReturnedMinor: Number(payment.escrowReturnedMinor ?? 0) },
      },
      tx,
    );
    return { finalized: true as const, orderNumber: order.orderNumber };
  }

  /**
   * THE post-collection refusal (ADMIN-RELEASE-ON-PICKEDUP), shared by the
   * admin release and the admin cancel so the rule exists exactly once: an
   * administrator may never release or cancel goods a customer already has.
   * Moved verbatim out of releaseReservationsInTx; behaviour, audit row and
   * error text are unchanged.
   */
  private async assertNothingCollected(
    vendorOrders: { id: string; status: string; delivery?: { status: string } | null }[],
    orderId: string,
    actorId: string | null,
    reason: string | null,
    attempted: 'release' | 'cancel' = 'release',
  ): Promise<void> {
    const collected = vendorOrders.find((vo) => vo.status === 'PICKED_UP' || vo.delivery?.status === 'DELIVERED');
    if (collected) {
      // API-AUDIT-REFUSED-ACTIONS: the refusal itself is recorded, not just
      // the attempt's eventual rejection — same precedent as
      // pickup.service.ts's verifyPin (VENDOR_ORDER_PICKUP_PIN_FAILED,
      // written before the throw), so a repeated attempt to return money
      // on goods the customer already has is visible, not silent. `reason`
      // inside newValue means WHY WE REFUSED (the established *_FAILED
      // convention — WALLET_VALIDATION_FAILED/PAYMENT_AUTHORIZATION_FAILED
      // both key it the same way); `submittedReason` is the admin's own
      // typed justification for the attempt (dto's mandatory `reason`,
      // required since #854) — a distinct key because the two meanings
      // would otherwise collide under the same name.
      // Written via `this.prisma`, NOT `tx` — writing it through the
      // enclosing transaction and then throwing would roll the audit row
      // back along with everything else, the opposite of the point. Same
      // reasoning as pickup.service.ts's verifyPin, which writes its own
      // failure row outside any transaction for the identical reason.
      const collectedReason = collected.status === 'PICKED_UP' ? 'picked up' : 'delivered';
      await this.audit.record({
        action: 'ORDER_RESERVATION_RELEASE_FAILED',
        actorId,
        newValue: { orderId, collectedVendorOrderId: collected.id, reason: collectedReason, submittedReason: reason, ...(attempted === 'cancel' ? { attempted } : {}) },
      });
      throw new ConflictException(
        attempted === 'cancel'
          ? `Cannot cancel this order: vendor-order ${collected.id} has already been ${collectedReason} — the customer already has the goods.`
          : `Cannot release this order's reservations: vendor-order ${collected.id} has already been ${collectedReason} — the customer already has the goods.`,
      );
    }
  }

  /**
   * ADMIN cancels a stuck order, to a genuinely TERMINAL state. cancelOwn's
   * business logic without its ownership check or its all-PENDING window:
   * vendor orders -> CANCELLED (first writer of that value outside the
   * customer path), unaccepted deliveries cancelled, stock returned, holds
   * released, escrow returned through the SAME releaseReservationsInTx
   * cancelOwn uses, Order -> CANCELLED. No money rule of its own: whatever
   * cancelOwn does with money is what this does, and not one coin more.
   *
   * Pre-collection only. Anything a customer already has (vendor-order
   * PICKED_UP or delivery DELIVERED) is refused by the shared
   * assertNothingCollected, and a delivery already in flight is refused by
   * DispatchService.cancelForReleasedOrder; either rolls the whole cancel back.
   * Idempotent: a second call on a CANCELLED order is a no-op.
   */
  async adminCancel(actor: { userId: string; ipAddress?: string | null; sessionId?: string | null }, orderId: string, reason: string) {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { vendorOrders: { select: { id: true, status: true, vendorProfileId: true, delivery: { select: { status: true } } } } },
      });
      if (!order) throw new NotFoundException('Order not found.');
      if (order.status === 'CANCELLED') {
        return { already: true as const, userId: order.userId, orderNumber: order.orderNumber, vendorProfileIds: [] as string[], holdsReleased: null, escrowReturnedMinor: null };
      }
      await this.assertNothingCollected(order.vendorOrders, orderId, actor.userId, reason, 'cancel');
      // In-flight deliveries refuse here (readable 409); cancellable ones are cancelled.
      await this.dispatch.cancelForReleasedOrder(tx, orderId, actor.userId, 'cancel');

      const cancellable = order.vendorOrders.filter((vo) => vo.status !== 'CANCELLED');
      const flipped = await tx.vendorOrder.updateMany({
        where: { orderId, status: { in: ['PENDING', 'PREPARING', 'READY_FOR_PICKUP'] } },
        data: { status: 'CANCELLED' },
      });
      // Anything not flipped and not already CANCELLED moved under us (e.g. just
      // picked up): refuse and roll back rather than leave a half-cancelled order.
      if (flipped.count !== cancellable.length) {
        throw new ConflictException('This order changed while it was being cancelled — reload and try again.');
      }
      await tx.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });

      const released = await this.releaseReservationsInTx(tx, orderId, actor.userId, reason);
      await this.audit.record(
        {
          action: 'ORDER_CANCELLED',
          actorId: actor.userId,
          reason,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
          newValue: {
            orderId,
            orderNumber: order.orderNumber,
            cancelledBy: 'ADMIN',
            reason,
            vendorOrderIds: cancellable.map((vo) => vo.id),
            holdsReleased: released.holdsReleased ?? 0,
            escrowReturnedMinor: Number(released.escrowReturnedMinor ?? 0),
            alreadyReleased: released.alreadyReleased,
          },
        },
        tx,
      );
      return {
        already: false as const,
        userId: order.userId,
        orderNumber: order.orderNumber,
        vendorProfileIds: cancellable.map((vo) => vo.vendorProfileId),
        // Reported only when THIS call performed the release; if the order had
        // been released earlier the figures are not known here, so they are null
        // rather than a made-up zero.
        holdsReleased: released.alreadyReleased ? null : (released.holdsReleased ?? 0),
        escrowReturnedMinor: released.alreadyReleased ? null : Number(released.escrowReturnedMinor ?? 0),
      };
    });

    // Notifications outside the transaction: the cancellation is complete
    // whether or not anybody could be told about it.
    if (!outcome.already) {
      await this.notifications.createInApp({
        userId: outcome.userId,
        type: 'MARKETPLACE',
        category: 'ORDER',
        event: 'ORDER_CANCELLED',
        title: 'Order cancelled',
        body: `Order ${outcome.orderNumber} was cancelled by BML support: ${reason}`,
        data: { orderId },
      });
      if (outcome.vendorProfileIds.length > 0) {
        const vendors = await this.prisma.vendorProfile.findMany({ where: { id: { in: outcome.vendorProfileIds } }, select: { userId: true } });
        for (const v of vendors) {
          await this.notifications.createInApp({
            userId: v.userId,
            type: 'MARKETPLACE',
            category: 'ORDER',
            event: 'ORDER_CANCELLED',
            title: 'Order cancelled',
            body: `Order ${outcome.orderNumber} was cancelled by BML support: ${reason}`,
            data: { orderId },
          });
        }
      }
    }
    return { already: outcome.already, holdsReleased: outcome.holdsReleased, escrowReturnedMinor: outcome.escrowReturnedMinor, ...(await this.adminGet(orderId)) };
  }

  /**
   * Customer cancels their OWN order (owner-approved scope): the WHOLE order,
   * and only while EVERY vendor-order is still PENDING — the moment a vendor
   * begins preparing, the window is shut.
   *
   * Money: nothing new. A never-authorized payment releases its soft hold (no
   * money ever moved); a wallet-paid order returns its funds through the
   * EXISTING releaseForOrder path — the balanced escrow→customer
   * ESCROW_RELEASE, payment → CANCELLED — the same mechanism shipment
   * cancellation uses. Within this window a payment can never be SETTLING or
   * SETTLED, because capture starts at pickup confirmation and pickup requires
   * READY_FOR_PICKUP, which is outside the window: post-settlement money is
   * unreachable by construction, not by guard.
   *
   * The window check is the standing race pattern: a conditional lock-taking
   * write, guarded AFTER — a vendor pressing "start preparing" concurrently
   * wins or loses atomically, never both.
   */
  async cancelOwn(actor: { userId: string }, orderId: string, dto: { reason?: string }) {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { vendorOrders: { select: { id: true, status: true, vendorProfileId: true } } },
      });
      // 404 on a foreign id: a customer must not be able to probe whether
      // somebody else's order exists.
      if (!order || order.userId !== actor.userId) throw new NotFoundException('Order not found.');
      if (order.status === 'CANCELLED') return { already: true as const, vendorProfileIds: [], orderNumber: order.orderNumber };

      // The window, as a conditional write: flip exactly the PENDING
      // vendor-orders, then compare counts. Any vendor-order the flip did NOT
      // catch has left PENDING — the vendor has begun — and the whole
      // transaction rolls back, leaving their work untouched.
      const flipped = await tx.vendorOrder.updateMany({
        where: { orderId, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });
      if (flipped.count !== order.vendorOrders.length) {
        throw new ConflictException('The store has already started preparing this order, so it can no longer be cancelled.');
      }

      await tx.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });

      // Take any attached deliveries out of the dispatch engine's reach.
      // Inside the window none can be past PENDING_ASSIGNMENT (dispatch waits
      // for the vendor's Ready), so the wider filter is the same defensive
      // guard the payment-failure unwind carries: a future caller must not be
      // able to erase a delivery already in progress through this path.
      await tx.orderDelivery.updateMany({
        where: {
          vendorOrder: { orderId },
          status: { in: ['PENDING_ASSIGNMENT', 'ASSIGNED', 'DRIVER_ACCEPTED', 'DRIVER_DECLINED'] },
        },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: 'Order cancelled by the customer',
          readyForDispatchAt: null,
          offerExpiresAt: null,
          assignedDriverProfileId: null,
          assignedVehicleId: null,
        },
      });

      // Stock back, holds released, escrow returned if authorized, payment
      // CANCELLED — the existing release, composed atomically.
      const released = await this.releaseReservationsInTx(tx, orderId, actor.userId, dto.reason ?? null);

      await this.audit.record(
        {
          action: 'ORDER_CANCELLED',
          actorId: actor.userId,
          newValue: {
            orderId,
            orderNumber: order.orderNumber,
            reason: dto.reason ?? null,
            holdsReleased: released.holdsReleased,
            escrowReturnedMinor: Number(released.escrowReturnedMinor ?? 0),
          },
        },
        tx,
      );
      return {
        already: false as const,
        vendorProfileIds: order.vendorOrders.map((vo) => vo.vendorProfileId),
        orderNumber: order.orderNumber,
      };
    });

    // Notifications outside the transaction: the cancellation is complete
    // whether or not anybody could be told about it.
    if (!outcome.already && outcome.vendorProfileIds.length > 0) {
      const vendors = await this.prisma.vendorProfile.findMany({
        where: { id: { in: outcome.vendorProfileIds } },
        select: { userId: true },
      });
      for (const v of vendors) {
        await this.notifications.createInApp({
          userId: v.userId,
          type: 'MARKETPLACE',
          category: 'ORDER',
          event: 'ORDER_CANCELLED',
          title: 'Order cancelled',
          body: `Order ${outcome.orderNumber} was cancelled by the customer${dto.reason ? `: ${dto.reason}` : '.'}`,
          data: { orderId },
        });
      }
    }
    return this.getOwn(actor.userId, orderId);
  }

  /**
   * Maintenance: release reservations for orders placed by the production
   * verification account (bounded + idempotent). Used by the startup task to
   * clean up reservations created solely for production verification.
   */
  async releaseVerificationReservations(email: string) {
    const orders = await this.prisma.order.findMany({
      where: { user: { email }, reservationsReleasedAt: null },
      select: { id: true },
      take: 50,
    });
    let itemsReleased = 0;
    for (const o of orders) {
      // actorId null (no signed-in person did this) + an explicit system
      // reason, so the audit row names the trigger instead of leaving reason
      // null — the one gap left by making reason mandatory everywhere else.
      const r = await this.releaseReservations(o.id, null, 'System: boot-time cleanup of reservations held by the production verification account (MaintenanceService.onApplicationBootstrap).');
      itemsReleased += r.itemsReleased;
    }
    return { orders: orders.length, itemsReleased };
  }

  /**
   * Maintenance reconciliation: correct any STUCK `reserved` count for a (test)
   * account's already-terminal orders (reservationsReleasedAt set OR CANCELLED).
   * Clamped by `InventoryService.release` (never below 0) and skips rows already
   * at 0 — so it is safe and self-neutralizing (a no-op once counts are correct),
   * and it never touches an active PENDING reservation. Scoped to the given
   * account only.
   */
  async reconcileTerminalReservations(email: string) {
    const orders = await this.prisma.order.findMany({
      where: { user: { email }, OR: [{ reservationsReleasedAt: { not: null } }, { status: 'CANCELLED' }] },
      include: { vendorOrders: { include: { items: true } } },
      take: 100,
    });
    let corrected = 0;
    for (const o of orders) {
      for (const vo of o.vendorOrders) {
        for (const item of vo.items) {
          if (!item.productId) continue;
          const inv = await this.inventory.rowFor(item.productId, item.variantId);
          if (!inv) continue;
          // BMPL-175: reconcile the SAME row reserve() would have used — see
          // releaseReservationsInTx's identical comment.
          const locRow = vo.originLocationId ? await this.inventory.rowForLocation(inv.id, vo.originLocationId) : null;
          if (locRow && locRow.reserved > 0) {
            await this.inventory.releaseAtLocation(locRow.id, item.quantity);
            corrected += 1;
          } else if (!locRow && inv.reserved > 0) {
            await this.inventory.release(inv.id, item.quantity);
            corrected += 1;
          }
        }
      }
    }
    return { corrected };
  }

  // ===========================================================================
  // Customer reads (self-scoped)
  // ===========================================================================

  async listOwn(userId: string) {
    const rows = await this.prisma.order.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { vendorOrders: { select: { vendorProfile: { select: { businessName: true, slug: true } } } } },
    });
    return rows.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      status: o.status,
      currency: o.currency,
      itemCount: o.itemCount,
      totalMinor: money(o.totalMinor),
      placedAt: o.placedAt,
      vendorCount: o.vendorOrders.length,
      vendors: o.vendorOrders.map((v) => v.vendorProfile.businessName),
    }));
  }

  // WS1-CHECKOUT-INTEGRITY: `replayed`, same name and semantics as
  // WalletService's TransferReceipt.replayed — true ONLY on the idempotent-
  // replay path through checkout(), omitted everywhere else (a fresh order,
  // or any later plain GET /orders/:id), so the client can tell "this is
  // your existing order" from a silent success without the flag ever
  // becoming a permanent property of the order itself.
  async getOwn(userId: string, orderId: string, replayed?: boolean) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, ...ORDER_DETAIL_INCLUDE });
    if (!order || order.userId !== userId) throw new NotFoundException('Order not found.');
    return { ...(await this.serializeOrder(order)), ...(replayed ? { replayed: true as const } : {}) };
  }

  // ===========================================================================
  // Vendor reads (owner-scoped to the caller's storefront)
  // ===========================================================================

  async listForVendor(userId: string) {
    const vp = await this.ownership.vendorProfileId(userId);
    const rows = await this.prisma.vendorOrder.findMany({
      where: { vendorProfileId: vp },
      orderBy: { createdAt: 'desc' },
      include: {
        order: { select: { user: { select: { firstName: true, lastName: true } } } },
        delivery: { select: { feeMinor: true, status: true } },
      },
    });
    return rows.map((vo) => ({
      id: vo.id,
      orderNumber: vo.orderNumber,
      status: vo.status,
      deliveryMethod: vo.deliveryMethod,
      deliveryFeeMinor: vo.delivery ? money(vo.delivery.feeMinor) : null,
      deliveryStatus: vo.delivery?.status ?? null,
      itemCount: vo.itemCount,
      subtotalMinor: money(vo.subtotalMinor),
      currency: vo.currency,
      createdAt: vo.createdAt,
      customerName: `${vo.order.user.firstName} ${vo.order.user.lastName}`,
    }));
  }

  async getForVendor(userId: string, vendorOrderId: string) {
    const vp = await this.ownership.vendorProfileId(userId);
    const vo = await this.prisma.vendorOrder.findUnique({ where: { id: vendorOrderId }, ...VENDOR_ORDER_DETAIL_INCLUDE });
    if (!vo || vo.vendorProfileId !== vp) throw new NotFoundException('Order not found.');
    return this.serializeVendorOrder(vo, { includeCustomer: true });
  }

  // ===========================================================================
  // Admin reads (read-only; `orders.read`)
  // ===========================================================================

  async adminList() {
    const rows = await this.prisma.order.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        user: { select: { firstName: true, lastName: true, email: true } },
        vendorOrders: { select: { vendorProfile: { select: { businessName: true } } } },
      },
    });
    return rows.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      status: o.status,
      itemCount: o.itemCount,
      totalMinor: money(o.totalMinor),
      currency: o.currency,
      placedAt: o.placedAt,
      customer: `${o.user.firstName} ${o.user.lastName}`,
      customerEmail: o.user.email,
      vendors: o.vendorOrders.map((v) => v.vendorProfile.businessName),
    }));
  }

  async adminGet(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        ...ORDER_DETAIL_INCLUDE.include,
        user: { select: { firstName: true, lastName: true, email: true } },
        payment: { include: { holds: { orderBy: { heldAt: 'asc' } } } },
      },
    });
    if (!order) throw new NotFoundException('Order not found.');
    const base = await this.serializeOrder(order);
    // WS6: what a stuck order is actually holding, stated by the server so the
    // admin screen never re-derives the post-collection rule (two copies of a
    // rule that must never disagree).
    const released = order.reservationsReleasedAt;
    const collected = order.vendorOrders.find((vo) => vo.status === 'PICKED_UP' || vo.delivery?.status === 'DELIVERED');
    const inFlight = order.vendorOrders.find((vo) => vo.delivery && ['PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING'].includes(vo.delivery.status));
    const refusal = collected
      ? `vendor-order ${collected.id} has already been ${collected.status === 'PICKED_UP' ? 'picked up' : 'delivered'} — the customer already has the goods`
      : inFlight
        ? `delivery ${inFlight.delivery?.id} has already been picked up and is on its way`
        : null;
    const cancelled = order.status === 'CANCELLED';
    return {
      ...base,
      vendorOrders: base.vendorOrders.map((shaped, i) => {
        const vo = order.vendorOrders[i]!;
        const tracked = vo.items.filter((it) => it.productId).length;
        return {
          ...shaped,
          reservation: {
            state: released || vo.status === 'CANCELLED' ? 'RELEASED' : tracked > 0 && vo.status !== 'PICKED_UP' && vo.delivery?.status !== 'DELIVERED' ? 'HELD' : 'NONE',
            itemsReserved: tracked,
          },
          // VENDOR-ORDER-PICKUP-CONTEXT: lets the admin order detail page tell
          // a legitimate lockout override (5 wrong PIN attempts, PickupService's
          // own PICKUP_PIN_MAX_ATTEMPTS) apart from a routine admin bypass,
          // next to the confirm-pickup override control (#1064). Admin-only, so
          // added here rather than in shapeVendorOrder() — that shaper's other
          // two callers (customer, vendor) must not see a PIN attempt counter.
          // No consumer on main yet; the admin UI for this lands once this
          // field is merged.
          pickupPinAttempts: vo.pickupPinAttempts,
          readyForPickupAt: vo.readyForPickupAt,
        };
      }),
      customer: { name: `${order.user.firstName} ${order.user.lastName}`, email: order.user.email },
      reservationsReleasedAt: released,
      payment: order.payment
        ? {
            id: order.payment.id,
            paymentNumber: order.payment.paymentNumber,
            status: order.payment.status,
            amountMinor: money(order.payment.amountMinor),
            holds: order.payment.holds.map((h) => ({
              id: h.id,
              status: h.status,
              amountMinor: money(h.amountMinor),
              authorizedAt: h.authorizedAt,
              releasedAt: h.releasedAt,
            })),
          }
        : null,
      resolution: {
        canCancel: !cancelled && !refusal,
        cannotCancelReason: cancelled ? 'already cancelled' : refusal,
        canRelease: !released && !refusal,
        cannotReleaseReason: released ? 'already released' : refusal,
      },
    };
  }

  // ===========================================================================
  // Serialization
  // ===========================================================================

  private async serializeOrder(order: OrderWithDetail) {
    const vendorOrders = await Promise.all(
      order.vendorOrders.map(async (vo) => this.shapeVendorOrder(vo, await this.imagesFor(vo))),
    );
    const address = order.addresses[0];
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      currency: order.currency,
      itemCount: order.itemCount,
      subtotalMinor: money(order.subtotalMinor),
      deliveryFeeMinor: money(order.deliveryFeeMinor),
      totalMinor: money(order.totalMinor),
      placedAt: order.placedAt,
      deliveryAddress: address
        ? {
            fullName: address.fullName,
            phone: address.phone,
            addressLine1: address.addressLine1,
            addressLine2: address.addressLine2,
            city: address.city,
            district: address.district,
            country: address.country,
            landmark: address.landmark,
            latitude: address.latitude,
            longitude: address.longitude,
          }
        : null,
      vendorOrders,
    };
  }

  private serializeVendorOrder(vo: VendorOrderWithDetail, opts: { includeCustomer?: boolean } = {}) {
    return this.imagesFor(vo).then((lineImageUrls) => {
      const base = this.shapeVendorOrder(vo, lineImageUrls);
      const address = vo.order.addresses[0];
      return {
        ...base,
        parentOrderNumber: vo.order.orderNumber,
        placedAt: vo.order.placedAt,
        ...(opts.includeCustomer
          ? {
              customerName: `${vo.order.user.firstName} ${vo.order.user.lastName}`,
              deliveryAddress:
                vo.deliveryMethod === 'DELIVERY' && address
                  ? {
                      fullName: address.fullName,
                      phone: address.phone,
                      addressLine1: address.addressLine1,
                      addressLine2: address.addressLine2,
                      city: address.city,
                      district: address.district,
                      country: address.country,
                      landmark: address.landmark,
                      latitude: address.latitude,
                      longitude: address.longitude,
                    }
                  : null,
            }
          : {}),
      };
    });
  }

  /**
   * One URL per order line, aligned with `vo.items`: the checkout snapshot,
   * else the live variant → non-brand-product fallback for pre-snapshot rows.
   */
  private async imagesFor(vo: { items: OrderItemRow[] }) {
    return this.images.orderLineImageUrls(vo.items);
  }

  private shapeVendorOrder(
    vo: {
      id: string;
      orderNumber: string;
      status: string;
      deliveryMethod: string;
      customerNotes: string | null;
      currency: string;
      itemCount: number;
      subtotalMinor: bigint;
      vendorProfile: { businessName: string; slug: string };
      items: OrderItemRow[];
      delivery?: DeliveryRow | null;
      // Which of the vendor's locations fulfilled this order (BMPL-175) — null
      // for orders placed before a vendor adopted per-location stock, and that
      // is permanent history, not a gap to fill in (see the schema comment on
      // VendorOrder.originLocationId).
      originLocation?: { id: string; label: string } | null;
    },
    lineImageUrls: (string | null)[],
  ) {
    const d = vo.delivery ?? null;
    const stage = d ? deliveryStage(d) : null;
    return {
      id: vo.id,
      orderNumber: vo.orderNumber,
      status: vo.status,
      deliveryMethod: vo.deliveryMethod,
      customerNotes: vo.customerNotes,
      // Delivery snapshot (M13): present only for DELIVERY vendor-orders.
      delivery: d
        ? {
            id: d.id,
            status: d.status,
            // The honest pre-collection stage (null once a driver accepted or
            // the delivery is finished) — status alone said "Awaiting driver"
            // while the store was still packing.
            stage,
            stageLabel: stage ? DELIVERY_STAGE_LABELS[stage] : null,
            feeMinor: money(d.feeMinor),
            freeApplied: d.freeApplied,
            estimate:
              d.estimateMinHours != null || d.estimateMaxHours != null || d.estimateLabel
                ? { minHours: d.estimateMinHours, maxHours: d.estimateMaxHours, label: d.estimateLabel }
                : null,
            instructions: d.instructions,
          }
        : null,
      currency: vo.currency,
      itemCount: vo.itemCount,
      subtotalMinor: money(vo.subtotalMinor),
      vendor: { businessName: vo.vendorProfile.businessName, slug: vo.vendorProfile.slug },
      // shapeVendorOrder() has exactly THREE callers and all three see this
      // field, INCLUDING the customer on their own order (GET /orders/:id,
      // and the checkout POST response itself) — this is deliberate, not an
      // oversight to "fix" by splitting the shaper or restricting it to
      // admin/vendor. The label is already public on the storefront
      // (vendor.service.ts buildStorefront()'s locations[]), so the fact it
      // reveals — which of a vendor's branches fulfilled the order — is
      // already available to anyone; the bare id adds no information beyond
      // that and unlocks nothing (the only endpoint that accepts a
      // locationId, POST .../inventory/locations/:locationId/adjust, is
      // scoped to the caller's own userId, so an opaque id in a customer's
      // hands enables nothing). One shaper serving all three audiences,
      // documented, beats a second shaper for this one field — two views of
      // the same order drifting apart is the recurring failure in this
      // domain (see the BMPL-179 parity test). Do not add a second
      // "admin-only" field beside this one assuming this is admin-only.
      originLocation: vo.originLocation ? { id: vo.originLocation.id, label: vo.originLocation.label } : null,
      items: vo.items.map((i, idx) => ({
        productTitle: i.productTitle,
        variantTitle: i.variantTitle,
        sku: i.sku,
        unitPriceMinor: money(i.unitPriceMinor),
        quantity: i.quantity,
        subtotalMinor: money(i.subtotalMinor),
        currency: i.currency,
        productId: i.productId,
        imageUrl: lineImageUrls[idx] ?? null,
      })),
    };
  }
}

interface OrderItemRow {
  productTitle: string;
  variantTitle: string | null;
  sku: string | null;
  imageStorageKey: string | null;
  unitPriceMinor: bigint;
  quantity: number;
  subtotalMinor: bigint;
  currency: string;
  productId: string | null;
  variantId: string | null;
}

interface DeliveryRow {
  id: string;
  status: DeliveryStatus;
  readyForDispatchAt: Date | null;
  feeMinor: bigint;
  freeApplied: boolean;
  estimateMinHours: number | null;
  estimateMaxHours: number | null;
  estimateLabel: string | null;
  instructions: string | null;
}

const ORDER_DETAIL_INCLUDE = {
  include: {
    addresses: true,
    vendorOrders: {
      orderBy: { createdAt: 'asc' as const },
      include: {
        vendorProfile: { select: { businessName: true, slug: true } },
        items: { orderBy: { createdAt: 'asc' as const } },
        delivery: true,
        // BMPL-175/354: named at the select, not fixed up after — only the id
        // and label a vendor's own storefront already shows publicly, never
        // the address/phone/coordinates columns VendorLocation also carries.
        originLocation: { select: { id: true, label: true } },
      },
    },
  },
} satisfies { include: Prisma.OrderInclude };

const VENDOR_ORDER_DETAIL_INCLUDE = {
  include: {
    vendorProfile: { select: { businessName: true, slug: true } },
    items: { orderBy: { createdAt: 'asc' as const } },
    delivery: true,
    order: { select: { orderNumber: true, placedAt: true, addresses: true, user: { select: { firstName: true, lastName: true } } } },
    originLocation: { select: { id: true, label: true } },
  },
} satisfies { include: Prisma.VendorOrderInclude };

type OrderWithDetail = Prisma.OrderGetPayload<typeof ORDER_DETAIL_INCLUDE>;
type VendorOrderWithDetail = Prisma.VendorOrderGetPayload<typeof VENDOR_ORDER_DETAIL_INCLUDE>;

/** Human-friendly, collision-resistant order number (BigInt-free, unique-indexed). */
function genOrderNumber(): string {
  return `ORD-${randomBytes(5).toString('hex').toUpperCase()}`;
}
