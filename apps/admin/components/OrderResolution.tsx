'use client';

import { useState } from 'react';
import { api } from '../lib/api';
import type { ApiError } from '../lib/api';
import { Alert, Badge, Button, Card, Field, Textarea } from './ui';
import { ConfirmDialog } from './ConfirmDialog';
import { StatusBadge } from './StatusBadge';
import { money } from '../lib/money';
import { moneyEffect, reasonError, returnedAmountSentence, REASON_MAX, type OrderPayment, type OrderResolutionState } from '../lib/order-resolution';

/**
 * WS6: the resolution surface for a stuck marketplace order. Every control
 * states what will happen BEFORE it is pressed, requires a reason (4-500, the
 * API's own rule), and reports what happened AFTER, with the server's own
 * refusal text shown verbatim. Whether a control is available is decided by
 * the server (`resolution`), never re-derived here. No refund control: money
 * only moves exactly as the customer's own cancellation moves it.
 */
export interface VendorReservation {
  vendorName: string;
  orderNumber: string;
  reservation: { state: string; itemsReserved: number };
}

type Kind = 'cancel' | 'release';

export function OrderResolution({
  orderId,
  orderStatus,
  canManage,
  resolution,
  payment,
  currency,
  reservationsReleasedAt,
  vendorReservations,
  onResolved,
}: {
  orderId: string;
  orderStatus: string;
  canManage: boolean;
  resolution: OrderResolutionState;
  payment: OrderPayment | null;
  /** The order's own currency: the payment/hold payloads here carry none. */
  currency: string;
  reservationsReleasedAt: string | null;
  vendorReservations: VendorReservation[];
  onResolved: () => Promise<void> | void;
}) {
  const [open, setOpen] = useState<Kind | null>(null);
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Cancelling an order is the one destructive, irreversible action on this
  // panel (release-reservations is not — the order stays open) — it is the
  // only one of the two that gets the platform-wide cancellation pop-up on
  // top of the existing reason entry, which stays as-is.
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  const rErr = touched ? reasonError(reason) : null;

  function choose(kind: Kind) {
    setOpen(open === kind ? null : kind);
    setReason('');
    setTouched(false);
    setError(null);
    setDone(null);
  }

  function openCancelConfirm() {
    setTouched(true);
    if (reasonError(reason)) return;
    setError(null);
    setConfirmCancelOpen(true);
  }

  async function submit(kind: Kind) {
    setTouched(true);
    if (reasonError(reason)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ already?: boolean; alreadyReleased?: boolean; escrowReturnedMinor?: number | null }>(
        `/admin/orders/${orderId}/${kind === 'cancel' ? 'cancel' : 'release-reservations'}`,
        { reason: reason.trim() },
      );
      const already = kind === 'cancel' ? res?.already : res?.alreadyReleased;
      setDone(
        already
          ? 'Nothing changed: this had already been done.'
          : kind === 'cancel'
            ? ['Order cancelled. Its vendor orders are cancelled and stock is back on the shelf.', returnedAmountSentence(res?.escrowReturnedMinor, currency), 'The details are updated.'].filter(Boolean).join(' ')
            : ['Reservations released: stock is back on the shelf and the payment hold is released.', returnedAmountSentence(res?.escrowReturnedMinor, currency), 'The order itself is NOT cancelled; it is still open.'].filter(Boolean).join(' '),
      );
      setOpen(null);
      setReason('');
      setTouched(false);
      setConfirmCancelOpen(false);
      await onResolved();
    } catch (e) {
      setError((e as ApiError).message ?? 'The request failed. Nothing was confirmed; reload the order to see its real state.');
    } finally {
      setBusy(false);
    }
  }

  const terminal = orderStatus === 'CANCELLED';

  return (
    <section aria-labelledby="order-resolution-title" className="mt-4">
      <Card className="p-4 text-sm">
        <h2 id="order-resolution-title" className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">
          Resolution
        </h2>

        <div className="mt-2 space-y-1 text-[color:var(--bmpl-text-muted)]">
          <p>
            Reservations:{' '}
            {reservationsReleasedAt ? <Badge tone="success">Released {new Date(reservationsReleasedAt).toLocaleString()}</Badge> : <Badge tone="warning">Held</Badge>}
          </p>
          <ul className="space-y-0.5">
            {vendorReservations.map((v) => (
              <li key={v.orderNumber} className="break-words">
                {v.vendorName} ({v.orderNumber}):{' '}
                {v.reservation.state === 'HELD'
                  ? `${v.reservation.itemsReserved} line(s) of stock held`
                  : v.reservation.state === 'RELEASED'
                    ? 'stock released'
                    : v.reservation.state === 'NONE'
                      ? 'no stock reservation held'
                      : v.reservation.state}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-1.5">
            <span>Payment:</span>
            {payment ? (
              <>
                <span>{payment.paymentNumber}</span>
                <StatusBadge status={payment.status} />
                <span>{money(payment.amountMinor, currency)}</span>
                {payment.holds.map((h) => (
                  <span key={h.id} className="inline-flex items-center gap-1">
                    hold <StatusBadge status={h.status} />
                  </span>
                ))}
              </>
            ) : (
              <span>none on record</span>
            )}
          </div>
        </div>

        {done && (
          <div role="status" className="mt-3 rounded-bmpl-lg border border-emerald-300 bg-emerald-50 px-4 py-3 text-emerald-900">
            {done}
          </div>
        )}

        {terminal && <p className="mt-3 font-medium text-[color:var(--bmpl-text)]">This order is cancelled. There is nothing left to resolve.</p>}

        {!canManage && !terminal && (
          <p className="mt-3 text-[color:var(--bmpl-text-muted)]">Your account can view this order but not resolve it (it needs the orders.manage permission).</p>
        )}

        {canManage && !terminal && (
          <div className="mt-3 space-y-3">
            <ActionBlock
              kind="cancel"
              title="Cancel this order"
              available={resolution.canCancel}
              unavailableReason={resolution.cannotCancelReason}
              before={`Ends the whole order: every vendor order is cancelled, any delivery not yet picked up is cancelled, stock returns to the shelf and the payment is cancelled. ${moneyEffect(payment, currency)} This cannot be undone.`}
              confirmLabel="Cancel the order"
              destructive
              open={open === 'cancel'}
              onToggle={() => choose('cancel')}
              reason={reason}
              onReason={setReason}
              onBlur={() => setTouched(true)}
              reasonErr={rErr}
              busy={busy}
              onSubmit={openCancelConfirm}
            />
            <ActionBlock
              kind="release"
              title="Release reservations only"
              available={resolution.canRelease}
              unavailableReason={resolution.cannotReleaseReason}
              before={`Returns stock to the shelf and releases the payment hold. It does NOT cancel the order: the order and its vendor orders stay open, now without stock or payment behind them. Use Cancel to end the order. ${moneyEffect(payment, currency)}`}
              confirmLabel="Release reservations"
              open={open === 'release'}
              onToggle={() => choose('release')}
              reason={reason}
              onReason={setReason}
              onBlur={() => setTouched(true)}
              reasonErr={rErr}
              busy={busy}
              onSubmit={() => void submit('release')}
            />
          </div>
        )}

        {error && (
          <Alert tone="error" className="mt-3" title="Not done">
            {error}
          </Alert>
        )}
      </Card>

      <ConfirmDialog
        open={confirmCancelOpen}
        title="Cancel this order?"
        description={`Ends the whole order: every vendor order is cancelled, any delivery not yet picked up is cancelled, stock returns to the shelf and the payment is cancelled. ${moneyEffect(payment, currency)} This cannot be undone.`}
        confirmLabel="Yes, cancel this order"
        cancelLabel="No, keep it open"
        busy={busy}
        error={error}
        onConfirm={() => void submit('cancel')}
        onClose={() => setConfirmCancelOpen(false)}
      />
    </section>
  );
}

function ActionBlock(p: {
  kind: Kind;
  title: string;
  available: boolean;
  unavailableReason: string | null;
  before: string;
  confirmLabel: string;
  destructive?: boolean;
  open: boolean;
  onToggle: () => void;
  reason: string;
  onReason: (v: string) => void;
  onBlur: () => void;
  reasonErr: string | null;
  busy: boolean;
  onSubmit: () => void;
}) {
  const id = `resolution-${p.kind}`;
  return (
    <div className="rounded-bmpl-lg border border-slate-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 font-semibold text-belize-navy">{p.title}</h3>
        {p.available && (
          <Button type="button" variant={p.open ? 'ghost' : p.destructive ? 'destructive' : 'outline'} size="sm" aria-expanded={p.open} aria-controls={`${id}-panel`} onClick={p.onToggle}>
            {p.open ? 'Close' : p.title}
          </Button>
        )}
      </div>
      {!p.available && <p className="mt-1 break-words text-[color:var(--bmpl-text-muted)]">Not available: {p.unavailableReason ?? 'the server did not allow it.'}</p>}
      {p.available && p.open && (
        <div id={`${id}-panel`} className="mt-2 space-y-2">
          <p className="break-words text-[color:var(--bmpl-text)]">{p.before}</p>
          <Field label="Reason (recorded in the audit log)" htmlFor={`${id}-reason`} error={p.reasonErr} hint={`4 to ${REASON_MAX} characters.`}>
            <Textarea id={`${id}-reason`} rows={3} value={p.reason} onChange={(e) => p.onReason(e.target.value)} onBlur={p.onBlur} disabled={p.busy} />
          </Field>
          <Button type="button" variant={p.destructive ? 'destructive' : 'primary'} disabled={p.busy} onClick={p.onSubmit}>
            {p.busy ? 'Working…' : p.confirmLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
