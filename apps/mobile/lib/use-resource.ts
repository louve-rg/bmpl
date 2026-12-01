import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveView, type ResolvedView } from './resource-state';

/**
 * Load one resource through the API client and expose it in the shape the
 * shared screens need. A later `reload()` that fails keeps the previous data
 * (see resolveView); a stale response never overwrites a newer one.
 */
export function useResource<T>(fetcher: () => Promise<T>, isEmpty: (data: T) => boolean = () => false) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const next = await fetcherRef.current();
      if (mine !== seq.current) return;
      setData(next);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const resolved: ResolvedView = resolveView({ data, error, loading }, isEmpty);
  return { data, error, loading, reload, ...resolved };
}
