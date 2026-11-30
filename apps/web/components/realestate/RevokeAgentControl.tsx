'use client';

import { useState } from 'react';
import type { ApiError } from '../../lib/api';
import type { ListingAssignment, ManagedProperty } from '../../lib/realestate';
import { Alert, Button } from '../ui';

/** The server's answer when the assignment was already ended (second click, other tab). */
export const ASSIGNMENT_ALREADY_ENDED = 'This assignment has already ended.';

/** Owner-only: a PENDING or ACCEPTED assignment can be ended by the owner (MDF-1306). */
export function canRevoke(a: Pick<ListingAssignment, 'status'>): boolean {
  return a.status === 'PENDING' || a.status === 'ACCEPTED';
}

/** What the owner is told after a successful revoke, from the counts the response carries. */
export function revokedMessage(updated: Pick<ManagedProperty, 'openViewingCount' | 'openEnquiryCount'>): string {
  const v = updated.openViewingCount;
  const e = updated.openEnquiryCount;
  if (v == null || e == null) return 'Agent removed. You now handle this listing.';
  return `Agent removed. You now handle this listing. ${v} viewing request${v === 1 ? '' : 's'} and ${e} open enquir${e === 1 ? 'y' : 'ies'} ${v + e === 1 ? 'is' : 'are'} in your inbox.`;
}

/**
 * "Remove agent" with an in-page confirmation (no window.confirm). The updated listing comes
 * back in the response and is handed to `onChanged`, so the page re-renders with no refetch.
 * The server's message is rendered verbatim; if the assignment had already ended, the listing
 * is re-read so the stale row disappears.
 */
export function RevokeAgentControl({
  assignment,
  revoke,
  reload,
  onChanged,
  onDone,
}: {
  assignment: ListingAssignment;
  revoke: (assignmentId: string, reason?: string) => Promise<ManagedProperty>;
  reload: () => Promise<void>;
  onChanged: (updated: ManagedProperty) => void;
  onDone: (message: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!canRevoke(assignment)) return null;
  const name = assignment.agent?.displayName ?? 'this agent';

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const updated = await revoke(assignment.id, reason.trim() || undefined);
      onChanged(updated);
      onDone(revokedMessage(updated));
    } catch (e) {
      const msg = (e as ApiError).message ?? 'Could not remove the agent.';
      setError(msg);
      if (msg === ASSIGNMENT_ALREADY_ENDED) await reload();
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(true)}>
        Remove agent
      </Button>
    );
  }

  return (
    <div role="group" aria-label={`Remove ${name}`} className="mt-3 w-full space-y-2 rounded-bmpl-md border border-slate-200 p-3">
      <p className="text-sm text-[color:var(--bmpl-text)]">
        Remove {name} from this listing? They lose access to the listing right away. Message threads with enquirers that they’re already in are not closed. Open viewing requests and enquiries stay on the listing and come to you.
      </p>
      <label className="block text-xs text-[color:var(--bmpl-text-muted-strong)]">
        Reason (optional)
        <textarea
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
          className="mt-1 w-full rounded-bmpl-md border border-slate-300 p-2 text-sm"
          rows={2}
        />
      </label>
      {error && <Alert tone="error">{error}</Alert>}
      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={() => void confirm()} disabled={busy}>
          {busy ? 'Removing…' : 'Remove agent'}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => { setConfirming(false); setError(null); }} disabled={busy}>
          Keep agent
        </Button>
      </div>
    </div>
  );
}
