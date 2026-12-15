import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const routes: Record<string, unknown> = {};
const calls: string[] = [];
let params: Record<string, string> = {};
const pushed: string[] = [];

vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: string) => pushed.push(p), replace: () => {} }),
  useFocusEffect: () => {},
  useLocalSearchParams: () => params,
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    // the detail screen records the visit (a silent, best-effort POST); this suite does not exercise it
    post: async () => ({}),
    get: async (path: string) => {
      calls.push(path);
      const key = Object.keys(routes).find((k) => path.startsWith(k));
      const r = key ? routes[key] : undefined;
      if (r instanceof Error) throw r;
      if (r === undefined) throw new Error(`unmocked GET ${path}`);
      return r;
    },
  },
}));

import { PropertiesScreen } from './properties-screen';
import PropertyDetailScreen from '../app/realestate/[slug]';

const loc = { visibility: 'LOCALITY_ONLY', district: 'CAYO', locality: 'San Ignacio' };
const card = (o: Record<string, unknown> = {}) => ({
  id: 'p1', title: 'River house', slug: 'river-house', reference: 'R1', purpose: 'FOR_SALE', propertyType: 'HOUSE', priceMinor: 20000000, currency: 'BZD',
  rentalPeriod: null, negotiable: false, bedrooms: 3, bathrooms: 2, propertySize: null, landSize: null, areaUnit: null, furnishing: null, status: 'PUBLISHED',
  location: loc, primaryImageUrl: null, ...o,
});
const page = (items: unknown[], total = items.length) => ({ total, page: 1, pageSize: 20, items });
const detail = (o: Record<string, unknown> = {}) => ({
  ...card(), description: 'A lovely home.', halfBathrooms: null, parkingSpaces: null, yearBuilt: null, petPolicy: null, availabilityDate: null, leaseTerm: null,
  amenities: ['Pool'], utilities: [], images: [], agent: { displayName: 'Ana Agent', slug: 'ana', phone: '6001234', email: 'ana@x.bz' }, agency: null, ...o,
});

beforeEach(() => {
  cleanup();
  for (const k of Object.keys(routes)) delete routes[k];
  calls.length = 0;
  pushed.length = 0;
  params = {};
});

describe('property list', () => {
  it('a USD listing reads US$ and a BZD listing BZ$: never converted, never mislabelled', async () => {
    routes['/properties?'] = page([card(), card({ id: 'p2', title: 'Beach lot', slug: 'beach-lot', currency: 'USD', propertyType: 'LAND' })]);
    render(<PropertiesScreen />);
    expect(await screen.findByText('BZ$200,000')).toBeTruthy();
    expect(screen.getByText('US$200,000')).toBeTruthy();
    expect(screen.getAllByText(/BZ\$/)).toHaveLength(1);
    expect(screen.getByText('2 properties found')).toBeTruthy();
  });

  it('opens the listing by its slug', async () => {
    routes['/properties?'] = page([card()]);
    render(<PropertiesScreen />);
    fireEvent.click(await screen.findByLabelText('River house'));
    expect(pushed).toEqual(['/realestate/river-house']);
  });

  it('a filter is requested from the server (the screen never filters what came back)', async () => {
    routes['/properties?'] = page([card()]);
    render(<PropertiesScreen />);
    await screen.findByText('River house');
    fireEvent.click(screen.getByLabelText('Purpose: For rent'));
    await waitFor(() => expect(calls.some((c) => c.includes('purpose=FOR_RENT'))).toBe(true));
    fireEvent.change(screen.getByLabelText('Minimum price'), { target: { value: '100000' } });
    screen.getByPlaceholderText('Min price (BZ$)');
    screen.getByPlaceholderText('Max price (BZ$)');
    fireEvent.click(await screen.findByLabelText('Currency: US$'));
    screen.getByPlaceholderText('Min price (US$)');
    await waitFor(() => expect(calls.some((c) => c.includes('priceMin=100000') && c.includes('currency=USD'))).toBe(true));
  });

  it('a malformed number is explained and never sent', async () => {
    routes['/properties?'] = page([card()]);
    render(<PropertiesScreen />);
    await screen.findByText('River house');
    const before = calls.length;
    fireEvent.change(screen.getByLabelText('Minimum bedrooms'), { target: { value: 'abc' } });
    await screen.findByText(/plain numbers/);
    expect(calls.length).toBe(before);
  });

  it('says so when nothing matches', async () => {
    routes['/properties?'] = page([]);
    render(<PropertiesScreen />);
    expect(await screen.findByText('No properties are listed right now')).toBeTruthy();
  });
});

describe('property detail', () => {
  it('shows the listing price in its own currency and the agent contact', async () => {
    params = { slug: 'beach-lot' };
    routes['/properties/beach-lot'] = detail({ currency: 'USD', title: 'Beach lot' });
    render(<PropertyDetailScreen />);
    expect(await screen.findByText('US$200,000')).toBeTruthy();
    expect(screen.queryByText(/BZ\$/)).toBeNull();
    expect(screen.getByText('Ana Agent')).toBeTruthy();
    expect(screen.getByText('Call 6001234')).toBeTruthy();
  });

  it('with no agent contact it says so, and still offers the in-app actions', async () => {
    params = { slug: 'x' };
    routes['/properties/x'] = detail({ agent: null });
    render(<PropertyDetailScreen />);
    expect(await screen.findByText('This listing shows no agent contact.')).toBeTruthy();
    expect(screen.getByText('Send an inquiry')).toBeTruthy();
    expect(screen.getByText('Request a viewing')).toBeTruthy();
  });

  it('a listing that is not open says its status', async () => {
    params = { slug: 'x' };
    routes['/properties/x'] = detail({ status: 'UNDER_OFFER' });
    render(<PropertyDetailScreen />);
    expect(await screen.findByText('Under offer')).toBeTruthy();
  });
});
