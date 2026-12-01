import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Call = { method: string; path: string; body?: any };
const calls: Call[] = [];
const routes: Record<string, unknown> = {};
let params: Record<string, string> = {};
const pushed: string[] = [];

async function answer(method: string, path: string, body?: any) {
  calls.push({ method, path, body });
  const key = `${method} ${path}`;
  const r = routes[key];
  if (r === undefined) throw new Error(`unmocked ${key}`);
  const v = typeof r === 'function' ? (r as () => unknown)() : r;
  if (v instanceof Error) throw v;
  return v;
}
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: string) => pushed.push(p), replace: () => {} }),
  useFocusEffect: () => {},
  useLocalSearchParams: () => params,
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: (p: string) => answer('GET', p),
    post: (p: string, b?: any) => answer('POST', p, b),
    delete: (p: string) => answer('DELETE', p),
  },
}));

import { ApiError } from '../lib/http';
import { EnquiryPanel, SaveToggle, ViewingPanel } from './property-actions';
import EnquiryDetailScreen from '../app/property-seeker/enquiries/[id]';
import EnquiriesScreen from '../app/property-seeker/enquiries/index';
import ViewingDetailScreen from '../app/property-seeker/viewings/[id]';
import ViewingsScreen from '../app/property-seeker/viewings/index';
import SavedScreen from '../app/property-seeker/saved';

const refusal = (m: string) => new ApiError('server', m, 400);
const enquiry = (o: Record<string, unknown> = {}) => ({
  id: 'e1', listingId: 'l1', listing: { title: 'River house', slug: 'river-house', reference: 'R1', status: 'PUBLISHED' }, type: 'PRICE', status: 'OPEN',
  createdAt: '2027-01-02T00:00:00Z', respondedAt: null, message: 'Is the price negotiable?', preferredContact: null, contactPhone: null, closedAt: null, ...o,
});
const viewing = (o: Record<string, unknown> = {}) => ({
  id: 'v1', listingId: 'l1', listing: { title: 'River house', slug: 'river-house', reference: 'R1' }, status: 'REQUESTED', requestedDate: '2027-02-01T00:00:00Z',
  requestedTime: '10:00', confirmedDate: null, confirmedTime: null, createdAt: '2027-01-02T00:00:00Z', message: null, timezone: null, alternateDate: null,
  alternateTime: null, cancellationReason: null, timeline: [], ...o,
});
const thread = (messages: unknown[], canSend = true) => ({ id: 'c1', subject: 'River house', status: 'OPEN', canSend, messages });
const msg = (id: string, body: string, isMine: boolean, senderName = 'Ana Agent') => ({ id, body, deleted: false, senderName, isMine, createdAt: '2027-01-03T10:00:00Z' });

beforeEach(() => {
  cleanup();
  calls.length = 0;
  pushed.length = 0;
  params = {};
  for (const k of Object.keys(routes)) delete routes[k];
});
const posts = (path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);

describe('send an enquiry', () => {
  it('posts the body and goes to the enquiry, where the replies will be', async () => {
    routes['POST /property-seeker/enquiries'] = { id: 'e9' };
    render(<EnquiryPanel listingId="l1" />);
    fireEvent.change(screen.getByLabelText('Inquiry message'), { target: { value: 'Is it available?' } });
    fireEvent.click(screen.getByText('Send inquiry'));
    await waitFor(() => expect(pushed).toEqual(['/property-seeker/enquiries/e9']));
    expect(posts('/property-seeker/enquiries')[0]!.body).toEqual({ listingId: 'l1', type: 'GENERAL', message: 'Is it available?' });
  });

  it("an enquiry on the person's OWN listing shows the server's own refusal, and goes nowhere", async () => {
    routes['POST /property-seeker/enquiries'] = refusal('You cannot inquire about your own listing.');
    render(<EnquiryPanel listingId="l1" />);
    fireEvent.change(screen.getByLabelText('Inquiry message'), { target: { value: 'Hello there' } });
    fireEvent.click(screen.getByText('Send inquiry'));
    expect(await screen.findByText('You cannot inquire about your own listing.')).toBeTruthy();
    expect(pushed).toEqual([]);
  });

  it('a message that is too short is not sent', async () => {
    render(<EnquiryPanel listingId="l1" />);
    fireEvent.change(screen.getByLabelText('Inquiry message'), { target: { value: 'a' } });
    fireEvent.click(screen.getByText('Send inquiry'));
    await screen.findByText('Please write a short message.');
    expect(calls).toHaveLength(0);
  });
});

describe('request a viewing', () => {
  it('posts the chosen date and goes to the viewing', async () => {
    routes['POST /property-seeker/viewing-requests'] = { id: 'v9' };
    render(<ViewingPanel listingId="l1" />);
    fireEvent.change(screen.getByLabelText('Preferred date'), { target: { value: '2027-02-01' } });
    fireEvent.click(screen.getByText('Request viewing'));
    await waitFor(() => expect(pushed).toEqual(['/property-seeker/viewings/v9']));
    expect(posts('/property-seeker/viewing-requests')[0]!.body).toEqual({ listingId: 'l1', requestedDate: '2027-02-01' });
  });

  it("a viewing of the person's own listing shows the server's own refusal", async () => {
    routes['POST /property-seeker/viewing-requests'] = refusal('You cannot request a viewing of your own listing.');
    render(<ViewingPanel listingId="l1" />);
    fireEvent.change(screen.getByLabelText('Preferred date'), { target: { value: '2027-02-01' } });
    fireEvent.click(screen.getByText('Request viewing'));
    expect(await screen.findByText('You cannot request a viewing of your own listing.')).toBeTruthy();
  });

  it('no date is not sent', async () => {
    render(<ViewingPanel listingId="l1" />);
    fireEvent.click(screen.getByText('Request viewing'));
    await screen.findByText('Choose a preferred date.');
    expect(calls).toHaveLength(0);
  });
});

