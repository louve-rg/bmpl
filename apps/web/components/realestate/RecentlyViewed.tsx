'use client';

import { useEffect, useState } from 'react';
import { type ApiError } from '../../lib/api';
import { fmtDateTime, realEstateApi, type RecentlyViewedProperty } from '../../lib/realestate';
import { Alert, EmptyState, Spinner, ButtonLink } from '../ui';
import { PropertyCard } from './PropertyCard';

/**
 * The seeker's recently viewed properties, newest first (GET /property-seeker/recently-viewed).
 * The write half is RecentlyViewedTracker on every detail-page visit; this is the read half.
 * The API already drops listings that are no longer live, so every card here is openable.
 */
export function RecentlyViewed() {
  const [items, setItems] = useState<RecentlyViewedProperty[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    realEstateApi.seeker
      .recentlyViewed()
      .then((r) => active && setItems(r.items))
      .catch((e) => active && setError((e as ApiError).message ?? 'Failed to load recently viewed properties.'));
    return () => {
      active = false;
    };
  }, []);

  return (
    <section aria-labelledby="recently-viewed-heading" className="space-y-4">
      <div>
        <h2 id="recently-viewed-heading" className="text-lg font-bold text-[color:var(--bmpl-text)]">
          Recently viewed
        </h2>
        <p className="text-sm text-[color:var(--bmpl-text-muted)]">Properties you have looked at, most recent first.</p>
      </div>
      {error ? (
        <Alert tone="error">{error}</Alert>
      ) : items === null ? (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="Nothing viewed yet"
          description="Properties you open will appear here so you can find them again."
          action={<ButtonLink href="/properties">Browse properties</ButtonLink>}
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((p) => (
            <div key={p.id} className="space-y-1">
              <PropertyCard property={p} />
              <p className="px-1 text-xs text-[color:var(--bmpl-text-muted)]">Viewed {fmtDateTime(p.viewedAt)}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
