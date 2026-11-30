import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { ReviewsService } from './reviews.service';

/** Housekeeping, not urgent — sweeping hourly is plenty. */
const TICK_MS = 60 * 60 * 1000;
/**
 * A reviewer can leave a draft with uploaded photos open for a while before
 * submitting. 24h mirrors the hold sweep's own staleness window (see
 * PaymentsReconciliationScheduler) and is far longer than any real drafting
 * session — deleting a photo a reviewer is about to attach is a worse bug
 * than the leak this sweep exists to clean up.
 */
const STALE_AFTER_HOURS = 24;
const LOCK_KEY = 'bmpl:reviews:media-cleanup';
const LOCK_TTL_SECONDS = 15 * 60;

/**
 * ORPHANED-STORAGE-CLEANUP: deletes review-photo storage objects that were
 * uploaded but never attached to a review (see
 * {@link ReviewsService.sweepOrphanedMedia}). Follows the dispatch/payments
 * sweepers' shape deliberately — plain interval, Redis lock, skip rather than
 * run unguarded — so there is one scheduling pattern in this codebase.
 */
@Injectable()
export class ReviewMediaCleanupScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(ReviewMediaCleanupScheduler.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly reviews: ReviewsService,
    private readonly redis: RedisService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    let locked = false;
    try {
      const res = await this.redis.client.set(this.redis.lockKey(LOCK_KEY), '1', 'EX', LOCK_TTL_SECONDS, 'NX');
      locked = res === 'OK';
    } catch {
      return; // Redis unreachable: skip rather than sweep unguarded.
    }
    if (!locked) return;

    try {
      const result = await this.reviews.sweepOrphanedMedia(STALE_AFTER_HOURS);
      if (result.deleted.length > 0) {
        this.log.log(`deleted ${result.deleted.length} orphaned review photo(s) of ${result.examined} examined`);
      }
    } catch (e) {
      this.log.error(`review media cleanup sweep failed: ${(e as Error).message}`);
    }
  }
}
