import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Call = { method: string; path: string; body?: any };
const calls: Call[] = [];
const routes: Record<string, unknown | (() => unknown)> = {};

async function answer(method: string, path: string, body?: any) {
  calls.push({ method, path, body });
  const r = routes[`${method} ${path}`];
  if (r === undefined) throw new Error(`unmocked ${method} ${path}`);
  const v = typeof r === 'function' ? (r as () => unknown)() : r;
  if (v instanceof Error) throw v;
  return v;
}
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: (p: string) => answer('GET', p),
    post: (p: string, b?: any) => answer('POST', p, b),
    patch: (p: string, b?: any) => answer('PATCH', p, b),
  },
}));

import { ApiError } from '../lib/http';
import { DriverAvailability } from './driver-availability';

const profile = (availability: string) => ({ id: 'p1', availability });
const patches = () => calls.filter((c) => c.method === 'PATCH');

beforeEach(() => {
  cleanup();
  calls.length = 0;
  for (const k of Object.keys(routes)) delete routes[k];
});

describe('driver availability', () => {
  it('shows the status the server holds and goes online with the same call web makes', async () => {
    routes['GET /driver/profile'] = profile('OFFLINE');
    routes['PATCH /driver/availability'] = profile('ONLINE');
    render(<DriverAvailability />);
    expect(await screen.findByText('Offline')).toBeTruthy();
    fireEvent.click(screen.getByText('Go online'));
    expect(await screen.findByText('Online')).toBeTruthy();
    expect(patches()).toEqual([{ method: 'PATCH', path: '/driver/availability', body: { availability: 'ONLINE' } }]);
    expect(screen.getByText('Go offline')).toBeTruthy();
  });
  it('goes offline from online', async () => {
    routes['GET /driver/profile'] = profile('ONLINE');
    routes['PATCH /driver/availability'] = profile('OFFLINE');
    render(<DriverAvailability />);
    fireEvent.click(await screen.findByText('Go offline'));
    expect(await screen.findByText('Offline')).toBeTruthy();
    expect(patches()[0]?.body).toEqual({ availability: 'OFFLINE' });
  });
  it("when the server refuses going online, shows its reason verbatim and the status stays offline", async () => {
    const reason = "You can't go online yet: driver's licence expired; no approved active vehicle with valid registration + insurance.";
    routes['GET /driver/profile'] = profile('OFFLINE');
    routes['PATCH /driver/availability'] = new ApiError('server', reason, 400);
    render(<DriverAvailability />);
    fireEvent.click(await screen.findByText('Go online'));
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.queryByText('Online')).toBeNull();
    expect(screen.getByText('Go online')).toBeTruthy(); // control stays, so they can try again once fixed
  });
  it('the phone does not pre-judge: a suspended or unavailable driver is still offered Go online, and the server decides', async () => {
    for (const s of ['SUSPENDED', 'UNAVAILABLE']) {
      cleanup();
      calls.length = 0;
      routes['GET /driver/profile'] = profile(s);
      render(<DriverAvailability />);
      fireEvent.click(await screen.findByText('Go online'));
      await waitFor(() => expect(patches()).toHaveLength(1));
    }
  });
  it('shows nothing for someone with no driver profile, and asks nothing of the server', async () => {
    routes['GET /driver/profile'] = null;
    render(<DriverAvailability />);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByText('Go online')).toBeNull();
    expect(screen.queryByText('Availability')).toBeNull();
    expect(patches()).toHaveLength(0);
  });
});
