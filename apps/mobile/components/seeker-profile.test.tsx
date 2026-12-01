import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// A tiny stateful fake of the three endpoints, so create -> read agrees across screens.
let profile: Record<string, unknown> | null = null;
const puts: { path: string; body: Record<string, unknown> }[] = [];
let putError: Error | null = null;
const focusCallbacks: (() => void)[] = [];

const cats = [{ id: 'c1', name: 'Cooking', slug: 'cooking' }];

vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: () => {} }),
  useFocusEffect: (cb: () => void) => {
    focusCallbacks.push(cb);
  },
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      if (path === '/job-seeker/profile') return profile; // empty body => null
      if (path === '/jobs/categories') return cats;
      throw new Error(`unmocked GET ${path}`);
    },
    put: async (path: string, body: Record<string, unknown>) => {
      puts.push({ path, body });
      if (putError) throw putError;
      profile = { id: 'p1', headline: null, summary: null, district: null, contactEmail: null, contactPhone: null, employmentStatus: 'OPEN_TO_WORK', workCategories: [], ...profile, ...body };
      return profile;
    },
  },
}));

import { ApiError } from '../lib/http';
import ProfileScreen from '../app/belize-connect/profile/index';
import WorkScreen from '../app/belize-connect/work/index';

const existing = (o: Record<string, unknown> = {}) => ({
  id: 'p1', preferredName: 'Ana', headline: 'Cook', summary: 'Ten years in kitchens.', district: 'BELIZE',
  contactEmail: 'ana@example.com', contactPhone: '600-0000', employmentStatus: 'OPEN_TO_WORK', workCategories: [], ...o,
});

beforeEach(() => {
  cleanup();
  profile = null;
  puts.length = 0;
  putError = null;
  focusCallbacks.length = 0;
});

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('create', () => {
  it('a name alone creates a profile, sending only the name', async () => {
    render(<ProfileScreen />);
    await screen.findByText('Create profile');
    type('Name you go by (required)', '  Ana ');
    fireEvent.click(screen.getByText('Create profile'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.path).toBe('/job-seeker/profile');
    expect(puts[0]!.body).toEqual({ preferredName: 'Ana' });
    await screen.findByText('Profile created.');
  });

  it('cannot be submitted without a name', async () => {
    render(<ProfileScreen />);
    await screen.findByText('Create profile');
    fireEvent.click(screen.getByText('Create profile'));
    await screen.findByText('Enter the name you go by to continue.');
    expect(puts).toHaveLength(0);
  });

  it('a 403 is shown as itself', async () => {
    putError = new ApiError('server', 'Your account cannot manage a job-seeker profile.', 403);
    render(<ProfileScreen />);
    await screen.findByText('Create profile');
    type('Name you go by (required)', 'Ana');
    fireEvent.click(screen.getByText('Create profile'));
    await screen.findByText('Your account cannot manage a job-seeker profile.');
  });
});

describe('edit', () => {
  it('shows the saved values and says they are self-declared', async () => {
    profile = existing();
    render(<ProfileScreen />);
    await screen.findByText('Save profile');
    expect((screen.getByLabelText('Headline') as HTMLInputElement).value).toBe('Cook');
    expect(screen.getByText(/BML does not check it/)).toBeTruthy();
  });

  it('a partial edit sends ONLY the changed field, never nulls for the rest', async () => {
    profile = existing();
    render(<ProfileScreen />);
    await screen.findByText('Save profile');
    type('Headline', 'Head cook');
    fireEvent.click(screen.getByText('Save profile'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ preferredName: 'Ana', headline: 'Head cook' });
    expect(Object.values(puts[0]!.body)).not.toContain(null);
    await screen.findByText('Profile saved.');
  });

  it('changing nothing sends just the name', async () => {
    profile = existing();
    render(<ProfileScreen />);
    await screen.findByText('Save profile');
    fireEvent.click(screen.getByText('Save profile'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ preferredName: 'Ana' });
  });

  it('an emptied field is not sent and the screen says a value cannot be removed yet', async () => {
    profile = existing();
    render(<ProfileScreen />);
    await screen.findByText('Save profile');
    type('Headline', '');
    expect(screen.getByText('A saved value can be changed but not removed yet.')).toBeTruthy();
    fireEvent.click(screen.getByText('Save profile'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ preferredName: 'Ana' });
  });

  it('a picked district is sent on its own', async () => {
    profile = existing();
    render(<ProfileScreen />);
    await screen.findByText('Save profile');
    fireEvent.click(screen.getByLabelText('Cayo'));
    fireEvent.click(screen.getByText('Save profile'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ preferredName: 'Ana', district: 'CAYO' });
  });
});

describe('states', () => {
  it('shows the error state when the profile cannot be loaded', async () => {
    const mod = await import('../lib/api');
    const orig = mod.mobileApi.get;
    (mod.mobileApi as { get: unknown }).get = async () => {
      throw new ApiError('network', 'offline');
    };
    render(<ProfileScreen />);
    await waitFor(() => expect(screen.getAllByText(/connection|wrong|offline|try again/i).length).toBeGreaterThan(0));
    (mod.mobileApi as { get: unknown }).get = orig;
  });
});

describe('the work-categories screen agrees once a profile exists', () => {
  it('leaves the dead end without a manual refresh, when the screen regains focus', async () => {
    render(<WorkScreen />);
    await screen.findByText(/create your job-seeker profile first/);
    expect(screen.queryByLabelText('Cooking')).toBeNull();

    // the person creates a profile on the other screen
    cleanup();
    render(<ProfileScreen />);
    await screen.findByText('Create profile');
    type('Name you go by (required)', 'Ana');
    fireEvent.click(screen.getByText('Create profile'));
    await screen.findByText('Profile created.');
    cleanup();

    // the work screen, kept mounted as the stack keeps it, regains focus
    focusCallbacks.length = 0;
    render(<WorkScreen />);
    await screen.findByLabelText('Cooking');
    expect(screen.queryByText(/create your job-seeker profile first/)).toBeNull();
  });

  it('a work screen already mounted refreshes itself on focus', async () => {
    render(<WorkScreen />);
    await screen.findByText(/create your job-seeker profile first/);
    profile = existing(); // created elsewhere
    await act(async () => {
      focusCallbacks.forEach((cb) => cb());
    });
    await screen.findByLabelText('Cooking');
    expect(screen.queryByText(/create your job-seeker profile first/)).toBeNull();
  });
});
