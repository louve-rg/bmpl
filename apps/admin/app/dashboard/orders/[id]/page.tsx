'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api } from '../../../../lib/api';
import { StatusBadge } from '../../../../components/StatusBadge';
import { Badge, Breadcrumbs, Button, Card, Spinner } from '../../../../components/ui';
import { adminCrumbs } from '../../../../lib/admin-nav';
import { addressLines } from '@bmpl/shared';
import { AddressMapPreview } from '../../../../components/maps/AddressMapPreview';
import type { MapPoint } from '../../../../lib/trip-map';
import { diagnoseOrder } from '../../../../lib/order-diagnosis';
import { OrderResolution } from '../../../../components/OrderResolution';
import { AdminConfirmPickupPanel } from '../../../../components/AdminConfirmPickupPanel';
import type { OrderPayment, OrderResolutionState } from '../../../../lib/order-resolution';
import { money } from '../../../../lib/money';

/**
 * MDF-ADMIN-CONFIRM-PICKUP: mirrors `PickupService.adminConfirmPickup`'s own
 * up-front refusal (pickup.service.ts:96-106) as a positive allow-list, not
 * "not finished yet" — a vendor-order that is not a PICKUP, already
 * PICKED_UP, or whose order already had its reservations released is
 * refused unconditionally by the server too, so offering the trigger there
 * is a button guaranteed to be refused. READY_FOR_PICKUP and PENDING are
 * the only statuses the server's own allow-list accepts. The server's own
 * guard is what actually enforces this; a drift between this list and that
 * one surfaces through the real refusal message, same discipline as
 * `OrderResolution`'s `resolution` fields on this same page.
 */
const canOfferAdminConfirmPickup = (vo: Pick<VendorOrder, 'deliveryMethod' | 'status'>, reservationsReleasedAt: string | null | undefined) =>
  vo.deliveryMethod === 'PICKUP' && (vo.status === 'READY_FOR_PICKUP' || vo.status === 'PENDING') && reservationsReleasedAt == null;

interface Item {
  productTitle: string;
  variantTitle: string | null;
  sku: string | null;
  unitPriceMinor: number;
  quantity: number;
  subtotalMinor: number;
}
interface DeliveryEstimate {
  minHours: number;
  maxHours: number;
  label: string | null;
}
interface Delivery {
  status: string;
  feeMinor: number;
  freeApplied: boolean;
  estimate: DeliveryEstimate | null;
  instructions: string | null;
}
interface VendorOrder {
  id: string;
  orderNumber: string;
  status: string;
  deliveryMethod: 'PICKUP' | 'DELIVERY';
  delivery: Delivery | null;
  customerNotes: string | null;
  itemCount: number;
  subtotalMinor: number;
  vendor: { businessName: string };
  items: Item[];
  // Which of the vendor's locations fulfilled this order (BMPL-175/354). Null
  // for an order placed before the vendor's own location fulfilled it, or one
  // placed before per-location tracking existed at all — that is permanent
  // history, not a loading state, so it is never shown as an error.
  originLocation?: { id: string; label: string } | null;
  // Present once the API reports reservation state (WS6); absent on an older API.
  reservation?: { state: string; itemsReserved: number };
  // MDF-ADMIN-CONFIRM-PICKUP: context for the confirm-pickup override panel
  // (#1065, orders.service.ts:1271-1272). Absent on an older cached read;
  // readyForPickupAt is nullable (not yet marked ready). Both are
  // informational only -- see AdminConfirmPickupPanel's docstring.
  pickupPinAttempts?: number | null;
  readyForPickupAt?: string | null;
}
interface AdminOrder {
  id: string;
  orderNumber: string;
  status: string;
  itemCount: number;
  subtotalMinor: number;
  deliveryFeeMinor: number;
  totalMinor: number;
  currency: string;
  placedAt: string;
  customer: { name: string; email: string };
  // addressLine1 is nullable: an address may be pinned rather than written.
  // latitude/longitude are optional until MDF-538's apps/api change lands --
  // absent, not null, on today's API response.
  deliveryAddress: { fullName: string; phone: string; addressLine1: string | null; addressLine2: string | null; city: string; district: string; country: string; latitude?: number | null; longitude?: number | null } | null;
  vendorOrders: VendorOrder[];
  // WS6 additions. All absent on an API that predates them: the resolution
  // controls then do not render at all, rather than appearing and failing.
  reservationsReleasedAt?: string | null;
  payment?: OrderPayment | null;
  resolution?: OrderResolutionState;
}


