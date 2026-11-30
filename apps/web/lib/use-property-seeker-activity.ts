'use client';

import { useEffect, useState } from 'react';
import { api } from './api';

/**
 * Has the signed-in user saved, recently viewed, inquired about or requested a viewing of any property? Exists only so the dashboard nav can
 * show the seeker "Real Estate" group (Saved Properties / My Inquiries / My
 * Viewings) to the people who use it. "Seeker" is not a role: everyone holds
 * CUSTOMER, so the group cannot be gated on a role without showing it to every
 * driver and vendor. Activity is what tells seekers apart (MDF-1311).
 *
 * Non-blocking by construction: the hook starts `false` and the nav renders at
 * once; the group appears when (and only if) the call resolves with at least one
 * saved id or, failing that, at least one recently viewed property (viewing is
 * activity too; the recently-viewed list lives on the Saved Properties page, so a
 * seeker who has only viewed must be able to reach it). Saving and viewing are not
 * enough on their own: viewing is a best-effort write that is allowed to fail, and the
 * list is capped, so a person who inquired but has no surviving saved or viewed row would
 * lose the only menu route back to their own inquiries and viewing requests. So the
 * submitted inquiries and viewing requests count too. Each later call is made only when
 * the earlier ones found nothing. A slow or failed call leaves the nav exactly
 * as it was.
 *
 * Sidebar and MobileNavDrawer both mount a nav at the same time, so concurrent
 * callers share one in-flight request instead of firing one each.
 */
let inflight: Promise<boolean> | null = null;

function fetchHasPropertyActivity(): Promise<boolean> {
  if (!inflight) {
    inflight = api
      .get<{ listingIds?: string[] }>('/property-seeker/saved/ids')
      .then(async (r) => {
        if (Array.isArray(r?.listingIds) && r.listingIds.length > 0) return true;
        const v = await api.get<{ items?: unknown[] }>('/property-seeker/recently-viewed');
        if (Array.isArray(v?.items) && v.items.length > 0) return true;
        // Last resort, reached only with nothing saved and nothing viewed. These are plain list calls
        // (the endpoints take no limit) and that is fine: the people who get here either have no property
        // activity at all (drivers, vendors: both lists come back empty) or inquired without a surviving
        // saved/viewed row (a handful of rows), so the API's 200-row ceiling is not a live risk here.
        // Do not "fix" these into capped calls.
        const e = await api.get<unknown[]>('/property-seeker/enquiries');
        if (Array.isArray(e) && e.length > 0) return true;
        const w = await api.get<unknown[]>('/property-seeker/viewing-requests');
        return Array.isArray(w) && w.length > 0;
      })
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
    void fetchHasPropertyActivity().then((v) => {
      if (!cancelled) setActive(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return active;
}
