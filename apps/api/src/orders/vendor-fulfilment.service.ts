import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OwnershipService } from '../products/ownership.service';
import { InventoryService } from '../products/inventory.service';
import { PickupService } from './pickup.service';
import { DispatchEngineService } from '../dispatch/dispatch-engine.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { assertReservationsNotReleased } from './order-release-guard';
import { OrdersService } from './orders.service';

/**
 * Vendor fulfilment (M26.3 · Part 6).
 *
 * Closes the dead end that made delivery orders unworkable: a vendor received a
 * DELIVERY order and had no action available on it at all. VendorOrderStatus had
 * no state between PENDING and the pickup-only READY_FOR_PICKUP, and
 * vendor-orders.controller exposed two routes, both pickup-only. The order sat
 * there, the delivery sat in PENDING_ASSIGNMENT, and only an administrator could
 * move either — which is exactly the manual involvement this milestone removes.
 *
 * The flow is now: PENDING → PREPARING → READY_FOR_PICKUP, where "ready" hands
 * off to automatic dispatch for DELIVERY orders and issues a collection PIN for
 * PICKUP orders.
 *
 * PICKUP delegates to PickupService rather than reimplementing PIN issuing,
 * inventory finalisation, or its notifications — pickup already worked, and
 * the point of delegating is reuse, not a rewrite. PickupService's own ready
 * check accepts the same PENDING|PREPARING allow-list this method's DELIVERY
 * path does, so a pickup order that went through startPreparing() is genuinely
 * readyable here too — the entry point and the underlying status machine now
 * agree, not just the entry point.
 */
@Injectable()
export class VendorFulfilmentService {
  private readonly logger = new Logger(VendorFulfilmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly ownership: OwnershipService,
    private readonly inventory: InventoryService,
    private readonly pickup: PickupService,
    private readonly engine: DispatchEngineService,
    private readonly dispatch: DispatchService,
    private readonly orders: OrdersService,
  ) {}