export default function AdminOrderDetailPage() {
  const params = useParams<{ id: string }>();
  const [order, setOrder] = useState<AdminOrder | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [canManage, setCanManage] = useState(false);
  const [confirmingPickup, setConfirmingPickup] = useState<{ id: string; orderNumber: string; pickupPinAttempts?: number | null; readyForPickupAt?: string | null } | null>(null);

  const load = useCallback(async () => {
    try {
      setOrder(await api.get<AdminOrder>(`/admin/orders/${params.id}`));
      setState('ready');
    } catch {
      setState('error');
    }
  }, [params.id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => setCanManage((me.adminPermissions ?? []).includes('orders.manage')))
      .catch(() => setCanManage(false));
  }, []);

  if (state === 'loading')
    return (
      <div>
        <Breadcrumbs items={adminCrumbs(['Orders', '/dashboard/orders'], 'Order')} className="mb-3" />
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      </div>
    );
  if (state === 'error' || !order)
    return (
      <div>
        <Breadcrumbs items={adminCrumbs(['Orders', '/dashboard/orders'], 'Order')} className="mb-3" />
        <p className="text-sm text-[color:var(--bmpl-text-muted)]">Order not found.</p>
      </div>
    );

  const diagnosis = diagnoseOrder(order);

  return (
    <div>
      <Breadcrumbs items={adminCrumbs(['Orders', '/dashboard/orders'], order.orderNumber)} className="mb-3" />
      <Link href="/dashboard/orders" className="text-sm font-medium text-belize-blue hover:underline">← Orders</Link>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="bmpl-page-title">{order.orderNumber}</h1>
          <p className="mt-1 min-w-0 break-words text-sm text-[color:var(--bmpl-text-muted)]">{order.customer.name} · {order.customer.email} · {new Date(order.placedAt).toLocaleString()}</p>
        </div>
        <StatusBadge status={order.status} />
      </div>

      <section aria-labelledby="order-diagnosis-title">
        <Card className="mt-4 p-4 text-sm">
          <h2 id="order-diagnosis-title" className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Order progress</h2>
          <p className="mt-1 font-medium text-[color:var(--bmpl-text)]">{diagnosis.headline}</p>
          <ul className="mt-2 space-y-2">
            {diagnosis.vendorOrders.map((v) => (
              <li key={v.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-slate-100 pt-2 first:border-t-0 first:pt-0">
                <span className="min-w-0 break-words font-medium text-belize-navy">{v.vendorName}</span>
                <StatusBadge status={v.status} />
                {v.holding && <Badge tone="warning">Holding the order</Badge>}
                <span className="basis-full break-words text-[color:var(--bmpl-text-muted)]">{v.waitingOn}</span>
              </li>
            ))}
          </ul>
        </Card>
      </section>

      {order.resolution && (
        <OrderResolution
          orderId={order.id}
          orderStatus={order.status}
          canManage={canManage}
          resolution={order.resolution}
          payment={order.payment ?? null}
          currency={order.currency}
          reservationsReleasedAt={order.reservationsReleasedAt ?? null}
          vendorReservations={order.vendorOrders.flatMap((v) => (v.reservation ? [{ vendorName: v.vendor.businessName, orderNumber: v.orderNumber, reservation: v.reservation }] : []))}
          onResolved={load}
        />
      )}

      {order.deliveryAddress && (
        <Card className="mt-4 p-4 text-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Delivery address</p>
          <p className="mt-1 break-words text-[color:var(--bmpl-text-muted)]">
            {order.deliveryAddress.fullName} — {addressLines(order.deliveryAddress).join(', ')}
          </p>
          <p className="mt-1 text-[color:var(--bmpl-text-muted)]">{order.deliveryAddress.phone}</p>
          {/* MDF-538 (owner section 8): the pin, against the written address
              above, not instead of it -- read-only, tap-to-load, no editing
              here. Shows nothing until the address actually has a pin, which
              is honest: a text-only order never claims a location it wasn't
              given one for. */}
          <AddressMapPreview
            points={
              order.deliveryAddress.latitude != null && order.deliveryAddress.longitude != null
                ? ([
                    {
                      latitude: order.deliveryAddress.latitude,
                      longitude: order.deliveryAddress.longitude,
                      label: order.deliveryAddress.fullName,
                    },
                  ] as MapPoint[])
                : []
            }
            title={`${order.orderNumber} · delivery address`}
            className="mt-3"
          />
        </Card>
      )}

      <div className="mt-5 space-y-4">
        {order.vendorOrders.map((vo) => (
          <Card key={vo.id} className="overflow-hidden p-0">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-4 py-3">
              <span className="min-w-0 break-words font-semibold text-belize-navy">{vo.vendor.businessName}</span>
              <span className="flex shrink-0 flex-wrap items-center gap-1.5 text-xs text-slate-500">
                {vo.orderNumber}
                <Badge tone={vo.deliveryMethod === 'DELIVERY' ? 'info' : 'neutral'}>{vo.deliveryMethod === 'DELIVERY' ? 'Delivery' : 'Pickup'}</Badge>
                <StatusBadge status={vo.status} />
                {/* MDF-ADMIN-CONFIRM-PICKUP: the only caller anywhere in apps/admin
                    for POST /admin/orders/vendor-orders/:vendorOrderId/confirm-pickup
                    — see AdminConfirmPickupPanel for the full design and the
                    permission this is gated on (orders.manage, the same /me read
                    this page already does for canManage). */}
                {canManage && canOfferAdminConfirmPickup(vo, order.reservationsReleasedAt) && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setConfirmingPickup({ id: vo.id, orderNumber: vo.orderNumber, pickupPinAttempts: vo.pickupPinAttempts, readyForPickupAt: vo.readyForPickupAt })
                    }
                  >
                    Confirm pickup (admin)
                  </Button>
                )}
              </span>
            </header>
            {vo.originLocation && (
              <p className="break-words border-b border-slate-100 px-4 py-1.5 text-xs text-[color:var(--bmpl-text-muted)]">
                Fulfilled from <span className="font-medium text-[color:var(--bmpl-text-muted)]">{vo.originLocation.label}</span>
              </p>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <tbody>
                  {vo.items.map((it, i) => (
                    <tr key={i} className="border-t border-slate-100 first:border-t-0">
                      <td className="px-4 py-2">{it.productTitle}{it.variantTitle ? ` · ${it.variantTitle}` : ''}</td>
                      <td className="px-4 py-2 text-[color:var(--bmpl-text-muted)]">{it.sku ?? '—'}</td>
                      <td className="px-4 py-2 text-[color:var(--bmpl-text-muted)]">{money(it.unitPriceMinor, order.currency)} × {it.quantity}</td>
                      <td className="px-4 py-2 text-right font-semibold text-[color:var(--bmpl-text)]">{money(it.subtotalMinor, order.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {vo.deliveryMethod === 'DELIVERY' && vo.delivery && (
              <div className="space-y-1 border-t border-slate-100 px-4 py-2.5 text-xs text-[color:var(--bmpl-text-muted)]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-[color:var(--bmpl-text-muted)]">Delivery:</span>
                  <span>{vo.delivery.freeApplied ? 'Free delivery' : money(vo.delivery.feeMinor, order.currency)}</span>
                  {vo.delivery.estimate && (
                    <span className="text-[color:var(--bmpl-text-muted)]">
                      · {vo.delivery.estimate.label ?? `${vo.delivery.estimate.minHours}–${vo.delivery.estimate.maxHours} h`}
                    </span>
                  )}
                  <StatusBadge status={vo.delivery.status} />
                </div>
                {vo.delivery.instructions && <p className="break-words text-[color:var(--bmpl-text-muted)]">Instructions: {vo.delivery.instructions}</p>}
              </div>
            )}
            {vo.customerNotes && <p className="break-words border-t border-slate-100 px-4 py-2 text-xs text-[color:var(--bmpl-text-muted)]">Notes: {vo.customerNotes}</p>}
          </Card>
        ))}
      </div>

      <div className="mt-4 flex justify-end">
        <Card className="w-full max-w-xs p-4 text-sm">
          <div className="flex justify-between text-[color:var(--bmpl-text-muted)]"><span>Subtotal</span><span>{money(order.subtotalMinor, order.currency)}</span></div>
          <div className="flex justify-between text-[color:var(--bmpl-text-muted)]">
            <span>Delivery</span>
            <span>{order.vendorOrders.some((vo) => vo.deliveryMethod === 'DELIVERY') ? (order.deliveryFeeMinor === 0 ? 'Free' : money(order.deliveryFeeMinor, order.currency)) : '—'}</span>
          </div>
          <div className="mt-1 flex justify-between border-t border-slate-100 pt-2 text-base"><span className="font-semibold text-[color:var(--bmpl-text)]">Total</span><span className="font-bold text-[color:var(--bmpl-text)]">{money(order.totalMinor, order.currency)}</span></div>
        </Card>
      </div>

      {confirmingPickup && (
        <AdminConfirmPickupPanel
          vendorOrderId={confirmingPickup.id}
          orderNumber={confirmingPickup.orderNumber}
          pickupPinAttempts={confirmingPickup.pickupPinAttempts}
          readyForPickupAt={confirmingPickup.readyForPickupAt}
          onClose={() => setConfirmingPickup(null)}
          onConfirmed={async () => {
            setConfirmingPickup(null);
            await load();
          }}
        />
      )}
    </div>
  );
}
