import { describe, expect, it } from 'vitest';
import { resolveView } from './resource-state';

const empty = (d: unknown[]) => d.length === 0;

describe('resolveView', () => {
  it('first load shows loading', () => {
    expect(resolveView({ data: null, error: null, loading: true }, empty)).toEqual({ view: 'loading', staleError: null });
  });

  it('a failed first load shows error', () => {
    expect(resolveView({ data: null, error: new Error('x'), loading: false }, empty).view).toBe('error');
  });

  it('retrying after a failed first load shows loading again, not the old error', () => {
    expect(resolveView({ data: null, error: new Error('x'), loading: true }, empty).view).toBe('loading');
  });

  it('data present and non-empty is ready; empty data is empty', () => {
    expect(resolveView({ data: [1], error: null, loading: false }, empty).view).toBe('ready');
    expect(resolveView({ data: [], error: null, loading: false }, empty).view).toBe('empty');
  });

  it('a failed refresh keeps the earlier data on screen and reports the failure beside it', () => {
    const err = new Error('offline');
    expect(resolveView({ data: [1], error: err, loading: false }, empty)).toEqual({ view: 'ready', staleError: err });
  });
});
