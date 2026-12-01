/**
 * The job seeker's own profile: create and edit the basics. Everything is what
 * the person says about themselves; BML checks none of it.
 *
 * API facts this file encodes (PUT /job-seeker/profile, one upsert):
 *  - only `preferredName` is required; every other field is optional;
 *  - an OMITTED field is kept as it was, so a partial send is safe and we send
 *    only what changed;
 *  - the API cannot CLEAR an optional field (null is treated as "no change"), so
 *    a cleared field is never sent and the UI says a value cannot be removed yet.
 * GET /job-seeker/profile returns the profile, or an empty body (null) when none exists.
 */
import { SEEKER_EMPLOYMENT_STATUSES, type District, type SeekerEmploymentStatus } from '@bmpl/shared';
import type { ApiClient } from './http';

export interface SeekerProfile {
  id: string;
  preferredName: string;
  headline: string | null;
  summary: string | null;
  district: District | null;
  contactEmail: string | null;
  contactPhone: string | null;
  employmentStatus: SeekerEmploymentStatus;
}

export const EMPLOYMENT_STATUS_LABELS: Record<SeekerEmploymentStatus, string> = {
  OPEN_TO_WORK: 'Open to work',
  EMPLOYED: 'Employed',
  UNEMPLOYED: 'Unemployed',
  STUDENT: 'Student',
  NOT_LOOKING: 'Not actively looking',
};
export const EMPLOYMENT_STATUS_CHOICES = SEEKER_EMPLOYMENT_STATUSES;

export const SELF_DECLARED_PROFILE_NOTE = 'This is what you say about yourself. BML does not check it.';
export const CANNOT_REMOVE_NOTE = 'A saved value can be changed but not removed yet.';

/** What the form holds: text as typed, choices as picked (null = none picked). */
export interface ProfileForm {
  preferredName: string;
  headline: string;
  summary: string;
  contactEmail: string;
  contactPhone: string;
  district: District | null;
  employmentStatus: SeekerEmploymentStatus | null;
}

export type TextField = 'headline' | 'summary' | 'contactEmail' | 'contactPhone';

export type ProfileUpdate = { preferredName: string } & Partial<
  Pick<SeekerProfile, TextField | 'district' | 'employmentStatus'>
>;

export function formFrom(p: SeekerProfile | null): ProfileForm {
  return {
    preferredName: p?.preferredName ?? '',
    headline: p?.headline ?? '',
    summary: p?.summary ?? '',
    contactEmail: p?.contactEmail ?? '',
    contactPhone: p?.contactPhone ?? '',
    district: p?.district ?? null,
    employmentStatus: p?.employmentStatus ?? null,
  };
}

const TEXT_FIELDS: readonly TextField[] = ['headline', 'summary', 'contactEmail', 'contactPhone'];

/**
 * The body to send: the required name, plus ONLY the fields that were given a new,
 * non-empty value. Untouched fields are omitted (never sent as null), and an emptied
 * field is omitted too because the API cannot clear it.
 */
export function profileUpdate(original: SeekerProfile | null, form: ProfileForm): ProfileUpdate {
  const out: ProfileUpdate = { preferredName: form.preferredName.trim() };
  for (const k of TEXT_FIELDS) {
    const v = form[k].trim();
    if (v && v !== (original?.[k] ?? '')) out[k] = v;
  }
  if (form.district && form.district !== original?.district) out.district = form.district;
  if (form.employmentStatus && form.employmentStatus !== original?.employmentStatus) out.employmentStatus = form.employmentStatus;
  return out;
}

/** Text fields the person emptied although a value is saved: these cannot be removed. */
export function unremovableFields(original: SeekerProfile | null, form: ProfileForm): TextField[] {
  return TEXT_FIELDS.filter((k) => !form[k].trim() && Boolean(original?.[k]));
}

export const canSaveProfile = (form: ProfileForm): boolean => form.preferredName.trim().length > 0;

export function seekerProfileApi(api: Pick<ApiClient, 'get' | 'put'>) {
  return {
    /** `profile` is null when the person has none (the API answers with an empty body). */
    load: async (): Promise<{ profile: SeekerProfile | null }> => ({
      profile: (await api.get<SeekerProfile | null>('/job-seeker/profile')) ?? null,
    }),
    save: (body: ProfileUpdate) => api.put<SeekerProfile>('/job-seeker/profile', body),
  };
}
