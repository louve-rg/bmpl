'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, Card, LoadingRow, PageHeader } from '../../../../../../components/ui';
import { api, type ApiError } from '../../../../../../lib/api';
import { adminCrumbs } from '../../../../../../lib/admin-nav';

/**
 * MDF-1843: what one terminal is holding and what has passed through it.
 * Read only — nothing here hands a parcel over, and the API sends no codes.
 */
interface Held {
  shipmentId: string;
  reference: string;
  parcel: string;
  heldSince: string;
  isTest: boolean;
}
interface Handover {
  id: string;
  reference: string;
  parcel: string;
  isTest: boolean;
  fromHolder: string | null;
  toHolder: string;
  verification: string;
  actorName: string | null;
  note: string | null;
  occurredAt: string;
}
interface History {
  items: Handover[];
  nextCursor: string | null;
}

const when = (iso: string) => new Date(iso).toLocaleString();
const words = (value: string) => value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, ' ');
const shipmentHref = (reference: string) => `/dashboard/logistics/${encodeURIComponent(reference)}`;
const linkClass = 'font-mono font-semibold text-[color:var(--bmpl-link)] hover:underline';

export default function HubCustodyPage() {
  const { id } = useParams<{ id: string }>();
  const base = `/admin/logistics/hubs/${id}/custody`;
  const [hubName, setHubName] = useState<string | null>(null);
  const [held, setHeld] = useState<{ items: Held[]; hasMore: boolean } | null>(null);
  const [history, setHistory] = useState<History | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const [now, past] = await Promise.all([
        api.get<{ items: Held[]; hasMore: boolean }>(base),
        api.get<History>(`${base}/history`),
      ]);
      setHeld(now);
      setHistory(past);
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not load custody for this terminal.');
    }
  }, [base]);

  useEffect(() => {
    void load();
    api
      .get<Array<{ id: string; code: string; name: string }>>('/admin/logistics/hubs')
      .then((hubs) => {
        const hub = hubs.find((h) => h.id === id);
        if (hub) setHubName(`${hub.code} · ${hub.name}`);
      })
      // The name is a label; the custody reads above report their own failure.
      .catch(() => {});
  }, [id, load]);

  async function older() {
    if (!history?.nextCursor) return;
    setLoadingOlder(true);
    try {
      const next = await api.get<History>(`${base}/history?cursor=${encodeURIComponent(history.nextCursor)}`);
      setHistory({ items: [...history.items, ...next.items], nextCursor: next.nextCursor });
      setErr(null);
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not load older handovers.');
    } finally {
      setLoadingOlder(false);
    }
  }

  return (
    <div>
      <PageHeader
        breadcrumbs={adminCrumbs(['Logistics', '/dashboard/logistics'], ['Terminals', '/dashboard/logistics/hubs'], 'Custody')}
        title={hubName ?? 'Terminal custody'}
        description="What this terminal is holding, and every handover recorded here. Read only."
      />

      {err && <Alert tone="warning" className="mb-4">{err}</Alert>}
      {!err && (!held || !history) && <LoadingRow />}

      {held && history && (
        <div className="space-y-4">
          <Card className="p-4">
            <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Held now</h2>
            {held.hasMore && (
              <Alert tone="warning" className="mt-2">Only the first 200 parcels are shown.</Alert>
            )}
            {held.items.length === 0 ? (
              <p className="mt-2 text-sm text-[color:var(--bmpl-text-muted)]">Nothing is being held here.</p>
            ) : (
              <ul className="mt-3 space-y-2 text-sm text-[color:var(--bmpl-text-muted)]">
                {held.items.map((p) => (
                  <li key={p.shipmentId} className="flex flex-wrap items-center gap-x-2">
                    <Link href={shipmentHref(p.reference)} className={linkClass}>{p.reference}</Link>
                    <span>{p.parcel}</span>
                    <span>since {when(p.heldSince)}</span>
                    {p.isTest && <Badge tone="neutral">Simulation</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card className="p-4">
            <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Handover history</h2>
            {history.items.length === 0 ? (
              <p className="mt-2 text-sm text-[color:var(--bmpl-text-muted)]">No handovers recorded here.</p>
            ) : (
              <ul className="mt-3 space-y-2 text-sm text-[color:var(--bmpl-text-muted)]">
                {history.items.map((h) => (
                  <li key={h.id} className="flex flex-wrap items-center gap-x-2">
                    <Link href={shipmentHref(h.reference)} className={linkClass}>{h.reference}</Link>
                    <span className="font-medium text-[color:var(--bmpl-text)]">
                      {h.fromHolder ? `${words(h.fromHolder)} → ` : ''}
                      {words(h.toHolder)}
                    </span>
                    <Badge tone={h.verification === 'VERIFIED' ? 'success' : 'warning'}>{words(h.verification)}</Badge>
                    {h.actorName && <span>{h.actorName}</span>}
                    {h.note && <span>{h.note}</span>}
                    <span>{when(h.occurredAt)}</span>
                    {h.isTest && <Badge tone="neutral">Simulation</Badge>}
                  </li>
                ))}
              </ul>
            )}
            {history.nextCursor && (
              <Button size="sm" variant="outline" className="mt-3" disabled={loadingOlder} onClick={() => void older()}>
                Load older
              </Button>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
