'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { realEstateApi, type SavedPropertySearch } from '../../lib/realestate';
import { ALERT_DELIVERY_LIVE, describeSavedFilters, savedSearchHref } from '../../lib/property-search';
import type { ApiError } from '../../lib/api';
import { Alert, Button, Card, Spinner } from '../ui';

/** The customer's saved property searches: re-run (server-side), toggle alerts, delete. */
export function SavedSearches() {
  const [items, setItems] = useState<SavedPropertySearch[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    realEstateApi.savedSearches
      .list()
      .then((r) => active && setItems(r))
      .catch((e) => active && setError((e as ApiError).message ?? 'Failed to load saved searches.'));
    return () => {
      active = false;
    };
  }, []);

  async function toggle(s: SavedPropertySearch) {
    setError(null);
    try {
      const u = await realEstateApi.savedSearches.setAlerts(s.id, !s.alertsEnabled);
      setItems((cur) => cur?.map((x) => (x.id === s.id ? u : x)) ?? cur);
    } catch (e) {
      setError((e as ApiError).message ?? 'Could not change the alert.');
    }
  }
  async function remove(s: SavedPropertySearch) {
    setError(null);
    try {
      await realEstateApi.savedSearches.remove(s.id);
      setItems((cur) => cur?.filter((x) => x.id !== s.id) ?? cur);
    } catch (e) {
      setError((e as ApiError).message ?? 'Could not delete the search.');
    }
  }

  return (
    <section aria-labelledby="saved-searches-h" className="space-y-3">
      <h2 id="saved-searches-h" className="text-lg font-semibold text-[color:var(--bmpl-text)]">Saved searches</h2>
      {error && <Alert tone="error">{error}</Alert>}
      {items === null && !error ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted-strong)]"><Spinner className="h-4 w-4" /> Loading…</div>
      ) : items && items.length === 0 ? (
        <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">
          No saved searches yet. Set filters on <Link className="font-medium text-[color:var(--bmpl-link)] underline" href="/properties">Browse properties</Link> and choose “Save this search”.
        </p>
      ) : (
        <ul className="space-y-3" data-testid="saved-searches">
          {items?.map((s) => (
            <li key={s.id}>
              <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div className="min-w-0">
                  <p className="font-medium">{s.name}</p>
                  <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">{describeSavedFilters(s.filters)}</p>
                  <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{s.alertsEnabled ? (ALERT_DELIVERY_LIVE ? 'Alerts on' : 'Alerts on (delivery starting soon)') : 'Alerts off'}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Link href={savedSearchHref(s.filters)} className="inline-flex min-h-[36px] items-center rounded-lg bg-belize-blue px-3 text-sm font-semibold text-white">Run search</Link>
                  <Button size="sm" variant="outline" onClick={() => toggle(s)}>{s.alertsEnabled ? 'Turn alerts off' : 'Turn alerts on'}</Button>
                  <Button size="sm" variant="ghost" onClick={() => remove(s)}>Delete</Button>
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
