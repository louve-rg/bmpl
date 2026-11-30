'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { type ApiError } from '../../lib/api';
import { realEstateApi, type AgencyInviteForAgent, type AgencyMembers } from '../../lib/realestate';
import { Alert, Badge, Button, Card, Field, Input, Spinner } from '../ui';

const msg = (e: unknown, fallback: string) => (e as ApiError).message ?? fallback;

/** AGENCY MANAGER: the agents on the team, pending invitations, and inviting by public agent slug. */
export function AgencyTeam() {
  const [data, setData] = useState<AgencyMembers | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [who, setWho] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await realEstateApi.agentDashboard.agencyMembers());
    } catch (e) {
      setError(msg(e, 'Could not load your team.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function invite(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNote(null);
    const value = who.trim();
    if (!value) return;
    setBusy(true);
    try {
      const r = await realEstateApi.agentDashboard.inviteAgent({ agentSlug: value });
      setNote(r.alreadyMember ? 'That agent is already on your team.' : 'Invitation sent. The agent must accept it before they join.');
      setWho('');
      await load();
    } catch (err) {
      setError(msg(err, 'Could not send the invitation.'));
    } finally {
      setBusy(false);
    }
  }
  async function run(fn: () => Promise<unknown>, fail: string) {
    setError(null);
    setNote(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(msg(err, fail));
    }
  }

  return (
    <Card className="space-y-4 bg-white p-5 text-slate-800">
      <div>
        <h2 className="bmpl-eyebrow">Your team</h2>
        <p className="text-sm text-slate-600">
          Agents on your team show on your public agency page. A listing shows there only when it is under the agency:
          an agent joining does not move their existing listings across, so a new agency can have agents and no listings.
          An agent joins only after accepting your invitation, and can leave at any time.
        </p>
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {note && <Alert tone="success">{note}</Alert>}
      {!data && !error ? (
        <div className="flex items-center gap-2 text-sm text-slate-500">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : data ? (
        <>
          <ul className="space-y-2" data-testid="agency-members">
            {data.members.length === 0 && <li className="text-sm text-slate-600">No agents on your team yet.</li>}
            {data.members.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-bmpl-md border border-slate-200 p-3 text-sm">
                <span>
                  <Link href={`/properties/agents/${m.slug}`} className="font-medium text-belize-blue hover:underline">
                    {m.displayName}
                  </Link>
                  {!m.isActive && (
                    <span className="ml-2">
                      <Badge tone="neutral">Inactive</Badge>
                    </span>
                  )}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => run(() => realEstateApi.agentDashboard.removeAgencyMember(m.id), 'Could not remove the agent.')}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
          {data.invites.length > 0 && (
            <div>
              <h3 className="mb-2 text-sm font-semibold">Waiting for a reply</h3>
              <ul className="space-y-2" data-testid="agency-invites-sent">
                {data.invites.map((i) => (
                  <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 rounded-bmpl-md border border-slate-200 p-3 text-sm">
                    <span>{i.agent.displayName}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => run(() => realEstateApi.agentDashboard.cancelAgencyInvite(i.id), 'Could not cancel the invitation.')}
                    >
                      Cancel invitation
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <form onSubmit={invite} className="space-y-3">
            <Field
              label="Invite an agent"
              hint="Enter the agent's public page name: the last part of their /properties/agents/... address. Only approved agents can be invited."
            >
              <Input value={who} onChange={(e) => setWho(e.target.value)} placeholder="agent-slug" />
            </Field>
            <Button type="submit" size="sm" variant="outline" disabled={busy || !who.trim()}>
              {busy ? 'Sending…' : 'Send invitation'}
            </Button>
          </form>
        </>
      ) : null}
    </Card>
  );
}

/** AGENT: invitations from agencies to accept or decline. Renders nothing when there are none. */
export function AgencyInvitesForAgent({ onJoined }: { onJoined: () => void }) {
  const [items, setItems] = useState<AgencyInviteForAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await realEstateApi.agentDashboard.agencyInvites());
    } catch (e) {
      setError(msg(e, 'Could not load agency invitations.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function answer(id: string, accept: boolean) {
    setError(null);
    try {
      if (accept) await realEstateApi.agentDashboard.acceptAgencyInvite(id);
      else await realEstateApi.agentDashboard.declineAgencyInvite(id);
      await load();
      if (accept) onJoined();
    } catch (e) {
      setError(msg(e, 'Could not answer the invitation.'));
    }
  }

  if (!items?.length && !error) return null;
  return (
    <Card className="space-y-3 bg-white p-5 text-slate-800">
      <h2 className="bmpl-eyebrow">Agency invitations</h2>
      <p className="text-sm text-slate-600">
        Joining adds your current listings to the agency&apos;s public page. If you leave later they return to you alone;
        nothing is unpublished.
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      <ul className="space-y-2" data-testid="agency-invites-received">
        {items?.map((i) => (
          <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 rounded-bmpl-md border border-slate-200 p-3 text-sm">
            <span className="font-medium">{i.agency.name}</span>
            <span className="flex gap-2">
              <Button size="sm" onClick={() => answer(i.id, true)}>
                Accept
              </Button>
              <Button size="sm" variant="ghost" onClick={() => answer(i.id, false)}>
                Decline
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** AGENT who belongs to someone else's agency: which one, and a way to leave. */
export function AgencyMembership({
  agencyName,
  agencySlug,
  agentProfileId,
  onLeft,
}: {
  agencyName: string;
  agencySlug: string;
  agentProfileId: string;
  onLeft: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function leave() {
    setError(null);
    setBusy(true);
    try {
      await realEstateApi.agentDashboard.removeAgencyMember(agentProfileId);
      onLeft();
    } catch (e) {
      setError(msg(e, 'Could not leave the agency.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="space-y-3 bg-white p-5 text-slate-800">
      <h2 className="bmpl-eyebrow">Your agency</h2>
      <p className="text-sm">
        You work with{' '}
        <Link href={`/properties/agencies/${agencySlug}`} className="font-medium text-belize-blue hover:underline">
          {agencyName}
        </Link>
        . Your listings appear on its public page.
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      <Button size="sm" variant="outline" onClick={leave} disabled={busy}>
        {busy ? 'Leaving…' : 'Leave this agency'}
      </Button>
      <p className="text-xs text-slate-600">Leaving keeps your listings published; they simply stop appearing under the agency.</p>
    </Card>
  );
}
