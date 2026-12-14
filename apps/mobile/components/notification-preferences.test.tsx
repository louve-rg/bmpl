import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

type Call = { method: string; path: string; body?: unknown };
const calls: Call[] = [];
const routes: Record<string, unknown> = {};
const pushed: string[] = [];

async function answer(method: string, path: string, body?: unknown) {
  calls.push({ method, path, body });
  const r = routes[`${method} ${path}`];
  if (r === undefined) throw new Error(`unmocked ${method} ${path}`);
  const v = typeof r === 'function' ? await (r as () => unknown)() : r;
  if (v instanceof Error) throw v;
  return v;
}
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: string) => pushed.push(p) }),
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me: { roles: [] } }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: (p: string) => answer('GET', p),
    put: (p: string, b?: unknown) => answer('PUT', p, b),
  },
}));

import { NEVER_SUPPRESSED_CATEGORIES, NOTIFICATION_CATEGORIES, NOTIFICATION_CATEGORY_LABELS } from '@bmpl/shared';
import { ApiError } from '../lib/http';
import NotificationsScreen from '../app/notifications';
import PreferencesScreen, { ALWAYS_ON, OFF_MEANS_NONE } from '../app/notification-preferences';

const PATH = '/notifications/preferences';
const prefs = (over: Record<string, boolean> = {}) =>
  NOTIFICATION_CATEGORIES.map((category) => ({ category, inApp: over[category] ?? true, email: false, push: false }));
const toggle = (label: string) => screen.getByRole('switch', { name: label }) as HTMLInputElement;
const puts = () => calls.filter((c) => c.method === 'PUT');

beforeEach(() => {
  cleanup();
  calls.length = 0;
  pushed.length = 0;
  for (const k of Object.keys(routes)) delete routes[k];
});

describe('notification preferences', () => {
  it('shows every category the server returns, as the server has it, and says what off means', async () => {
    routes[`GET ${PATH}`] = prefs({ ORDER: false });
    render(<PreferencesScreen />);
    await screen.findByText(OFF_MEANS_NONE);
    expect(screen.getAllByRole('switch')).toHaveLength(NOTIFICATION_CATEGORIES.length);
    expect(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER).checked).toBe(false);
    expect(toggle(NOTIFICATION_CATEGORY_LABELS.JOB).checked).toBe(true);
    expect(OFF_MEANS_NONE).toContain('no notification of that kind at all');
    expect(screen.queryByText(/email|push/i)).toBeNull();
  });

  it('shows the never-suppressed categories on and locked, even if a stored row says off', async () => {
    routes[`GET ${PATH}`] = prefs(Object.fromEntries(NEVER_SUPPRESSED_CATEGORIES.map((c) => [c, false])));
    render(<PreferencesScreen />);
    await screen.findByText(OFF_MEANS_NONE);
    for (const c of NEVER_SUPPRESSED_CATEGORIES) {
      expect(toggle(NOTIFICATION_CATEGORY_LABELS[c]).checked).toBe(true);
      expect(toggle(NOTIFICATION_CATEGORY_LABELS[c]).disabled).toBe(true);
    }
    expect(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER).disabled).toBe(false);
    expect(screen.getAllByText(ALWAYS_ON)).toHaveLength(NEVER_SUPPRESSED_CATEGORIES.length);
  });

  it('saves only the in-app choice for that category, and can turn it back on', async () => {
    routes[`GET ${PATH}`] = prefs();
    routes[`PUT ${PATH}`] = prefs({ ORDER: false });
    render(<PreferencesScreen />);
    await screen.findByText(OFF_MEANS_NONE);
    fireEvent.click(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER));
    expect(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER).checked).toBe(false);
    await waitFor(() => expect(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER).disabled).toBe(false));
    fireEvent.click(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER));
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts().map((c) => c.body)).toEqual([
      { category: 'ORDER', inApp: false },
      { category: 'ORDER', inApp: true },
    ]);
  });

  it("puts the switch back and shows the server's words when a save is refused", async () => {
    routes[`GET ${PATH}`] = prefs();
    routes[`PUT ${PATH}`] = new ApiError('server', 'Too many requests. Please wait a moment and try again.', 429);
    render(<PreferencesScreen />);
    await screen.findByText(OFF_MEANS_NONE);
    fireEvent.click(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER));
    expect(await screen.findByText('Too many requests. Please wait a moment and try again.')).toBeTruthy();
    expect(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER).checked).toBe(true);
  });

  it('a slow save does not undo a second switch changed meanwhile', async () => {
    let release: (v: unknown) => void = () => {};
    const first = new Promise((r) => (release = r));
    let n = 0;
    routes[`GET ${PATH}`] = prefs();
    // The first reply predates the second change, so it still has JOB on.
    routes[`PUT ${PATH}`] = () => (++n === 1 ? first : prefs({ ORDER: false, JOB: false }));
    render(<PreferencesScreen />);
    await screen.findByText(OFF_MEANS_NONE);
    fireEvent.click(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER));
    fireEvent.click(toggle(NOTIFICATION_CATEGORY_LABELS.JOB));
    await waitFor(() => expect(puts()).toHaveLength(2));
    release(prefs({ ORDER: false }));
    await waitFor(() => expect(toggle(NOTIFICATION_CATEGORY_LABELS.ORDER).disabled).toBe(false));
    expect(toggle(NOTIFICATION_CATEGORY_LABELS.JOB).checked).toBe(false);
  });

  it('offers a retry when the preferences cannot be loaded', async () => {
    routes[`GET ${PATH}`] = new ApiError('server', 'Something went wrong.', 500);
    render(<PreferencesScreen />);
    expect(await screen.findByText('Something went wrong.')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
    routes[`GET ${PATH}`] = prefs();
    fireEvent.click(within(document.body).getByText('Try again'));
    await screen.findByText(OFF_MEANS_NONE);
  });

  it('is reached from the notifications screen', async () => {
    routes['GET /notifications?limit=20'] = { items: [], nextCursor: null, unreadCount: 0 };
    routes['GET /notifications/unread-count'] = { count: 0 };
    render(<NotificationsScreen />);
    fireEvent.click(await screen.findByText('Notification settings'));
    expect(pushed).toEqual(['/notification-preferences']);
  });
});
