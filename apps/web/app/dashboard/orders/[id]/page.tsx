'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ordersApi, money, type VendorOrderView } from '../../../../lib/orders';
import { OrderStatusBadge, DeliveryBadge, DeliveryStatusBadge } from '../../../../components/orders/OrderStatusBadge';
import type { ApiError } from '../../../../lib/api';
import { Card, Alert, EmptyState, Spinner } from '../../../../components/ui';
import { VendorDeliveryPanel } from '../../../../components/VendorDeliveryPanel';
import { VendorPickupPanel } from '../../../../components/VendorPickupPanel';
import { VendorFulfilmentPanel } from '../../../../components/VendorFulfilmentPanel';
import { MessageButton } from '../../../../components/messaging/MessageButton';
import { addressLines } from '@bmpl/shared';
import { ExpandableRouteMap } from '../../../../components/maps/ExpandableRouteMap';
import type { MapPoint } from '../../../../lib/trip-map';

export default function VendorOrderDetailPage() {
  const params = useParams<{ id: string }>();
  const [vo, setVo] = useState<VendorOrderView | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading');

  const load = useCallback(() => {
    ordersApi
      .vendorGet(params.id)
      .then((r) => {
        setVo(r);
        setState('ready');
      })
      .catch((e) => setState((e as ApiError).status === 404 ? 'notfound' : 'error'));
  }, [params.id]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div>
      <Link href="/dashboard/orders" className="text-sm text-belize-blue hover:underline">← Store orders</Link>

      {state === 'loading' && (
        <div className="mt-6 flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      )}
      {state === 'notfound' && (
        <div className="mt-6">
          <EmptyState title="Order not found" />
        </div>
      )}
      {state === 'error' && (
        <Alert tone="warning" className="mt-6">
          Failed to load.
        </Alert>
      )}

      {state === 'ready' && vo && (
        <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="bmpl-page-title">{vo.orderNumber}</h1>
              <p className="text-sm text-[color:var(--bmpl-text-muted)]">
                Part of order {vo.parentOrderNumber} · placed {vo.placedAt ? new Date(vo.placedAt).toLocaleString() : ''}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <DeliveryBadge method={vo.deliveryMethod} />
              {/*
               * vo.status never advances past READY_FOR_PICKUP for a
               * DELIVERY order -- the status machine ends there by design
               * (VendorFulfilmentService's own doc). Left alone, this badge
               * kept reading READY FOR PICKUP after the delivery panel right
               * below it already said DELIVERED. vo.delivery.status is the
               * real completion signal, already fetched for that panel.
               */}
              <OrderStatusBadge status={vo.deliveryMethod === 'DELIVERY' && vo.delivery?.status === 'DELIVERED' ? 'DELIVERED' : vo.status} />
            </div>
          </div>

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Card className="p-4 text-sm">
              <p className="bmpl-label">Customer</p>
              <p className="mt-1 break-words text-[color:var(--bmpl-text-muted)]">{vo.customerName}</p>
              {vo.customerNotes && <p className="mt-2 break-words text-[color:var(--bmpl-text-muted)]">Notes: {vo.customerNotes}</p>}
              {/*
               * WS-E piece 2: the order-thread API already worked both ways
               * (a vendor opening POST /conversations/vendor-order/:id gets
               * the same 201 a customer does -- MessagingService.openVendorOrder
               * has no vendor/customer asymmetry) but only the customer's own
               * order page (apps/web/app/orders/[id]/page.tsx) ever rendered
               * this button. A vendor who could not fulfil an order also had
               * no way to tell the customer why before WS-E piece 1 -- and no
               * way to tell them anything at all, before or after, until now.
               */}
              <MessageButton kind="vendor-order" id={vo.id} label="Message customer" className="mt-3" />
            </Card>
            {vo.deliveryMethod === 'DELIVERY' && vo.deliveryAddress && (
              <Card className="p-4 text-sm">
                <p className="bmpl-label">Deliver to</p>
                <p className="mt-1 break-words text-[color:var(--bmpl-text-muted)]">
                  {vo.deliveryAddress.fullName}{vo.deliveryAddress.phone ? ` · ${vo.deliveryAddress.phone}` : ''}<br />
                  {addressLines(vo.deliveryAddress).map((line) => (
                    <Fragment key={line}>
                      {line}
                      <br />
                    </Fragment>
                  ))}
                </p>
                {/*
                 * MDF-538 (owner section 5): the vendor already sees this
                 * exact written address unconditionally, with no gate -- a
                 * map of the same address is the same information presented
                 * better, not new exposure. For a pin-only address the pin
                 * is the only location that exists, so withholding it would
                 * tell the vendor nothing at all. Read-only; a vendor packs
                 * and labels, it never navigates, so there is no "current
                 * location" or turn-by-turn affordance here.
                 */}
                {vo.deliveryAddress.latitude != null && vo.deliveryAddress.longitude != null && (
                  <ExpandableRouteMap
                    points={[
                      {
                        latitude: vo.deliveryAddress.latitude,
                        longitude: vo.deliveryAddress.longitude,
                        label: vo.deliveryAddress.fullName,
                      } satisfies MapPoint,
                    ]}
                    title={`${vo.orderNumber} · delivery address`}
                    className="mt-3"
                  />
                )}
              </Card>
            )}
            {vo.deliveryMethod === 'DELIVERY' && vo.delivery && (
              <Card className="p-4 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <p className="bmpl-label">Delivery</p>
                  <DeliveryStatusBadge delivery={vo.delivery} />
                </div>
                <p className="mt-1 text-[color:var(--bmpl-text-muted)]">
                  {vo.delivery.freeApplied ? 'Free delivery' : money(vo.delivery.feeMinor, vo.currency)}
                  {vo.delivery.estimate && (
                    <> · Est. {vo.delivery.estimate.label ?? `${vo.delivery.estimate.minHours}–${vo.delivery.estimate.maxHours} h`}</>
                  )}
                </p>
                {vo.delivery.instructions && <p className="mt-2 break-words text-[color:var(--bmpl-text-muted)]">Instructions: {vo.delivery.instructions}</p>}
              </Card>
            )}
          </div>

          {vo.deliveryMethod === 'DELIVERY' && (
            <div className="mt-4 grid gap-4">
              {/* Fulfilment first: this is what the vendor acts on. The delivery
                  panel below it is progress they watch, not something they drive. */}
              <VendorFulfilmentPanel
                vendorOrderId={vo.id}
                status={vo.status as 'PENDING' | 'PREPARING' | 'READY_FOR_PICKUP' | 'PICKED_UP' | 'CANCELLED'}
                deliveryStatus={vo.delivery?.status ?? null}
                onChanged={load}
              />
              {vo.delivery?.id && <VendorDeliveryPanel deliveryId={vo.delivery.id} />}
            </div>
          )}

          {vo.deliveryMethod === 'PICKUP' && (
            <div className="mt-4">
              <VendorPickupPanel
                vendorOrderId={vo.id}
                status={vo.status}
                pickedUpAt={vo.pickedUpAt}
                onChanged={load}
              />
            </div>
          )}

          <div className="mt-4 overflow-x-auto rounded-bmpl-xl border border-slate-200 bg-white shadow-bmpl-sm">
            <table className="w-full min-w-[36rem] text-sm">
              <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Item</th>
                  <th className="px-4 py-3">SKU</th>
                  <th className="px-4 py-3">Unit</th>
                  <th className="px-4 py-3">Qty</th>
                  <th className="px-4 py-3">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {vo.items.map((it, i) => (
                  <tr key={i} className="border-t border-slate-100">
                    <td className="px-4 py-3">
                      <span className="font-medium text-belize-navy">{it.productTitle}</span>
                      {it.variantTitle && <span className="text-slate-500"> · {it.variantTitle}</span>}
                    </td>
                    <td className="px-4 py-3 text-slate-500">{it.sku ?? '—'}</td>
                    <td className="px-4 py-3 text-slate-600">{money(it.unitPriceMinor, it.currency)}</td>
                    <td className="px-4 py-3 text-slate-600">{it.quantity}</td>
                    <td className="px-4 py-3 font-semibold text-belize-navy">{money(it.subtotalMinor, it.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-4 flex justify-end">
            <Card className="flex w-full max-w-xs justify-between p-4 text-sm">
              <span className="font-semibold text-[color:var(--bmpl-text)]">Store subtotal</span>
              <span className="font-bold text-[color:var(--bmpl-text)]">{money(vo.subtotalMinor, vo.currency)} {vo.currency}</span>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
