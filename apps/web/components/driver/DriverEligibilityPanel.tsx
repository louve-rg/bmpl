'use client';

import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { Alert, Spinner } from '../ui';
import { errMessage } from './dashboard-data';

interface ReasonDetail {
  code: string;
  message: string;
}

interface DriverEligibility {
  eligible: boolean;
  reasons: string[];
  reasonDetails: ReasonDetail[];
}

/**
 * Why THIS driver is (or isn't) being offered work, read from
 * `GET /driver/eligibility` (DRIVER-SELF-ELIGIBILITY). Replaces the old
 * client-side "you have no service areas" check that lived only on the
 * Service Areas screen and covered exactly one of the eight real reasons
 * dispatch can have nothing for a driver — role status, account state,
 * being offline, an expired licence, no service areas and no approved
 * vehicle. One component reading the server's own live computation, used
 * wherever this needs showing, so no two places can disagree about it.
 *
 * With no driver profile at all, the server names that case with a single
 * `reasons` entry and an EMPTY `reasonDetails` — display always reads from
 * `reasons`, never `reasonDetails`, so that case is never a blank panel to
 * exactly the person who most needs telling.
 *
 * `eligible` is only ever true while online, so OFFLINE always carries a
 * reason when `eligible` is false — but it is a normal, deliberate state,
 * not a problem, and is shown as a plain explanation on its own, separate
 * from any other reason that also applies and actually needs fixing.
 *
 * `refreshKey`: a caller that can change eligibility from under this panel
 * (e.g. saving service areas) bumps this to re-read `/driver/eligibility`
 * — otherwise this panel only ever fetches once, on mount, and would keep
 * showing a reason the driver just fixed on the same page until they
 * navigated away and back.
 */
export function DriverEligibilityPanel({ refreshKey }: { refreshKey?: number | string } = {}) {
  const [data, setData] = useState<DriverEligibility | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .get<DriverEligibility>('/driver/eligibility')
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e) => {
        if (!cancelled) setError(errMessage(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
        <Spinner className="h-4 w-4" /> Checking your eligibility for work…
      </div>
    );
  }
  // Best-effort: a failed read here should never block the page it sits on.
  if (error || !data) return null;

  if (data.eligible) {
    return (
      <Alert tone="success" title="You’re eligible for work">
        Dispatch can offer you deliveries right now. An empty list here just means nothing has come in yet.
      </Alert>
    );
  }

  if (data.reasonDetails.length === 0) {
    return (
      <Alert tone="info" title="Start your driver application first">
        {data.reasons[0] ?? 'Start your driver application first.'}
      </Alert>
    );
  }

  const offline = data.reasonDetails.find((r) => r.code === 'OFFLINE');
  const actionable = data.reasonDetails.filter((r) => r.code !== 'OFFLINE');

  return (
    <div className="space-y-3">
      {offline && (
        <Alert tone="info" title="You’re offline">
          {offline.message} — that’s why nothing is being offered. Go online from the dashboard when you’re ready to take deliveries.
        </Alert>
      )}
      {actionable.length > 0 && (
        <Alert tone="warning" title="Why you’re not being offered work">
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {actionable.map((r) => (
              <li key={r.code}>{r.message}</li>
            ))}
          </ul>
        </Alert>
      )}
    </div>
  );
}
