'use client';

import { useEffect, useState } from 'react';
import { type ApiError } from '../../lib/api';
import { deadlineInfo, fmtDateTime, jobsApi, type RecentlyViewedJob } from '../../lib/jobs';
import { Alert, Badge, EmptyState, Spinner, ButtonLink } from '../ui';
import { JobCard } from './JobCard';

/**
 * The seeker's recently viewed jobs, newest first (GET /job-seeker/recently-viewed).
 * The write half is RecentlyViewedTracker on every job detail-page visit; this is the read half.
 * The API drops jobs that are no longer PUBLISHED but does NOT check the application
 * deadline, so a job past its deadline can still appear: it is badged Closed here, the
 * same way Saved jobs does it, rather than shown as if it were open.
 */
export function RecentlyViewed() {
  const [items, setItems] = useState<RecentlyViewedJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    jobsApi
      .recentlyViewed()
      .then((r) => active && setItems(r.items))
      .catch((e) => active && setError((e as ApiError).message ?? 'Failed to load recently viewed jobs.'));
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
        <p className="text-sm text-[color:var(--bmpl-text-muted)]">Jobs you&apos;ve looked at, most recent first.</p>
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
          description="Jobs you open will appear here so you can find them again."
          action={<ButtonLink href="/jobs">Browse jobs</ButtonLink>}
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((job) => (
            <div key={job.id} className="space-y-1">
              <div className="relative" data-testid="viewed-row">
                {deadlineInfo(job.applicationDeadline)?.closed && (
                  <div className="absolute left-3 top-3 z-10">
                    <Badge tone="neutral">Closed</Badge>
                  </div>
                )}
                <JobCard job={job} />
              </div>
              <p className="px-1 text-xs text-[color:var(--bmpl-text-muted)]">Viewed {fmtDateTime(job.viewedAt)}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
