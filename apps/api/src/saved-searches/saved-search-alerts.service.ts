import { Injectable, Logger } from '@nestjs/common';
import { AREA_UNITS, type AreaUnit } from '@bmpl/shared';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JobDiscoveryService, type JobSearchQuery } from '../jobs/job-discovery.service';
import { PropertyDiscoveryService, type PropertySearchQuery } from '../realestate/property-discovery.service';

/** Searches handled per tick. A backlog drains over several ticks; nothing is skipped. */
const BATCH = 200;

type Filters = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const dollars = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : Math.round(n * 100);
};
const flag = (v: unknown): boolean => v === true || v === 'true';

/** The stored filters use the public query keys; this applies the same conversions the public controllers do. */
export function jobQueryFromFilters(f: Filters): JobSearchQuery {
  const deadline = str(f.deadlineBefore);
  return {
    q: str(f.q), categorySlug: str(f.category), district: str(f.district), city: str(f.city),
    employmentType: str(f.employmentType), workArrangement: str(f.workArrangement), remote: flag(f.remote),
    salaryMin: dollars(f.salaryMin), salaryMax: dollars(f.salaryMax),
    experienceLevel: str(f.experienceLevel), educationLevel: str(f.educationLevel),
    postedWithinDays: num(f.postedWithinDays), closingSoon: flag(f.closingSoon),
    deadlineBefore: deadline && !Number.isNaN(Date.parse(deadline)) ? new Date(deadline) : undefined,
  };
}

export function propertyQueryFromFilters(f: Filters): PropertySearchQuery {
  const cur = str(f.currency);
  const amenities = str(f.amenities);
  return {
    q: str(f.q), purpose: str(f.purpose), propertyType: str(f.propertyType), district: str(f.district), locality: str(f.locality),
    priceMin: dollars(f.priceMin), priceMax: dollars(f.priceMax), bedrooms: num(f.bedrooms), bathrooms: num(f.bathrooms),
    minPropertySize: num(f.minPropertySize), minLandSize: num(f.minLandSize),
    areaUnit: (AREA_UNITS as readonly string[]).includes(str(f.areaUnit) ?? "") ? (str(f.areaUnit) as AreaUnit) : undefined, furnishing: str(f.furnishing),
    amenities: amenities ? amenities.split(',').map((a) => a.trim()).filter(Boolean) : undefined,
    availableNow: flag(f.availableNow), reference: str(f.reference), parking: num(f.parking),
    currency: cur === 'BZD' || cur === 'USD' ? cur : undefined,
  };
}

/**
 * In-app alerts for saved searches. Each tick, every alert-enabled search is re-run against
 * the PUBLIC discovery queries (so an alert can never reveal a listing the public search
 * would not) restricted to listings published after the search's `lastAlertedAt`. A match
 * creates one in-app notification for the search's OWNER only, then the cursor advances.
 * No email, no push, no new channel.
 */
@Injectable()
export class SavedSearchAlertsService {
  private readonly log = new Logger(SavedSearchAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly jobs: JobDiscoveryService,
    private readonly properties: PropertyDiscoveryService,
  ) {}

  /** Returns how many searches were examined and how many notifications were created. */
  async runOnce(now = new Date()): Promise<{ examined: number; alerted: number }> {
    const searches = await this.prisma.savedSearch.findMany({
      where: { alertsEnabled: true },
      orderBy: [{ lastAlertedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      take: BATCH,
    });
    let alerted = 0;
    for (const s of searches) {
      try {
        const since = s.lastAlertedAt ?? s.createdAt;
        const filters = (s.filters ?? {}) as Filters;
        let total = 0;
        let sample: Array<{ slug: string; title: string }> = [];
        if (s.kind === 'JOBS') {
          const r = await this.jobs.publicSearch({ ...jobQueryFromFilters(filters), publishedAfter: since, excludeUserId: s.userId, page: 1 });
          total = r.total;
          sample = r.items.slice(0, 3).map((i) => ({ slug: i.slug, title: i.title }));
        } else {
          const r = await this.properties.publicSearch({ ...propertyQueryFromFilters(filters), publishedAfter: since, excludeUserId: s.userId, page: 1 });
          total = r.total;
          sample = r.items.slice(0, 3).map((i) => ({ slug: i.slug, title: i.title }));
        }
        if (total > 0) {
          const jobs = s.kind === 'JOBS';
          await this.notifications.createInApp({
            userId: s.userId,
            type: 'SYSTEM',
            category: jobs ? 'JOB' : 'PROPERTY',
            event: jobs ? 'SAVED_SEARCH_JOB_MATCH' : 'SAVED_SEARCH_PROPERTY_MATCH',
            title: `${total} new ${jobs ? (total === 1 ? 'job' : 'jobs') : total === 1 ? 'home' : 'homes'} for "${s.name}"`,
            body: `New listings match your saved search "${s.name}": ${sample.map((x) => x.title).join(', ')}${total > sample.length ? ` and ${total - sample.length} more` : ''}.`,
            data: { savedSearchId: s.id, kind: s.kind, count: total, listings: sample },
          });
          alerted += 1;
        }
        // Advance to the instant this run started: a listing published mid-run is caught next tick.
        await this.prisma.savedSearch.update({ where: { id: s.id }, data: { lastAlertedAt: now } });
      } catch (e) {
        this.log.error(`alert for saved search ${s.id} failed: ${(e as Error).message}`);
      }
    }
    return { examined: searches.length, alerted };
  }
}
