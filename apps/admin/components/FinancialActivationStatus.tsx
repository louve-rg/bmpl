'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api, type ApiError } from '../lib/api';
import { loadErrorMessage } from '../lib/load-error';
import { Alert, Badge, Button, Card, Field, Input } from './ui';

interface FinancialActivationState {
  realMoneyEnabled: boolean;
  envKeyEnabled: boolean;
  effective: boolean;
  reason: string | null;
  updatedById: string | null;
  updatedAt: string | null;
  refusals24h: number;
  lastRefusalAt: string | null;
}

/**
 * WS2-WALLET-ACTIVATION: the only screen that lets an administrator SEE
 * whether real-money wallet movement is possible. Kevin's gate
 * (`FinancialActivationService`) is already live wherever it's deployed to
 * -- a backend endpoint with no frontend is not a delivered feature (owner
 * directive), and without this card the owner has no way to confirm real
 * money is held back short of reading the database directly.
 *
 * `effective` is the only value that would let real money move -- it is
 * `realMoneyEnabled && envKeyEnabled`, so BOTH keys are shown on their own,
 * not just the combined result, per Kevin's contract: an administrator
 * needs to see WHICH key is holding the gate shut, not just that it is.
 *
 * There is deliberately no "turn on" control anywhere in this file. The
 * real endpoint's own schema rejects `enabled: true` with a 400 -- a button
 * this screen could draw that the API would always refuse is worse than no
 * button, so none exists to disable, grey out, or explain.
 *
 * The NORMAL state is realMoneyEnabled=false (nothing in the current
 * backend can ever set it true) -- so the badge, not an empty panel, has to
 * carry the whole "this is working as intended" message. Framed as "Real
 * money is OFF" with the proof underneath, never as a bare green dot.
 *
 * refusals24h/lastRefusalAt link to the audit log, but NOT pre-filtered to
 * the refusal action -- `GET /admin/audit` only ever took `targetUserId`,
 * `page` and `pageSize` (checked directly in apps/api/src/admin/
 * admin.controller.ts and admin.service.ts's `listAudit`, no `action`
 * parameter exists at either layer). A link that looked filtered but
 * silently returned everything would be worse than an honest plain one --
 * same reasoning as the missing "turn on" button above.
 */
export function FinancialActivationStatus() {
  const [state, setState] = useState<FinancialActivationState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // Same fail-closed permission pattern WalletOperations.tsx already uses
  // for wallet.lock -- reaching this card only needs wallet.read, which
  // this whole page already requires, so the control is the one thing
  // gated further, and gated the same way: /me's own grant rows, hidden on
  // any doubt rather than shown-then-refused.
  const [canDisable, setCanDisable] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(() => {
    return api
      .get<FinancialActivationState>('/admin/wallet/financial-activation')
      .then(setState)
      .catch((e) => setLoadErr(loadErrorMessage(e, 'the financial activation state')))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => setCanDisable((me.adminPermissions ?? []).includes('wallet.lock')))
      .catch(() => setCanDisable(false));
  }, []);

  async function disable() {
    if (reason.trim().length < 3) return;
    setBusy(true);
    setActionErr(null);
    setNote(null);
    try {
      const next = await api.put<FinancialActivationState>('/admin/wallet/financial-activation', {
        enabled: false,
        reason: reason.trim(),
      });
      setState(next);
      setReason('');
      setNote('Real-money activation is off.');
    } catch (e) {
      const ex = e as ApiError;
      setActionErr(ex.errors?.[0]?.message ?? ex.message ?? 'Could not turn off real-money activation.');
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <Card className="mb-6 p-4">
        <p className="text-sm text-[color:var(--bmpl-text-muted)]">Loading real-money activation state…</p>
      </Card>
    );
  }

  if (loadErr || !state) {
    return (
      <Card className="mb-6 p-4">
        <h3 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Real-money activation</h3>
        <Alert tone="warning" className="mt-2">{loadErr ?? 'Could not load the financial activation state.'}</Alert>
      </Card>
    );
  }

  return (
    <Card className="mb-6 p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Real-money activation</h3>
        <Badge tone={state.effective ? 'error' : 'success'}>{state.effective ? 'REAL MONEY: ON' : 'REAL MONEY: OFF'}</Badge>
      </div>
      <p className="mt-1 text-sm text-[color:var(--bmpl-text-muted)]">
        {state.effective
          ? 'Both keys agree to allow real-money movement. This is the dangerous state.'
          : 'Real-money movement is blocked at the ledger choke point. Every non-simulation posting is refused here, not left to chance.'}
      </p>

      <dl className="mt-3 grid gap-3 sm:grid-cols-2">
        <div className="rounded-bmpl-md border border-slate-200 p-3">
          <dt className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Database flag (realMoneyEnabled)</dt>
          <dd className="mt-1"><Badge tone={state.realMoneyEnabled ? 'warning' : 'neutral'}>{state.realMoneyEnabled ? 'ON' : 'off'}</Badge></dd>
        </div>
        <div className="rounded-bmpl-md border border-slate-200 p-3">
          <dt className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Environment flag (envKeyEnabled)</dt>
          <dd className="mt-1"><Badge tone={state.envKeyEnabled ? 'warning' : 'neutral'}>{state.envKeyEnabled ? 'ON' : 'off'}</Badge></dd>
        </div>
      </dl>

      <dl className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Refused postings (24h)</dt>
          <dd className="mt-0.5 text-sm text-[color:var(--bmpl-text)]">
            {state.refusals24h}{' '}
            <Link href="/dashboard/audit" className="text-xs font-semibold text-belize-blue hover:underline">
              View in Audit Log →
            </Link>
          </dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Last refusal</dt>
          <dd className="mt-0.5 text-sm text-[color:var(--bmpl-text)]">{state.lastRefusalAt ? new Date(state.lastRefusalAt).toLocaleString() : 'None recorded'}</dd>
        </div>
      </dl>

      {state.updatedAt && (
        <p className="mt-3 text-xs text-[color:var(--bmpl-text-muted-strong)]">
          Last changed {new Date(state.updatedAt).toLocaleString()}
          {state.updatedById && (
            <>
              {' by '}
              <Link href={`/dashboard/users/${state.updatedById}`} className="font-semibold text-belize-blue hover:underline">
                this user
              </Link>
            </>
          )}
          {state.reason && <> — &ldquo;{state.reason}&rdquo;</>}
        </p>
      )}

      {note && <Alert tone="success" className="mt-3">{note}</Alert>}
      {actionErr && <Alert tone="warning" className="mt-3">{actionErr}</Alert>}

      {/* No "turn on" control exists here, ever -- see this file's own header comment. */}
      {state.realMoneyEnabled && canDisable && (
        <div className="mt-4 space-y-3 border-t border-slate-100 pt-3">
          <Field label="Reason (recorded in the audit log)" htmlFor="fa-reason">
            <Input
              id="fa-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why real-money activation is being turned off"
            />
          </Field>
          <Button onClick={disable} disabled={reason.trim().length < 3 || busy} variant="destructive" className="min-h-[44px]">
            {busy ? 'Turning off…' : 'Confirm: turn off real-money activation'}
          </Button>
        </div>
      )}
    </Card>
  );
}
