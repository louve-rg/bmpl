'use client';

import { useEffect, useState } from 'react';
import { api } from './api';

/**
 * Has the signed-in user started a passenger PROVIDER / DRIVER application profile, independent of whether
 * the role itself is approved? Both profile endpoints are open to any customer (an applicant builds the
 * profile before approval) and answer `null` for everyone who never started one, so this is a no-op for
 * them. Exists only so the nav can surface an applicant's own pending application, the same shape as
 * `useCarrierApplicationStatus` (MDF-526). Best-effort: a failed fetch leaves the nav as it was.
 */
function useHasProfile(path: string): boolean {
  const [has, setHas] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .get<unknown | null>(path)
      .then((profile) => {
        if (!cancelled) setHas(typeof profile === 'object' && profile !== null && !Array.isArray(profile));
      })
      .catch(() => {
        /* silent: a missing nav entry is a smaller problem than an error in the sidebar */
      });
    return () => {
      cancelled = true;
    };
  }, [path]);
  return has;
}

export const usePassengerProviderApplication = () => useHasProfile('/passenger/provider/profile');
export const usePassengerDriverApplication = () => useHasProfile('/passenger/driver/profile');
/** Delivery driver: GET /driver/profile is open to any customer and answers null when none was started. */
export const useDeliveryDriverApplication = () => useHasProfile('/driver/profile');
