'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, type ApiError } from '../../../../lib/api';
import { Button } from '../../../../components/ui';

/**
 * Approve / reject / suspend / restore a vendor, guarded server-side by
 * vendors.moderate. Drawn only for that permission — /me returns the same
 * grant rows the PermissionsGuard evaluates, so what this screen shows and
 * what the API enforces cannot disagree. On any doubt (request fails,
 * field absent) it stays hidden: fail closed.
 */
export function VendorModeration({ id, status }: { id: string; status: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [canModerate, setCanModerate] = useState(false);
  // The vendor read endpoints do not return isTest, so the current mode is
  // only known after this control has changed it (from the PATCH response).
  const [mode, setMode] = useState<boolean | null>(null);
  const [modeBusy, setModeBusy] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => setCanModerate((me.adminPermissions ?? []).includes('vendors.moderate')))
      .catch(() => setCanModerate(false));
  }, []);

  async function run(action: 'approve' | 'reject' | 'suspend' | 'restore') {
    let note = '';
    if (action === 'reject' || action === 'suspend') {
      note = window.prompt(`Reason to ${action}:`) ?? '';
      if (action === 'reject' && !note.trim()) return;
    }
    setBusy(true);
    try {
      await api.post(`/admin/vendors/${id}/${action}`, { note });
      router.refresh();
    } catch (e) {
      window.alert((e as ApiError).message ?? 'Action failed.');
    } finally {
      setBusy(false);
    }
  }

  // PATCH /admin/vendors/:id/test-mode takes { isTest, reason? } (testModeSchema).
  // The API refuses when the store already has orders on the other side of the
  // test boundary; that message is shown as-is.
  async function setTestMode(isTest: boolean) {
    setModeError(null);
    const reason = window
      .prompt(`Why is this store ${isTest ? 'entering' : 'leaving'} simulation mode? (recorded in the audit log)`)
      ?.trim();
    if (!reason || reason.length < 4) return;
    setModeBusy(true);
    try {
      const res = await api.patch<{ isTest: boolean }>(`/admin/vendors/${id}/test-mode`, { isTest, reason });
      setMode(res.isTest);
      router.refresh();
    } catch (e) {
      setModeError((e as ApiError).message ?? 'Could not change test mode.');
    } finally {
      setModeBusy(false);
    }
  }

  return (
    <>
    <div className="mt-4 flex flex-wrap gap-2">
      {canModerate && status === 'PENDING' && (
        <>
          <Button onClick={() => run('approve')} disabled={busy} variant="primary">
            Approve
          </Button>
          <Button onClick={() => run('reject')} disabled={busy} variant="destructive">
            Reject
          </Button>
        </>
      )}
      {canModerate && status === 'APPROVED' && (
        <Button onClick={() => run('suspend')} disabled={busy} variant="destructive">
          Suspend
        </Button>
      )}
      {canModerate && status === 'SUSPENDED' && (
        <Button onClick={() => run('restore')} disabled={busy} variant="primary">
          Restore
        </Button>
      )}
      {status === 'REJECTED' && (
        <p className="text-sm text-slate-500">Awaiting the vendor to revise and resubmit.</p>
      )}
    </div>
    {canModerate && (
      <div className="mt-4 rounded-bmpl-lg border border-slate-200 p-4" aria-label="Simulation mode">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Simulation mode</h2>
        <p className="mt-1 text-sm text-slate-600">
          Orders bought from a simulation store are test orders. A store that already has orders on the other side of
          the boundary cannot be switched.
        </p>
        <p className="mt-1 text-sm text-slate-600">
          {mode === null
            ? 'Current mode is not shown here — the API does not return it when reading a vendor. It appears after you change it.'
            : mode
              ? 'Current mode: simulation store.'
              : 'Current mode: real store.'}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={modeBusy} onClick={() => void setTestMode(true)}>
            {modeBusy ? 'Saving…' : 'Make simulation'}
          </Button>
          <Button size="sm" variant="outline" disabled={modeBusy} onClick={() => void setTestMode(false)}>
            {modeBusy ? 'Saving…' : 'Make real'}
          </Button>
        </div>
        {modeError && (
          <p role="alert" className="mt-2 text-sm font-medium text-red-600">
            {modeError}
          </p>
        )}
      </div>
    )}
    </>
  );
}
