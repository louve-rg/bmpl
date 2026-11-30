'use client';

import { useEffect, useState } from 'react';
import { api } from './api';

/**
 * Has the signed-in user saved any property? Exists only so the dashboard nav can
 * show the seeker "Real Estate" group (Saved Properties / My Inquiries / My
 * Viewings) to the people who use it. "Seeker" is not a role: everyone holds
 * CUSTOMER, so the group cannot be gated on a role without showing it to every
 * driver and vendor. Activity is what tells seekers apart (MDF-1311).
 *
 * Non-blocking by construction: the hook starts `false` and the nav renders at
 * once; the group appears when (and only if) the call resolves with at least one
 * saved id. A slow or failed call leaves the nav exactly as it was.
 *
 * Sidebar and MobileNavDrawer both mount a nav at the same time, so concurrent
 * callers share one in-flight request instead of firing one each.
 */
let inflight: Promise<boolean> | null = null;

function fetchHasSavedProperties(): Promise<boolean> {
  if (!inflight) {
    inflight = api
      .get<{ listingIds?: string[] }>('/property-seeker/saved/ids')
      .then((r) => Array.isArray(r?.listingIds) && r.listingIds.length > 0)
      .catch(() => false)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

export function usePropertySeekerActivity(): boolean {
  const [active, setActive] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void fetchHasSavedProperties().then((v) => {
      if (!cancelled) setActive(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return active;
}
