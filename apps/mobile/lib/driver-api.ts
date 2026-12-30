import type { ApiClient } from './http';
import type { JobSummary, JobView, LegAction, LegJob } from './driver-legs';
import type { DeliveryJob } from './marketplace-delivery';

/** The slice of GET /driver/profile (null when the person has no driver profile) and PATCH /driver/availability that the phone reads. */
export interface DriverProfileView {
  availability: string;
}

/** GET /driver/eligibility. `reasonDetails` is EMPTY when the person has no driver profile; `reasons` still has the sentence. */
export interface DriverEligibilityView {
  eligible: boolean;
  reasons: string[];
  reasonDetails: Array<{ code: string; message: string }>;
}

/** Thin typed wrappers over the existing driver routes. No new endpoints. */
export function driverApi(api: Pick<ApiClient, 'get' | 'post' | 'patch'>) {
  return {
    profile: () => api.get<DriverProfileView | null>('/driver/profile'),
    eligibility: () => api.get<DriverEligibilityView>('/driver/eligibility'),
    setAvailability: (availability: 'ONLINE' | 'OFFLINE') => api.patch<DriverProfileView>('/driver/availability', { availability }),
    list: (view: JobView) => api.get<JobSummary[]>(`/driver/jobs?scope=${view}`),
    claimable: () => api.get<JobSummary[]>('/driver/jobs/claimable'),
    /** `claimPath` comes from the server, which already chose the delivery or the leg route. */
    claim: (claimPath: string) => api.post<unknown>(claimPath),
    delivery: (id: string) => api.get<DeliveryJob>(`/driver/jobs/${id}`),
    acceptDelivery: (id: string) => api.post<unknown>(`/driver/jobs/${id}/accept`, {}),
    declineDelivery: (id: string, reason: string) => api.post<unknown>(`/driver/jobs/${id}/decline`, { reason }),
    advanceDelivery: (id: string, path: 'confirm-pickup' | 'in-transit' | 'arriving', pin?: string) =>
      api.post<unknown>(`/driver/jobs/${id}/${path}`, pin === undefined ? undefined : { pin }),
    completeDelivery: (id: string, body: { pin: string; recipientName: string; notes?: string; podPhotoKeys?: string[] }) =>
      api.post<unknown>(`/driver/jobs/${id}/confirm-delivery`, body),
    reportDeliveryProblem: (id: string, reason: string) => api.post<unknown>(`/driver/jobs/${id}/report-exception`, { reason }),
    leg: (id: string) => api.get<LegJob>(`/driver/shipping-jobs/${id}`),
    ownCode: (id: string) =>
      api.get<{ kind: string; code: string | null; attempts: number }>(`/driver/shipping-jobs/${id}/code`),
    act: (id: string, action: LegAction['path'], body: Record<string, string | string[]> = {}) =>
      api.post<unknown>(`/driver/shipping-jobs/${id}/${action}`, body),
    decline: (id: string, reason: string) =>
      api.post<unknown>(`/driver/shipping-jobs/${id}/decline`, { reason }),
    reportIssue: (id: string, reason: string) =>
      api.post<unknown>(`/driver/shipping-jobs/${id}/report-issue`, { reason }),
  };
}
