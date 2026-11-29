'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  DISTRICTS,
  DISTRICT_LABELS,
  EMPLOYMENT_TYPES,
  EMPLOYMENT_TYPE_LABELS,
  WORK_ARRANGEMENTS,
  WORK_ARRANGEMENT_LABELS,
  EXPERIENCE_LEVELS,
  EXPERIENCE_LEVEL_LABELS,
  EDUCATION_LEVELS,
  EDUCATION_LEVEL_LABELS,
  JOB_SORTS,
} from '@bmpl/shared';
import { Button, Input, Label, Select } from '../ui';
import type { JobCategory } from '../../lib/jobs';
import { POSTED_WITHIN_OPTIONS, jobsHref, type JobFilterValues } from '../../lib/job-search';

export type { JobFilterValues };

const SORT_LABELS: Record<(typeof JOB_SORTS)[number], string> = {
  relevance: 'Relevance',
  newest: 'Newest',
  deadline: 'Closing soon',
  salary_asc: 'Salary: low to high',
  salary_desc: 'Salary: high to low',
};

/**
 * Belize Connect search + filters. Controlled client form that pushes the
 * selected filters to the URL (guests fully supported — results are rendered by
 * the server page from the query string).
 */
export function SearchFilters({
  categories,
  initial,
}: {
  categories: JobCategory[];
  initial: JobFilterValues;
}) {
  const router = useRouter();
  const [v, setV] = useState<JobFilterValues>(initial);

  function set<K extends keyof JobFilterValues>(k: K, val: string) {
    setV((prev) => ({ ...prev, [k]: val || undefined }));
  }

  function apply(e: React.FormEvent) {
    e.preventDefault();
    router.push(jobsHref(v, 1));
  }

  function reset() {
    setV({});
    router.push('/jobs');
  }

  return (
    <form onSubmit={apply} className="bmpl-card space-y-4 p-4 sm:p-5">
      <div>
        <Label htmlFor="job-q">Search jobs</Label>
        <Input
          id="job-q"
          value={v.q ?? ''}
          onChange={(e) => set('q', e.target.value)}
          placeholder="Job title, skill or company"
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <Label htmlFor="job-category">Category</Label>
          <Select id="job-category" value={v.category ?? ''} onChange={(e) => set('category', e.target.value)}>
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.slug}>
                {c.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="job-city">City, town or village</Label>
          <Input id="job-city" value={v.city ?? ''} onChange={(e) => set('city', e.target.value)} placeholder="e.g. San Ignacio" />
        </div>
        <div>
          <Label htmlFor="job-district">District</Label>
          <Select id="job-district" value={v.district ?? ''} onChange={(e) => set('district', e.target.value)}>
            <option value="">All districts</option>
            {DISTRICTS.map((d) => (
              <option key={d} value={d}>
                {DISTRICT_LABELS[d]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="job-type">Employment type</Label>
          <Select id="job-type" value={v.employmentType ?? ''} onChange={(e) => set('employmentType', e.target.value)}>
            <option value="">Any type</option>
            {EMPLOYMENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {EMPLOYMENT_TYPE_LABELS[t]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="job-arrangement">Work arrangement</Label>
          <Select id="job-arrangement" value={v.workArrangement ?? ''} onChange={(e) => set('workArrangement', e.target.value)}>
            <option value="">Any arrangement</option>
            {WORK_ARRANGEMENTS.map((w) => (
              <option key={w} value={w}>
                {WORK_ARRANGEMENT_LABELS[w]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="job-experience">Experience level</Label>
          <Select id="job-experience" value={v.experienceLevel ?? ''} onChange={(e) => set('experienceLevel', e.target.value)}>
            <option value="">Any level</option>
            {EXPERIENCE_LEVELS.map((x) => (
              <option key={x} value={x}>
                {EXPERIENCE_LEVEL_LABELS[x]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="job-education">Education level</Label>
          <Select id="job-education" value={v.educationLevel ?? ''} onChange={(e) => set('educationLevel', e.target.value)}>
            <option value="">Any education</option>
            {EDUCATION_LEVELS.map((x) => (
              <option key={x} value={x}>
                {EDUCATION_LEVEL_LABELS[x]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="job-posted">Date posted</Label>
          <Select id="job-posted" value={v.postedWithinDays ?? ''} onChange={(e) => set('postedWithinDays', e.target.value)}>
            <option value="">Any time</option>
            {POSTED_WITHIN_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="job-salary">Min. salary ($)</Label>
          <Input
            id="job-salary"
            inputMode="decimal"
            value={v.salaryMin ?? ''}
            onChange={(e) => set('salaryMin', e.target.value)}
            placeholder="e.g. 1500"
          />
        </div>
        <div>
          <Label htmlFor="job-salary-max">Max. salary ($)</Label>
          <Input
            id="job-salary-max"
            inputMode="decimal"
            value={v.salaryMax ?? ''}
            onChange={(e) => set('salaryMax', e.target.value)}
            placeholder="e.g. 3000"
          />
          <p className="mt-1 text-xs text-slate-600">Only jobs that show a salary can match a salary filter.</p>
        </div>
        <div>
          <Label htmlFor="job-deadline">Apply by</Label>
          <Input id="job-deadline" type="date" value={v.deadlineBefore ?? ''} onChange={(e) => set('deadlineBefore', e.target.value)} />
        </div>
        <div>
          <Label htmlFor="job-sort">Sort by</Label>
          <Select id="job-sort" value={v.sort ?? ''} onChange={(e) => set('sort', e.target.value)}>
            <option value="">Relevance</option>
            {JOB_SORTS.map((s) => (
              <option key={s} value={s}>
                {SORT_LABELS[s]}
              </option>
            ))}
          </Select>
        </div>
        <label className="flex items-center gap-2 pt-6 text-sm text-slate-600">
          <input
            type="checkbox"
            checked={v.remote === 'true'}
            onChange={(e) => set('remote', e.target.checked ? 'true' : '')}
            className="h-4 w-4 rounded border-slate-300 text-belize-blue focus:ring-belize-accent"
          />
          Remote only
        </label>
        <label className="flex items-center gap-2 pt-6 text-sm text-slate-600">
          <input
            type="checkbox"
            checked={v.closingSoon === 'true'}
            onChange={(e) => set('closingSoon', e.target.checked ? 'true' : '')}
            className="h-4 w-4 rounded border-slate-300 text-belize-blue focus:ring-belize-accent"
          />
          Closing within 7 days
        </label>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button type="submit">Search jobs</Button>
        <Button type="button" variant="ghost" onClick={reset}>
          Clear filters
        </Button>
      </div>
    </form>
  );
}