describe('save', () => {
  it('shows the saved state from the server and unsaves; a refusal rolls back in the server words', async () => {
    routes['GET /property-seeker/saved/ids'] = { listingIds: ['l1'] };
    routes['DELETE /property-seeker/saved/l1'] = refusal('Listing not found.');
    render(<SaveToggle listingId="l1" />);
    fireEvent.click(await screen.findByText('Saved — tap to remove'));
    expect(await screen.findByText('Listing not found.')).toBeTruthy();
    expect(screen.getByText('Saved — tap to remove')).toBeTruthy(); // rolled back
  });

  it('saves an unsaved property', async () => {
    routes['GET /property-seeker/saved/ids'] = { listingIds: [] };
    routes['POST /property-seeker/saved/l1'] = {};
    render(<SaveToggle listingId="l1" />);
    fireEvent.click(await screen.findByText('Save this property'));
    await screen.findByText('Saved — tap to remove');
    expect(posts('/property-seeker/saved/l1')).toHaveLength(1);
  });
});

describe('see the answers', () => {
  it("the lister's reply is shown in the enquiry's conversation, and the person can answer", async () => {
    params = { id: 'e1' };
    routes['GET /property-seeker/enquiries/e1'] = enquiry();
    routes['POST /property-seeker/enquiries/e1/conversation'] = { id: 'c1' };
    routes['GET /conversations/c1'] = thread([msg('m1', 'Is the price negotiable?', true, 'Me'), msg('m2', 'Yes, make us an offer.', false)]);
    routes['POST /conversations/c1/messages'] = thread([msg('m1', 'Is the price negotiable?', true, 'Me'), msg('m2', 'Yes, make us an offer.', false), msg('m3', 'Thanks, will do', true, 'Me')]);
    render(<EnquiryDetailScreen />);
    fireEvent.click(await screen.findByText('Open conversation'));
    expect(await screen.findByText('Yes, make us an offer.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Reply'), { target: { value: 'Thanks, will do' } });
    fireEvent.click(screen.getByText('Send reply'));
    expect(await screen.findByText('Thanks, will do')).toBeTruthy();
    expect(posts('/conversations/c1/messages')[0]!.body).toEqual({ body: 'Thanks, will do' });
  });

  it('a closed conversation says so instead of offering a reply box', async () => {
    params = { id: 'e1' };
    routes['GET /property-seeker/enquiries/e1'] = enquiry();
    routes['POST /property-seeker/enquiries/e1/conversation'] = { id: 'c1' };
    routes['GET /conversations/c1'] = thread([msg('m2', 'Closed now.', false)], false);
    render(<EnquiryDetailScreen />);
    fireEvent.click(await screen.findByText('Open conversation'));
    await screen.findByText('This conversation is closed to new messages.');
    expect(screen.queryByLabelText('Reply')).toBeNull();
  });

  it('lists my enquiries and my viewings with their status, and saved properties', async () => {
    routes['GET /property-seeker/enquiries'] = [enquiry({ status: 'RESPONDED' })];
    render(<EnquiriesScreen />);
    expect(await screen.findByText('River house')).toBeTruthy();
    expect(screen.getByText('Responded')).toBeTruthy();
    cleanup();
    routes['GET /property-seeker/viewing-requests'] = [viewing({ status: 'CONFIRMED', confirmedDate: '2027-02-02T00:00:00Z' })];
    render(<ViewingsScreen />);
    expect(await screen.findByText('Confirmed')).toBeTruthy();
    cleanup();
    routes['GET /property-seeker/saved'] = { items: [{ id: 'p1', slug: 'x', title: 'Beach lot', priceMinor: 20000000, currency: 'USD', purpose: 'FOR_SALE', rentalPeriod: null, location: { visibility: 'DISTRICT_ONLY', district: 'CAYO' }, bedrooms: null, bathrooms: null, propertySize: null, landSize: null, areaUnit: null, closed: true }] };
    render(<SavedScreen />);
    expect(await screen.findByText('US$200,000')).toBeTruthy();
    expect(screen.getByText('No longer available')).toBeTruthy();
  });
});

describe('cancel a viewing', () => {
  it('cancels an open request and shows the new status', async () => {
    params = { id: 'v1' };
    routes['GET /property-seeker/viewing-requests/v1'] = viewing();
    routes['POST /property-seeker/viewing-requests/v1/cancel'] = viewing({ status: 'CANCELLED' });
    render(<ViewingDetailScreen />);
    fireEvent.click(await screen.findByText('Cancel this viewing request'));
    await screen.findByText('Cancelled');
    expect(screen.queryByText('Cancel this viewing request')).toBeNull();
  });

  it("cancelling a viewing the server says is closed shows the server's own words", async () => {
    params = { id: 'v1' };
    routes['GET /property-seeker/viewing-requests/v1'] = viewing(); // looked open when loaded...
    routes['POST /property-seeker/viewing-requests/v1/cancel'] = refusal('This viewing request is already closed.'); // ...closed since
    render(<ViewingDetailScreen />);
    fireEvent.click(await screen.findByText('Cancel this viewing request'));
    expect(await screen.findByText('This viewing request is already closed.')).toBeTruthy();
  });

  it('a request that is already closed offers no cancel', async () => {
    params = { id: 'v1' };
    routes['GET /property-seeker/viewing-requests/v1'] = viewing({ status: 'CANCELLED' });
    render(<ViewingDetailScreen />);
    await screen.findByText('Cancelled');
    expect(screen.queryByText('Cancel this viewing request')).toBeNull();
  });
});
