'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { realEstateApi } from '../../lib/realestate';
import { ALERT_DELIVERY_LIVE, describeSavedFilters, savedFilters } from '../../lib/property-search';
import type { ApiError } from '../../lib/api';
import { Alert, Button, Input } from '../ui';

/**
 * Saves the CURRENT search (the filters in the URL) for the signed-in customer, optionally
 * with new-listing alerts. Filters are stored as entered; nothing is converted. Guests are
 * sent to login and returned to this exact search.
 */
export function SaveSearchButton({ filters }: { filters: Record<string, string | undefined> }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [alerts, setAlerts] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const toSave = savedFilters(filters);
  const summary = describeSavedFilters(toSave);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await realEstateApi.savedSearches.create(name.trim() || summary.slice(0, 80), toSave, alerts);
      setDone(true);
      setOpen(false);
    } catch (err) {
      const status = (err as ApiError).status;
      if (status === 401) {
        const qs = new URLSearchParams(toSave).toString();
        router.push(`/login?next=${encodeURIComponent(qs ? `/properties?${qs}` : '/properties')}`);
        return;
      }
      setError(status === 403 ? 'Saved searches are available to customer accounts.' : (err as ApiError).message ?? 'Could not save this search.');
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]" role="status">
        Search saved. Find it under <a className="font-medium text-[color:var(--bmpl-link)] underline" href="/dashboard/properties/saved">Saved Properties</a>.
      </p>
    );
  }

  return (
    <div>
      {!open ? (
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
          Save this search
        </Button>
      ) : (
        <form onSubmit={submit} className="space-y-3 rounded-bmpl-md border border-slate-200 bg-white p-4 text-slate-800">
          <p className="text-sm">
            <span className="font-medium">Saving:</span> {summary}
          </p>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Name (optional)</span>
            <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="e.g. Cayo 3-bed under BZ$250,000" />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={alerts} onChange={(e) => setAlerts(e.target.checked)} />
            Turn on new-listing alerts
          </label>
          {!ALERT_DELIVERY_LIVE && (
            <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">Alert delivery is being switched on. Your choice is saved now and takes effect once it is.</p>
          )}
          {error && <Alert tone="error">{error}</Alert>}
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>{busy ? 'Saving…' : 'Save search'}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </form>
      )}
    </div>
  );
}
