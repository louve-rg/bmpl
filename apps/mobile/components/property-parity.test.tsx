import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Call = { method: string; path: string; body?: any };
const calls: Call[] = [];
const routes: Record<string, unknown> = {};
const pushed: any[] = [];

async function answer(method: string, path: string, body?: any) {
  calls.push({ method, path, body });
  const r = routes[`${method} ${path}`];
  if (r === undefined) throw new Error(`unmocked ${method} ${path}`);
  if (r instanceof Error) throw r;
  return r;
}
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: any) => pushed.push(p), replace: () => {} }),
  useFocusEffect: () => {},
  useLocalSearchParams: () => ({}),
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: (p: string) => answer('GET', p),
    post: (p: string, b?: any) => answer('POST', p, b),
    patch: (p: string, b?: any) => answer('PATCH', p, b),
    delete: (p: string) => answer('DELETE', p),
  },
}));

import { ApiError } from '../lib/http';
import { RecentlyViewedTracker, ReportPanel } from './property-actions';
import { SaveSearchPanel } from './save-search-panel';
import SavedSearchesScreen from '../app/property-seeker/saved-searches';
import RecentlyViewedScreen from '../app/property-seeker/recent';

const refusal = (m: string, status = 403) => new ApiError('server', m, status);
const saved = (o: Record<string, unknown> = {}) => ({ id: 's1', kind: 'PROPERTIES', name: 'Cayo rentals', filters: { purpose: 'FOR_RENT', district: 'CAYO' }, alertsEnabled: true, lastAlertedAt: null, createdAt: '2027-01-01T00:00:00Z', ...o });
const of = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

beforeEach(() => {
  cleanup();
  calls.length = 0;
  pushed.length = 0;
  for (const k of Object.keys(routes)) delete routes[k];
});

describe('save this search', () => {
  it('posts the normalised filters with the alert choice, exactly as web does', async () => {
    routes['POST /saved-searches'] = saved();
    render(<SaveSearchPanel filters={{ purpose: 'FOR_RENT', priceMax: '900', currency: 'USD' }} />);
    fireEvent.click(screen.getByText('Save this search'));
    fireEvent.change(screen.getByLabelText('Search name'), { target: { value: 'Cheap rentals' } });
    fireEvent.click(screen.getByText('Save search'));
    await screen.findByText('Search saved. Find it under Saved searches.');
    expect(of('POST', '/saved-searches')[0]!.body).toEqual({ kind: 'PROPERTIES', name: 'Cheap rentals', filters: { purpose: 'FOR_RENT', priceMax: '900', currency: 'USD' }, alertsEnabled: true });
  });
  it("shows the server's own refusal and does not claim it saved", async () => {
    routes['POST /saved-searches'] = refusal('Saved searches are available to customer accounts.');
    render(<SaveSearchPanel filters={{ district: 'CAYO' }} />);
    fireEvent.click(screen.getByText('Save this search'));
    fireEvent.click(screen.getByText('Save search'));
    expect(await screen.findByText('Saved searches are available to customer accounts.')).toBeTruthy();
    expect(screen.queryByText('Search saved. Find it under Saved searches.')).toBeNull();
  });
  it('an empty search offers nothing to save, and says what alerts really are when they are on', () => {
    const { container } = render(<SaveSearchPanel filters={{}} />);
    expect(container.textContent).toBe('');
    cleanup();
    render(<SaveSearchPanel filters={{ district: 'CAYO' }} />);
    fireEvent.click(screen.getByText('Save this search'));
    expect(screen.getByText(/No email or push is sent/)).toBeTruthy();
  });
});

