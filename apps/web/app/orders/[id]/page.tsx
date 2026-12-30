'use client';

import { Fragment, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ordersApi, money, type OrderView } from '../../../lib/orders';
import { paymentExplanation } from '../../../lib/wallet';
import { ORDER_PLACED_MESSAGE } from '../../../lib/order-placed';
import { OrderStatusBadge, DeliveryBadge, DeliveryStatusBadge } from '../../../components/orders/OrderStatusBadge';
import { paymentsApi, type PaymentDetail } from '../../../lib/payments';
import { PaymentStatusBadge, HoldStatusBadge } from '../../../components/payments/PaymentStatusBadge';
import type { ApiError } from '../../../lib/api';
import { Alert, Card, PageHeader, Spinner } from '../../../components/ui';
import { DeliveryTracker } from '../../../components/DeliveryTracker';
import { CustomerPickupCode } from '../../../components/CustomerPickupCode';
import { MessageButton } from '../../../components/messaging/MessageButton';
import { SupportLink } from '../../../components/messaging/SupportLink';
import { ConfirmDialog } from '../../../components/ConfirmDialog';
import { addressLines } from '@bmpl/shared';

export default function OrderDetailPage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const search = useSearchParams();
  const placed = search.get('placed') === '1';
  // WS1-CHECKOUT-INTEGRITY: set by checkout/page.tsx only when the server's
  // own idempotency check recognised a repeated submission and returned the
  // ORIGINAL order instead of creating a second one. Mutually exclusive with
  // `placed` by construction (checkout picks exactly one query string) --
  // never both, so this is never rendered as a second confirmation stacked
  // on top of a first.
  const replayed = search.get('replayed') === '1';
  const [order, setOrder] = useState<OrderView | null>(null);
  const [payment, setPayment] = useState<PaymentDetail | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);

  function load() {
    return ordersApi
      .getOwn(params.id)
      .then((o) => {
        setOrder(o);
        setState('ready');
        // Payment record is created with the order (M11 foundation) — best-effort.
        paymentsApi.forOrder(params.id).then(setPayment).catch(() => setPayment(null));
      })
      .catch((e) => {
        const err = e as ApiError;
        if (err.status === 401) router.push(`/login?next=${encodeURIComponent(`/orders/${params.id}`)}`);
        else if (err.status === 404) setState('notfound');
        else setState('error');
      });
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.id, router]);

  // Visible only while the server's own window is still open — every
  // vendor-order still PENDING. The server re-checks this itself on submit
  // (the realistic race: a vendor starts preparing while this page sits
  // open), so this is a UI affordance, not the authority.
  const cancellable = order?.status === 'PENDING' && order.vendorOrders.every((vo) => vo.status === 'PENDING');

  async function cancelOrder() {
    setCancelError(null);
    setCancelling(true);
    try {
      await ordersApi.cancel(params.id);
      setCancelDialogOpen(false);
      await load();
    } catch (err) {
      setCancelError((err as ApiError).message ?? 'We could not cancel this order.');
      // The realistic case for a refusal: a vendor started preparing while
      // this page was open. Refetch here too, not only on success, so the
      // button and the vendor-order display correct themselves while the
      // customer is still looking at the error — not only after a manual
      // reload.
      await load();
    } finally {
      setCancelling(false);
    }
  }

  return (
    <>
      <div className="container-bmpl py-10">
        <Link href="/orders" className="text-sm text-[color:var(--bmpl-link)] hover:underline">← Your orders</Link>

        {state === 'loading' && (
          <div className="mt-8 flex flex-col items-center gap-3 rounded-bmpl-xl border border-slate-200 bg-white p-14 text-center">
            <Spinner />
            <p className="text-sm text-slate-600">Loading…</p>
          </div>
        )}
        {state === 'notfound' && (
          <div className="mt-8 rounded-bmpl-xl border border-slate-200 bg-white p-10 text-center text-slate-600">Order not found.</div>
        )}
        {state === 'error' && <Alert tone="error" title="We couldn’t load this order." className="mt-8" />}

        {state === 'ready' && order && (
          <>
            {placed && (
              // Shown on BOTH payment paths, so it claims neither payment nor
              // order state — the status badge owns that truth (BMPL-155).
              <Alert tone="success" title="Order placed 🎉" className="mt-4">
                {ORDER_PLACED_MESSAGE}
              </Alert>
            )}
            {replayed && (
              // WS1-CHECKOUT-INTEGRITY: `replayed` now fires for three
              // server-side reasons (idempotency-key fast-path, idempotency
              // concurrent race, and the cart-lock race between two tabs on
              // the SAME cart) and this wording has to read correctly for
              // all three, not just the retry case it was first written
              // for. The earlier copy ("an order already in progress for
              // this submission") was wrong on two counts for a two-tab
              // customer who never retried anything: the order is not "in
              // progress" -- it is already placed -- and it is not "this
              // submission" -- their tab's request was a genuine, distinct
              // submission that lost a race, not a repeat of one. "Already
              // placed" is true and unambiguous either way: on a retry,
              // placed by the earlier attempt; on a two-tab race, placed by
              // whichever tab's request the server committed first.
              <Alert tone="success" title="This is your existing order" className="mt-4">
                This order was already placed — nothing new was created or charged.
              </Alert>
            )}

            <div className="mt-4">
              <PageHeader
                title={order.orderNumber}
                description={`Placed ${new Date(order.placedAt).toLocaleString()}`}
                actions={
                  <>
                    {cancellable && (
                      <button
                        type="button"
                        onClick={() => setCancelDialogOpen(true)}
                        disabled={cancelling}
                        className="rounded-bmpl-md border border-red-200 px-3 py-1.5 text-sm font-medium text-red-600 transition hover:bg-red-50 disabled:opacity-50"
                      >
                        {cancelling ? 'Cancelling…' : 'Cancel order'}
                      </button>
                    )}
                    <OrderStatusBadge status={order.status} />
                  </>
                }
              />
            </div>

            <ConfirmDialog
              open={cancelDialogOpen}
              title="Cancel this order?"
              description="If payment was already authorized, the amount will be returned to your BML wallet balance. This cannot be undone."
              confirmLabel={cancelling ? 'Cancelling…' : 'Cancel order'}
              cancelLabel="Keep order"
              busy={cancelling}
              error={cancelError}
              onConfirm={cancelOrder}
              onClose={() => setCancelDialogOpen(false)}
            />

            {order.deliveryAddress && (
              <Card className="p-4 text-sm">
                <p className="bmpl-label">Delivery address</p>
                <p className="mt-1 text-[color:var(--bmpl-text-secondary)]">
                  {order.deliveryAddress.fullName}{order.deliveryAddress.phone ? ` · ${order.deliveryAddress.phone}` : ''}<br />
                  {addressLines(order.deliveryAddress).map((line) => (
                    <Fragment key={line}>
                      {line}
                      <br />
                    </Fragment>
                  ))}
                </p>
              </Card>
            )}

            {/* Payment status placeholder (M11 foundation — no payment button) */}
            <Card className="mt-4 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="bmpl-label">Payment</p>
                {payment ? <PaymentStatusBadge status={payment.status} /> : <span className="text-xs text-[color:var(--bmpl-text-muted-strong)]">—</span>}
              </div>
              {payment && (
                <div className="mt-2 flex flex-wrap items-center gap-3 text-sm text-[color:var(--bmpl-text-muted-strong)]">
                  <Link href={`/payments/${payment.id}`} className="text-[color:var(--bmpl-link)] hover:underline">{payment.paymentNumber}</Link>
                  <span>{payment.methodType === 'WALLET' ? 'Platform wallet' : payment.methodType}</span>
                  {payment.holds[0] && <HoldStatusBadge status={payment.holds[0].status} />}
                </div>
              )}
              {/* The real state, in the customer's words. This used to say
                  "payment processing coming next — no funds have moved", which
                  stopped being true the moment the wallet went live and would
                  have told somebody their money was untouched while it sat in
                  escrow. */}
              {payment ? (
                <p className="mt-2 text-xs text-[color:var(--bmpl-text-muted-strong)]">{paymentExplanation(payment.status, payment.amountMinor)}</p>
              ) : (
                <p className="mt-2 text-xs text-[color:var(--bmpl-text-muted)]">No payment record for this order.</p>
              )}
            </Card>

            <div className="mt-6 space-y-4">
              {order.vendorOrders.map((vo) => (
                <Card key={vo.id} className="overflow-hidden">
                  <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
                    <div className="flex flex-wrap min-w-0 items-center gap-2">
                      <Link href={`/store/${vo.vendor.slug}`} className="min-w-0 break-words font-semibold text-[color:var(--bmpl-text)] hover:text-[color:var(--bmpl-link)]">{vo.vendor.businessName}</Link>
                      <DeliveryBadge method={vo.deliveryMethod} />
                      {/* This store's own progress (PENDING → PREPARING → …) — the
                          sibling vendor-order detail page (dashboard/orders/[id])
                          already shows this; previously only the top-level order
                          badge above was shown here, which stays PENDING for the
                          whole order even once a store has moved this vendor-order
                          along, leaving a pickup customer with nothing to see
                          between placing the order and the pickup code appearing. */}
                      <OrderStatusBadge status={vo.status} />
                    </div>
                    <span className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{vo.orderNumber}</span>
                  </header>
                  <ul className="divide-y divide-slate-100">
                    {vo.items.map((it, i) => (
                      <li key={i} className="flex items-center gap-3 p-4">
                        <div className="flex h-14 w-14 flex-shrink-0 items-center justify-center overflow-hidden rounded-bmpl-md bg-slate-100 text-[10px] text-slate-300">
                          {it.imageUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={it.imageUrl} alt={it.productTitle} className="h-full w-full object-cover" />
                          ) : 'No image'}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="font-medium text-[color:var(--bmpl-text)]">{it.productTitle}</p>
                          {it.variantTitle && <p className="text-xs text-[color:var(--bmpl-text-muted)]">{it.variantTitle}</p>}
                          <p className="text-xs text-[color:var(--bmpl-text-muted)]">{money(it.unitPriceMinor, it.currency)} × {it.quantity}</p>
                        </div>
                        <span className="text-sm font-semibold text-[color:var(--bmpl-text)]">{money(it.subtotalMinor, it.currency)}</span>
                      </li>
                    ))}
                  </ul>
                  {vo.deliveryMethod === 'DELIVERY' && vo.delivery && (
                    <div className="space-y-1 border-t border-slate-100 px-4 py-2 text-xs text-[color:var(--bmpl-text-muted-strong)]">
                      <div className="flex flex-wrap items-center gap-2">
                        <DeliveryStatusBadge delivery={vo.delivery} />
                        <span>{vo.delivery.freeApplied ? 'Free delivery' : money(vo.delivery.feeMinor, vo.currency)}</span>
                        {vo.delivery.estimate && (
                          <span>
                            · Est. {vo.delivery.estimate.label ?? `${vo.delivery.estimate.minHours}–${vo.delivery.estimate.maxHours} h`}
                          </span>
                        )}
                      </div>
                      {vo.delivery.instructions && <p className="text-[color:var(--bmpl-text-muted)]">Instructions: {vo.delivery.instructions}</p>}
                    </div>
                  )}
                  {vo.deliveryMethod === 'DELIVERY' && vo.delivery?.id && (
                    <DeliveryTracker deliveryId={vo.delivery.id} />
                  )}
                  {vo.deliveryMethod === 'DELIVERY' && vo.delivery?.id && (
                    <div className="border-t border-slate-100 px-4">
                      <SupportLink type="DELIVERY" id={vo.delivery.id} reference={vo.orderNumber} label="Get help with this delivery" />
                    </div>
                  )}
                  {vo.deliveryMethod === 'PICKUP' && <CustomerPickupCode vendorOrderId={vo.id} />}
                  {vo.customerNotes && <p className="border-t border-slate-100 px-4 py-2 text-xs text-[color:var(--bmpl-text-muted)]">Notes: {vo.customerNotes}</p>}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-4 py-2">
                    <MessageButton kind="vendor-order" id={vo.id} />
                    <div className="flex items-center gap-2 text-sm">
                      <span className="text-[color:var(--bmpl-text-muted)]">Store subtotal</span>
                      <span className="font-semibold text-[color:var(--bmpl-text)]">{money(vo.subtotalMinor, vo.currency)}</span>
                    </div>
                  </div>
                </Card>
              ))}
            </div>

            <div className="mt-4">
              <SupportLink type="ORDER" id={order.id} reference={order.orderNumber} label="Get help with this order" />
            </div>

            <div className="mt-6 flex justify-end">
              <Card className="w-full max-w-xs p-4 text-sm">
                <div className="flex justify-between"><span className="text-[color:var(--bmpl-text-muted)]">Subtotal</span><span className="font-medium">{money(order.subtotalMinor, order.currency)}</span></div>
                <div className="mt-1 flex justify-between">
                  <span className="text-[color:var(--bmpl-text-muted)]">Delivery</span>
                  <span className="font-medium">
                    {order.vendorOrders.some((vo) => vo.deliveryMethod === 'DELIVERY')
                      ? order.deliveryFeeMinor === 0
                        ? 'Free'
                        : money(order.deliveryFeeMinor, order.currency)
                      : '—'}
                  </span>
                </div>
                <div className="mt-1 flex justify-between border-t border-slate-100 pt-2 text-base"><span className="font-semibold text-[color:var(--bmpl-text)]">Total</span><span className="font-bold text-[color:var(--bmpl-text)]">{money(order.totalMinor, order.currency)} {order.currency}</span></div>
              </Card>
            </div>
          </>
        )}
      </div>
    </>
  );
}