  /** Vendor: acknowledge the order and start assembling it. */
  async startPreparing(userId: string, vendorOrderId: string) {
    const vo = await this.ownedByVendor(userId, vendorOrderId);
    // Idempotent: a double-tap on a slow connection must not 409.
    if (vo.status === 'PREPARING') return this.view(vendorOrderId);
    // ORD-RELEASED-GUARD: an admin already returned this order's payment —
    // nothing may move it forward from here, checked before the ordinary
    // status allow-list so the refusal names the real reason.
    assertReservationsNotReleased(vo.order.reservationsReleasedAt);
    if (vo.status !== 'PENDING') {
      throw new ConflictException(`This order is already ${label(vo.status)}.`);
    }
    // Conditional write, guarded in the WHERE: a customer's cancellation can
    // commit between the read above and this write. An unconditional
    // `where: { id }` would silently resurrect a just-CANCELLED vendor-order
    // back to PREPARING — the same race pattern `cancelOwn` itself guards
    // against, applied here in the other direction.
    const updated = await this.prisma.vendorOrder.updateMany({
      where: { id: vendorOrderId, status: 'PENDING' },
      data: { status: 'PREPARING', preparingAt: new Date() },
    });
    if (updated.count === 0) {
      const current = await this.prisma.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId }, select: { status: true } });
      throw new ConflictException(`This order is already ${label(current.status)}.`);
    }
    await this.audit.record({
      action: 'VENDOR_ORDER_PREPARING',
      actorId: userId,
      newValue: { vendorOrderId, orderNumber: vo.order.orderNumber },
    });
    // The customer's timeline would otherwise show nothing between paying and a
    // driver appearing, which reads as a stalled order.
    await this.notifications.createInApp({
      userId: vo.order.userId,
      type: 'MARKETPLACE',
      category: 'ORDER',
      event: 'ORDER_PLACED',
      title: 'Your order is being prepared',
      body: `${vo.vendorProfile.businessName} has started preparing order ${vo.order.orderNumber}.`,
      data: { vendorOrderId },
    });
    return this.view(vendorOrderId);
  }

  /**
   * Vendor: the goods are packed and ready to hand over.
   *
   * For PICKUP this is the existing collection flow, untouched. For DELIVERY this
   * is the trigger that starts automatic dispatch — the vendor's action, not an
   * administrator's, is what puts the job in front of a driver.
   */
  async markReady(userId: string, vendorOrderId: string) {
    const vo = await this.ownedByVendor(userId, vendorOrderId);

    if (vo.deliveryMethod === 'PICKUP') {
      return this.pickup.markReadyForPickup(userId, vendorOrderId);
    }

    if (vo.status === 'READY_FOR_PICKUP') return this.view(vendorOrderId); // idempotent
    // ORD-RELEASED-GUARD: this is the step that starts automatic dispatch —
    // stop it here and no delivery is ever created for a released order.
    assertReservationsNotReleased(vo.order.reservationsReleasedAt);
    if (vo.status !== 'PENDING' && vo.status !== 'PREPARING') {
      throw new ConflictException(`Cannot ready a ${label(vo.status)} order.`);
    }

    const delivery = await this.prisma.orderDelivery.findUnique({
      where: { vendorOrderId },
      select: { id: true, status: true },
    });
    if (!delivery) {
      throw new ConflictException('This order has no delivery attached. Contact support.');
    }

    const ready = await this.prisma.$transaction(async (tx) => {
      // Conditional write, guarded in the WHERE against the exact statuses this
      // method may leave: a customer's cancellation can commit between the read
      // above and this write. An unconditional `where: { id }` would silently
      // resurrect a just-CANCELLED vendor-order back to READY_FOR_PICKUP AND
      // re-arm dispatch (below) for an order the customer has already been
      // refunded for.
      const updated = await tx.vendorOrder.updateMany({
        where: { id: vendorOrderId, status: { in: ['PENDING', 'PREPARING'] } },
        data: { status: 'READY_FOR_PICKUP', readyForPickupAt: new Date() },
      });
      if (updated.count === 0) return false;
      // Marks the delivery dispatchable. Until this is set the engine ignores it,
      // so a driver is never sent to wait at a counter for goods still being packed.
      await tx.orderDelivery.update({
        where: { id: delivery.id },
        data: { readyForDispatchAt: new Date() },
      });
      return true;
    });
    if (!ready) {
      const current = await this.prisma.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId }, select: { status: true } });
      throw new ConflictException(`Cannot ready a ${label(current.status)} order.`);
    }

    await this.audit.record({
      action: 'VENDOR_ORDER_READY_FOR_DISPATCH',
      actorId: userId,
      newValue: { vendorOrderId, deliveryId: delivery.id, orderNumber: vo.order.orderNumber },
    });
    await this.notifications.createInApp({
      userId: vo.order.userId,
      type: 'MARKETPLACE',
      category: 'ORDER',
      event: 'ORDER_PLACED',
      title: 'Your order is ready',
      body: `Order ${vo.order.orderNumber} is packed and waiting for a driver.`,
      data: { vendorOrderId },
    });

    // Dispatch is best-effort and deliberately OUTSIDE the transaction: the
    // vendor's order is ready whether or not a driver is available this second.
    // A failure here leaves the delivery dispatchable for the sweeper to retry,
    // rather than rolling back a fulfilment step the vendor has physically done.
    try {
      await this.engine.dispatch(delivery.id);
    } catch (err) {
      this.logger.error(`auto-dispatch after ready failed for ${delivery.id}: ${String(err)}`);
    }

    return this.view(vendorOrderId);
  }

  /**
   * VEND-ORDER-DECLINE: vendor declines THEIR OWN vendor-order — for when
   * they genuinely cannot fulfil it (out of stock, etc.) and an
   * administrator should not have to be involved. Releases ONLY this
   * vendor-order's own reserved stock and cancels only its own delivery;
   * every other vendor-order on the same Order, and the Order itself, are
   * left untouched and still fulfillable.
   *
   * Money: NONE for a PARTIAL decline, deliberately. The declined vendor-order's share of the
   * order's one pooled escrow and one delivery fee is left exactly as it
   * was — apportioning either is a fee-policy decision the owner has not
   * made. Do not add a partial release, a fee adjustment or a refund here.
   * The one exception is the LAST live vendor-order: when every vendor-order is declined the
   * order is cancelled and its payment released via the existing cancellation release
   * (OrdersService.finalizeFullyDeclinedOrderInTx) — no apportioning is involved, the whole
   * payment simply unwinds exactly as a customer cancellation does.
   *
   * Idempotent: a second decline on an already-CANCELLED vendor-order is a
   * no-op, same shape as startPreparing's idempotent PREPARING check above.
   */
  async decline(userId: string, vendorOrderId: string, reason: string | null) {
    const vo = await this.ownedByVendor(userId, vendorOrderId);
    if (vo.status === 'CANCELLED') return this.view(vendorOrderId); // idempotent

    // ORD-RELEASED-GUARD: an admin already returned this order's payment and
    // released every vendor-order's stock (OrdersService.releaseReservationsInTx) —
    // declining now would release this vendor-order's stock a SECOND time.
    assertReservationsNotReleased(vo.order.reservationsReleasedAt);

    const delivery = await this.prisma.orderDelivery.findUnique({ where: { vendorOrderId }, select: { id: true, status: true } });
    // The customer-already-has-the-goods refusal, same dual check
    // OrdersService.releaseReservationsInTx's own collected-check uses
    // (VendorOrder.status never moves past READY_FOR_PICKUP for a DELIVERY
    // order — the real completion signal is OrderDelivery.status).
    if (vo.status === 'PICKED_UP' || delivery?.status === 'DELIVERED') {
      throw new ConflictException('Cannot decline this order: it has already been collected — the customer already has the goods.');
    }
    // Positive allow-list (apps/api/CLAUDE.md §6): the specific statuses this
    // may still fire from, never a negative "nothing in progress" check.
    const DECLINABLE = ['PENDING', 'PREPARING', 'READY_FOR_PICKUP'] as const;
    if (!(DECLINABLE as readonly string[]).includes(vo.status)) {
      throw new ConflictException(`This order is already ${label(vo.status)}.`);
    }

    const outcome = await this.prisma.$transaction(async (tx) => {
      // Serialise declines (and the all-declined check below) per order: two vendors declining
      // the last two vendor-orders at once would each see the other still live and neither would
      // finalise the order. Row lock, held to the end of this transaction.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${vo.orderId} FOR UPDATE`;
      const fresh = await tx.order.findUniqueOrThrow({ where: { id: vo.orderId }, select: { reservationsReleasedAt: true } });
      assertReservationsNotReleased(fresh.reservationsReleasedAt);
      // Conditional write, guarded in the WHERE (same race pattern as
      // startPreparing/markReady above): a concurrent collection cannot
      // commit underneath this and then be silently overwritten to CANCELLED.
      const updated = await tx.vendorOrder.updateMany({
        where: { id: vendorOrderId, status: { in: [...DECLINABLE] } },
        data: { status: 'CANCELLED' },
      });
      if (updated.count === 0) return { applied: false as const };
      // Decided BEFORE any stock write, same ordering ORD-RELEASE-AFTER-READY
      // established for releaseReservationsInTx: whether this may still be
      // declined is resolved first, so a refusal here (delivery already
      // picked up) rolls back the status flip too, rather than leaving the
      // vendor-order CANCELLED with its delivery still live.
      await this.dispatch.cancelForDeclinedVendorOrder(tx, vendorOrderId, userId);
      const items = await tx.orderItem.findMany({ where: { vendorOrderId }, select: { productId: true, variantId: true, quantity: true } });
      const itemsReleased = await this.inventory.releaseItemsInTx(tx, items, vo.originLocationId);
      // Last live vendor-order declined: the whole order is now unfulfillable, so finish it the
      // way a customer cancellation does (order CANCELLED, payment hold released) rather than
      // leaving it PENDING with money held. Orders with any live vendor-order are left untouched.
      const live = await tx.vendorOrder.count({ where: { orderId: vo.orderId, status: { not: 'CANCELLED' } } });
      const orderFinalized = live === 0 ? (await this.orders.finalizeFullyDeclinedOrderInTx(tx, vo.orderId, userId)).finalized : false;
      return { applied: true as const, itemsReleased, orderFinalized };
    });
    if (!outcome.applied) {
      const current = await this.prisma.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId }, select: { status: true } });
      throw new ConflictException(`This order is already ${label(current.status)}.`);
    }

    await this.audit.record({
      action: 'VENDOR_ORDER_CANCELLED',
      actorId: userId,
      newValue: { vendorOrderId, orderId: vo.orderId, orderNumber: vo.order.orderNumber, actorRole: 'VENDOR', reason: reason ?? null, itemsReleased: outcome.itemsReleased, orderCancelled: outcome.orderFinalized },
    });
    await this.notifications.createInApp({
      userId: vo.order.userId,
      type: 'MARKETPLACE',
      category: 'ORDER',
      event: 'ORDER_CANCELLED',
      title: outcome.orderFinalized ? 'Your order was cancelled' : 'Part of your order was declined',
      body: outcome.orderFinalized
        ? `${vo.vendorProfile.businessName} could not fulfil order ${vo.order.orderNumber}${reason ? `: ${reason}` : '.'} Your order has been cancelled and your payment hold released.`
        : `${vo.vendorProfile.businessName} could not fulfil order ${vo.order.orderNumber}${reason ? `: ${reason}` : '.'} The rest of your order is unaffected.`,
      data: { vendorOrderId, orderId: vo.orderId, orderCancelled: outcome.orderFinalized },
    });

    return this.view(vendorOrderId);
  }

  // ---- internals ----

  private async ownedByVendor(userId: string, vendorOrderId: string) {
    const vendorProfileId = await this.ownership.vendorProfileId(userId);
    const vo = await this.prisma.vendorOrder.findUnique({
      where: { id: vendorOrderId },
      include: {
        order: { select: { userId: true, orderNumber: true, reservationsReleasedAt: true } },
        vendorProfile: { select: { userId: true, businessName: true } },
      },
    });
    // 404 rather than 403 on a cross-vendor id: a vendor should not be able to
    // probe whether another vendor's order exists.
    if (!vo || vo.vendorProfileId !== vendorProfileId) throw new NotFoundException('Order not found.');
    return vo;
  }

  private async view(vendorOrderId: string) {
    const vo = await this.prisma.vendorOrder.findUniqueOrThrow({
      where: { id: vendorOrderId },
      include: { delivery: { select: { id: true, status: true, offerCount: true } } },
    });
    return {
      id: vo.id,
      status: vo.status,
      deliveryMethod: vo.deliveryMethod,
      readyForPickupAt: vo.readyForPickupAt,
      delivery: vo.delivery,
    };
  }
}

const label = (status: string): string => status.toLowerCase().replace(/_/g, ' ');
