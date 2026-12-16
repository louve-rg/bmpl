import { useRef, useState } from 'react';
import { useRouter } from 'expo-router';
import { mobileApi } from './api';
import { driverApi } from './driver-api';
import { ApiError, errorMessage, isNetworkError } from './http';
import type { JobSummary } from './driver-legs';

const api = driverApi(mobileApi);

/**
 * Claiming work automatic dispatch gave up on. The server owns every rule; this only posts the
 * `claimPath` it was handed and repeats its answer. `reload` re-reads the caller's list.
 */
export function useClaimJob(reload: () => Promise<void> | void) {
  const router = useRouter();
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef(false);

  async function claim(job: JobSummary) {
    if (!job.claim || inFlight.current) return;
    inFlight.current = true;
    setClaimingId(job.id);
    setNotice(null);
    setErrors({});
    try {
      await api.claim(job.claim.claimPath);
      // Not `response.id`: the leg route answers with `legId`. `job.id` is the right id for both.
      router.push(job.kind === 'MARKETPLACE' ? `/deliveries/${job.id}` : `/jobs/${job.id}`);
    } catch (e) {
      if (isNetworkError(e)) {
        setNotice(`No answer, so we do not know whether ${job.reference} was claimed. Check Assigned before trying again.`);
        await reload();
      } else if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
        // Somebody else got there first, or the job moved on: the re-read drops the row.
        setNotice(`${job.reference}: ${errorMessage(e, 'This job is no longer available.')}`);
        await reload();
      } else {
        setErrors({ [job.id]: errorMessage(e, 'Could not claim this job.') });
      }
    } finally {
      inFlight.current = false;
      setClaimingId(null);
    }
  }

  return { claim, claimingId, errors, notice };
}
