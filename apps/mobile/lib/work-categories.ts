/**
 * "Kinds of work I'm willing to do" for the job seeker. Self-declared: it records
 * what the person says they will do; BML checks nothing and nothing here may
 * read as verification, qualification, certification or licensing.
 *
 * The API replaces the WHOLE set on every save (PUT /job-seeker/profile/work-categories),
 * so a save always sends the complete chosen set, never a delta; `[]` clears it.
 * The taxonomy is GET /jobs/categories; the saved selection is on GET /job-seeker/profile.
 */
import type { ApiClient } from './http';
import type { JobCategory } from './jobs';

export interface WorkCategoriesState {
  /** False when the person has no job-seeker profile yet (the API returns an empty body). */
  hasProfile: boolean;
  categories: JobCategory[];
  /** Category ids the API says the person has selected. */
  selectedIds: string[];
}

interface ProfileWithCategories {
  workCategories?: { jobCategory: JobCategory }[];
}

export const SELF_DECLARED_NOTE =
  'The kinds of work you say you are willing to do. This is your own statement: BML does not check it, and it is not a qualification, licence or certificate.';

export const NO_PROFILE_NOTE =
  'You need to complete your job-seeker profile first. That is currently done on the BML web app; once it exists you can choose your kinds of work here.';

export function workCategoriesApi(api: Pick<ApiClient, 'get' | 'put'>) {
  return {
    load: async (): Promise<WorkCategoriesState> => {
      const [profile, categories] = await Promise.all([
        api.get<ProfileWithCategories | null>('/job-seeker/profile'),
        api.get<JobCategory[]>('/jobs/categories'),
      ]);
      return {
        hasProfile: profile != null,
        categories,
        selectedIds: (profile?.workCategories ?? []).map((w) => w.jobCategory.id),
      };
    },
    /** Replace the whole set with exactly these ids. */
    save: (categoryIds: string[]) => api.put<unknown>('/job-seeker/profile/work-categories', { categoryIds }),
  };
}

/** Add or remove one id, keeping every other choice. */
export const toggleId = (ids: string[], id: string): string[] => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);

export const MAX_WORK_CATEGORIES = 30;
