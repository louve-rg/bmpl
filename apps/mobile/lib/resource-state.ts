/**
 * Which of the four shared screens a data-backed view should show. Pure, so
 * the rule is testable without React Native.
 *
 * Stale data beats a blank screen: if a refresh fails but earlier data exists,
 * the data stays on screen and the failure is reported alongside it (`error`),
 * rather than replacing it. A lost signal must not erase what was last seen.
 */
export interface ResourceSnapshot<T> {
  data: T | null;
  error: unknown | null;
  /** True while a request is in flight (first load or a refresh). */
  loading: boolean;
}

export type ResourceView = 'loading' | 'error' | 'empty' | 'ready';

export interface ResolvedView {
  view: ResourceView;
  /** A failure to surface as a banner above still-visible data. Null when there is none, or when `view` is 'error'. */
  staleError: unknown | null;
}

export function resolveView<T>(s: ResourceSnapshot<T>, isEmpty: (data: T) => boolean): ResolvedView {
  if (s.data !== null) {
    return { view: isEmpty(s.data) ? 'empty' : 'ready', staleError: s.error };
  }
  // No data yet: a retry in flight shows the spinner again, not the old error.
  if (!s.loading && s.error !== null) return { view: 'error', staleError: null };
  return { view: 'loading', staleError: null };
}
