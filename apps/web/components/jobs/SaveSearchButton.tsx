'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { jobsApi } from '../../lib/jobs';
import { describeSavedFilters, type JobFilterValues } from '../../lib/job-search';
import type { ApiError } from '../../lib/api';
import { Alert, Button, Input } from '../ui';

/**
 * Saves the CURRENT search (the filters in the URL) for the signed-in job seeker,
 * optionally with new-job alerts. Filters are stored as entered; nothing is
 * computed or converted. Guests are sent to login and returned to this exact search.
 */
export function SaveSearchButton({
  filters,
  categories = [],
}: {
  filters: JobFilterValues;
  categories?: { slug: string; name: string }[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [alerts, setAlerts] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const summary = describeSavedFilters(filters, categories);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await jobsApi.savedSearches.create(name.trim() || summary.slice(0, 80), filters, alerts);
      setDone(true);
      setOpen(false);
    } catch (err) {
      const status = (err as ApiError).status;
      if (status === 401) {
        const qs = new URLSearchParams(filters as Record<string, string>).toString();
        router.push(`/login?next=${encodeURIComponent(qs ? `/jobs?${qs}` : '/jobs')}`);
        return;
      }
      setError(status === 403 ? 'Saved searches are available to job seeker accounts.' : (err as ApiError).message ?? 'Could not save this search.');
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]" role="status">
        Search saved. Find it under <a className="font-medium text-[color:var(--bmpl-link)] underline" href="/dashboard/jobs/saved">Saved Jobs</a>.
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
            <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="e.g. Remote hospitality jobs in Cayo" />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={alerts} onChange={(e) => setAlerts(e.target.checked)} />
            Notify me when a new matching job is published
          </label>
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
