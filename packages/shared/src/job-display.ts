/**
 * How a job's salary and location read to a person. Single-sourced so web and
 * mobile show the same job as the same offer.
 *
 * The salary rule: a HIDDEN salary (or none) is `null` - nothing is shown, never
 * "$0.00". EXACT is one figure (the minimum, else the maximum). RANGE is
 * "min - max" when both bounds exist and differ, else the single figure. The
 * period label follows the figure. Amounts are integer minor units (BZD cents)
 * rendered by `formatBZD` ("BZ$1,500"; whole amounts drop cents). The job's
 * salary currency is always BZD (validation allows only that); no conversion.
 */
import { DISTRICT_LABELS, type District } from './districts';
import { SALARY_PERIOD_LABELS, type SalaryPeriod } from './jobs';
import { formatBZD } from './money-display';

export interface JobSalaryDisplayInput {
  minMinor: number | null;
  maxMinor: number | null;
  period: SalaryPeriod | null;
  visibility: string;
}

const dollars = formatBZD;

export function formatJobSalary(salary: JobSalaryDisplayInput | null | undefined): string | null {
  if (!salary || salary.visibility === 'HIDDEN') return null;
  const period = salary.period ? ` ${SALARY_PERIOD_LABELS[salary.period]}` : '';
  const { minMinor, maxMinor } = salary;
  if (salary.visibility === 'EXACT') {
    const v = minMinor ?? maxMinor;
    if (v == null) return null;
    return `${dollars(v)}${period}`;
  }
  // RANGE
  if (minMinor != null && maxMinor != null && minMinor !== maxMinor) {
    return `${dollars(minMinor)} – ${dollars(maxMinor)}${period}`;
  }
  const v = minMinor ?? maxMinor;
  if (v == null) return null;
  return `${dollars(v)}${period}`;
}

/** "Belize City, Belize" / "Belize" / "Remote". */
export function jobLocationLabel(job: {
  city: string | null;
  district: District | null;
  workArrangement?: string | null;
}): string {
  if (job.workArrangement === 'REMOTE') return 'Remote';
  const parts = [job.city, job.district ? DISTRICT_LABELS[job.district] : null].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Belize';
}
