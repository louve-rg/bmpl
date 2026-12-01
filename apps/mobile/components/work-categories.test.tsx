import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const routes: Record<string, unknown> = {};
const puts: { path: string; body: unknown }[] = [];
let putError: Error | null = null;

vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: () => {} }),
  useFocusEffect: () => {},
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      const r = routes[path];
      if (r instanceof Error) throw r;
      if (r === undefined) throw new Error(`unmocked GET ${path}`);
      return r;
    },
    put: async (path: string, body: unknown) => {
      puts.push({ path, body });
      if (putError) throw putError;
      return {};
    },
  },
}));

import { ApiError } from '../lib/http';
import Screen from '../app/belize-connect/work/index';

const cats = [
  { id: 'c1', name: 'Cooking', slug: 'cooking' },
  { id: 'c2', name: 'Driving', slug: 'driving' },
  { id: 'c3', name: 'Farming', slug: 'farming' },
];
const profile = (ids: string[]) => ({ id: 'p1', workCategories: ids.map((id) => ({ jobCategory: cats.find((c) => c.id === id) })) });

beforeEach(() => {
  cleanup();
  for (const k of Object.keys(routes)) delete routes[k];
  puts.length = 0;
  putError = null;
  routes['/jobs/categories'] = cats;
});

const box = (name: string) => screen.getByLabelText(name);
const on = (name: string) => box(name).textContent?.includes('☑') ?? false;

describe('work categories screen', () => {
  it('shows what the person already chose, and says it is self-declared', async () => {
    routes['/job-seeker/profile'] = profile(['c1', 'c3']);
    render(<Screen />);
    await waitFor(() => expect(on('Cooking')).toBe(true));
    expect(on('Driving')).toBe(false);
    expect(on('Farming')).toBe(true);
    expect(screen.getByText(/BML does not check it/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/verified|qualified for|certified/i);
  });

  it('sends the COMPLETE set when one is added, never just the new id', async () => {
    routes['/job-seeker/profile'] = profile(['c1', 'c3']);
    render(<Screen />);
    await waitFor(() => box('Driving'));
    fireEvent.click(box('Driving'));
    fireEvent.click(screen.getByText('Save kinds of work'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.path).toBe('/job-seeker/profile/work-categories');
    expect([...(puts[0]!.body as { categoryIds: string[] }).categoryIds].sort()).toEqual(['c1', 'c2', 'c3']);
    await screen.findByText('Kinds of work saved.');
  });

  it('removing one sends the rest', async () => {
    routes['/job-seeker/profile'] = profile(['c1', 'c3']);
    render(<Screen />);
    await waitFor(() => box('Cooking'));
    fireEvent.click(box('Cooking'));
    fireEvent.click(screen.getByText('Save kinds of work'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ categoryIds: ['c3'] });
  });

  it('de-selecting everything and saving sends [] to clear the set', async () => {
    routes['/job-seeker/profile'] = profile(['c1']);
    render(<Screen />);
    await waitFor(() => box('Cooking'));
    fireEvent.click(box('Cooking'));
    fireEvent.click(screen.getByText('Save kinds of work'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ categoryIds: [] });
    await screen.findByText('Kinds of work cleared.');
  });

  it('with no profile, says so in words and offers no save', async () => {
    routes['/job-seeker/profile'] = null;
    render(<Screen />);
    await screen.findByText(/create your job-seeker profile first/);
    expect(screen.getByText('Create your profile')).toBeTruthy();
    expect(screen.queryByText('Save kinds of work')).toBeNull();
    expect(puts).toHaveLength(0);
  });

  it('shows the error state when loading fails', async () => {
    routes['/job-seeker/profile'] = new ApiError('network', 'offline');
    render(<Screen />);
    await waitFor(() => expect(screen.getAllByText(/connection|wrong|offline|try again/i).length).toBeGreaterThan(0));
  });

  it('shows the empty state when the taxonomy is empty', async () => {
    routes['/job-seeker/profile'] = profile([]);
    routes['/jobs/categories'] = [];
    render(<Screen />);
    await screen.findByText('No kinds of work are available yet');
  });

  it('a refused save (400) is explained and the choices stay', async () => {
    routes['/job-seeker/profile'] = profile(['c1']);
    putError = new ApiError('server', 'Unknown or hidden category id', 400);
    render(<Screen />);
    await waitFor(() => box('Cooking'));
    fireEvent.click(screen.getByText('Save kinds of work'));
    await screen.findByText(/no longer available/);
    expect(on('Cooking')).toBe(true);
  });
});
