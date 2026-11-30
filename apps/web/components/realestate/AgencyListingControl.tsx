'use client';

import { useState } from 'react';
import type { ApiError } from '../../lib/api';
import type { ManagedProperty } from '../../lib/realestate';
import { Alert, Button, Card } from '../ui';

/** What the agent surface needs to know about the agent's own agency. */
export interface AgentAgencyContext {
  /** The agent's own `agencyId`; null when they have not joined an agency. */
  agencyId: string | null;
  agencyName: string | null;
  assign: (listingId: string) => Promise<unknown>;
  unassign: (listingId: string) => Promise<unknown>;
}

/** 'remove' when the listing is already under the agent's agency, 'assign' otherwise, null with no agency. */
export function agencyListingAction(
  listing: Pick<ManagedProperty, 'agency'>,
  agentAgencyId: string | null | undefined,
): 'assign' | 'remove' | null {
  if (!agentAgencyId) return null;
  return listing.agency?.id === agentAgencyId ? 'remove' : 'assign';
}

/**
 * Put a listing the agent already holds under their agency, or take it back out
 * (POST / DELETE /real-estate-agent/listings/:id/agency). Joining an agency touches no listing, so this
 * is the only route for a listing held from before. Renders nothing when the agent has no agency.
 */
export function AgencyListingControl({
  listing,
  ctx,
  reload,
}: {
  listing: Pick<ManagedProperty, 'id' | 'agency'>;
  ctx: AgentAgencyContext;
  reload: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = agencyListingAction(listing, ctx.agencyId);
  if (!action) return null;
  const name = ctx.agencyName ?? 'your agency';

  async function run() {
    setBusy(true);
    setError(null);
    try {
      if (action === 'remove') await ctx.unassign(listing.id);
      else await ctx.assign(listing.id);
      await reload();
    } catch (e) {
      setError((e as ApiError).message ?? 'Could not update the agency.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-3 p-5">
      <h2 className="bmpl-eyebrow">Agency</h2>
      <p className="text-sm text-[color:var(--bmpl-text)]">
        {action === 'remove'
          ? `This listing shows under ${name}. The owner is told if you take it out.`
          : `This listing is not under ${name}. Joining an agency does not move listings you already hold. The owner is told if you add it.`}
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run()}>
        {busy ? 'Saving…' : action === 'remove' ? 'Remove from agency' : `Assign to ${name}`}
      </Button>
    </Card>
  );
}