describe('saved searches list', () => {
  it('runs a search with its filters, turns alerts off, deletes, and flags web-only filters', async () => {
    routes['GET /saved-searches?kind=PROPERTIES'] = [saved({ filters: { purpose: 'FOR_RENT', district: 'CAYO', locality: 'San Ignacio' } })];
    routes['PATCH /saved-searches/s1'] = saved({ alertsEnabled: false });
    routes['DELETE /saved-searches/s1'] = {};
    render(<SavedSearchesScreen />);
    await screen.findByText('Cayo rentals');
    expect(screen.getByText(/locality/)).toBeTruthy();
    fireEvent.click(screen.getByText('Run search'));
    expect(pushed).toEqual([{ pathname: '/property-seeker/search', params: { purpose: 'FOR_RENT', district: 'CAYO' } }]);
    fireEvent.click(screen.getByText('Turn alerts off'));
    await screen.findByText('Alerts off');
    expect(of('PATCH', '/saved-searches/s1')[0]!.body).toEqual({ alertsEnabled: false });
    fireEvent.click(screen.getByText('Delete'));
    await waitFor(() => expect(screen.queryByText('Cayo rentals')).toBeNull());
  });
  it('turns alerts back on with alertsEnabled true', async () => {
    routes['GET /saved-searches?kind=PROPERTIES'] = [saved({ alertsEnabled: false })];
    routes['PATCH /saved-searches/s1'] = saved({ alertsEnabled: true });
    render(<SavedSearchesScreen />);
    fireEvent.click(await screen.findByText('Turn alerts on'));
    await screen.findByText('Alerts on');
    expect(of('PATCH', '/saved-searches/s1')[0]!.body).toEqual({ alertsEnabled: true });
  });
  it("a refused change is shown in the server's words and the alert state does not flip", async () => {
    routes['GET /saved-searches?kind=PROPERTIES'] = [saved()];
    routes['PATCH /saved-searches/s1'] = refusal('Saved search not found.', 404);
    render(<SavedSearchesScreen />);
    await screen.findByText('Alerts on');
    fireEvent.click(screen.getByText('Turn alerts off'));
    expect(await screen.findByText('Saved search not found.')).toBeTruthy();
    expect(screen.getByText('Alerts on')).toBeTruthy();
  });
});

describe('report a listing', () => {
  it('sends the chosen reason; no details means no note', async () => {
    routes['POST /property-seeker/report/l1'] = {};
    render(<ReportPanel listingId="l1" />);
    fireEvent.click(screen.getByText('Report this listing'));
    fireEvent.click(screen.getByLabelText('Reason: Misleading price'));
    fireEvent.click(screen.getByText('Submit report'));
    await screen.findByText('Thanks — this report was submitted for review.');
    expect(of('POST', '/property-seeker/report/l1')[0]!.body).toEqual({ reason: 'MISLEADING_PRICE' });
  });
  it("shows the server's refusal and does not say it was submitted", async () => {
    routes['POST /property-seeker/report/l1'] = refusal('You have already reported this listing.', 409);
    render(<ReportPanel listingId="l1" />);
    fireEvent.click(screen.getByText('Report this listing'));
    fireEvent.change(screen.getByLabelText('Report details'), { target: { value: 'Looks fake' } });
    fireEvent.click(screen.getByText('Submit report'));
    expect(await screen.findByText('You have already reported this listing.')).toBeTruthy();
    expect(screen.queryByText('Thanks — this report was submitted for review.')).toBeNull();
    expect(of('POST', '/property-seeker/report/l1')[0]!.body).toEqual({ reason: 'SCAM', note: 'Looks fake' });
  });
});

describe('recently viewed', () => {
  it('records the visit when the detail page shows, and a failure is silent', async () => {
    routes['POST /property-seeker/recently-viewed/l1'] = refusal('nope', 401);
    render(<RecentlyViewedTracker listingId="l1" />);
    await waitFor(() => expect(of('POST', '/property-seeker/recently-viewed/l1')).toHaveLength(1));
  });
  it('lists what was viewed, in the price of the listing itself', async () => {
    routes['GET /property-seeker/recently-viewed'] = { items: [{ id: 'p1', slug: 'x', title: 'Beach lot', priceMinor: 20000000, currency: 'USD', purpose: 'FOR_SALE', rentalPeriod: null, location: { visibility: 'DISTRICT_ONLY', district: 'CAYO' }, bedrooms: null, bathrooms: null, propertySize: null, landSize: null, areaUnit: null, viewedAt: '2027-01-01T00:00:00Z' }] };
    render(<RecentlyViewedScreen />);
    expect(await screen.findByText('US$200,000')).toBeTruthy();
  });
});
