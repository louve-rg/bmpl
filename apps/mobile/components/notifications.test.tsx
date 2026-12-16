import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Call = { method: string; path: string; body?: any };
const calls: Call[] = [];
const routes: Record<string, unknown> = {};
const pushed: string[] = [];
let params: Record<string, string> = {};
const me = { id: 'u1', email: 'a@b.c', firstName: 'Ana', lastName: 'B', activeRole: 'CUSTOMER', roles: [{ roleCode: 'CUSTOMER', label: 'C', status: 'APPROVED', isSelectable: true }, { roleCode: 'JOB_SEEKER', label: 'J', status: 'APPROVED', isSelectable: true }] };

async function answer(method: string, path: string, body?: any) {
  calls.push({ method, path, body });
  const key = Object.keys(routes).find((k) => k === `${method} ${path}`) ?? Object.keys(routes).find((k) => k.endsWith('*') && `${method} ${path}`.startsWith(k.slice(0, -1)));
  if (!key) throw new Error(`unmocked ${method} ${path}`);
  const r = routes[key];
  if (r instanceof Error) throw r;
  return r;
}
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: string) => pushed.push(p), replace: () => {} }),
  useFocusEffect: (cb: () => void) => useEffect(cb, []),
  useLocalSearchParams: () => params,
}));
vi.mock('../lib/auth-context', () => ({ useAuth: () => ({ me, offline: false, refreshMe: async () => {} }) }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: (p: string) => answer('GET', p),
    post: (p: string, b?: any) => answer('POST', p, b),
    patch: (p: string, b?: any) => answer('PATCH', p, b),
    delete: (p: string) => answer('DELETE', p),
  },
}));

import { NOTIFICATION_CATEGORIES, NOTIFICATION_CATEGORY_LABELS } from '@bmpl/shared';
import { ApiError } from '../lib/http';
import { ALERT_CHANNEL_NOTE } from '../lib/saved-searches';
import { mobileTarget, relativeTime, unreadForInquiry } from '../lib/notifications';
import NotificationsScreen from '../app/notifications';
import Home from '../app/(tabs)/home';
import EnquiryDetailScreen from '../app/property-seeker/enquiries/[id]';

const note = (o: Record<string, unknown> = {}) => ({ id: 'n1', type: 'SYSTEM', category: 'PROPERTY', event: 'PROPERTY_VIEWING_UPDATED', title: 'Viewing request updated', body: 'The viewing is now confirmed.', data: { viewingId: 'v1' }, read: false, readAt: null, createdAt: new Date().toISOString(), ...o });
const page = (items: unknown[], unreadCount = items.length, nextCursor: string | null = null) => ({ items, nextCursor, unreadCount });
const of = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

beforeEach(() => {
  cleanup();
  calls.length = 0;
  pushed.length = 0;
  params = {};
  for (const k of Object.keys(routes)) delete routes[k];
});

describe('where a notification opens on the phone', () => {
  const roles = ['CUSTOMER'];
  it('opens the screens that exist', () => {
    expect(mobileTarget({ category: 'PROPERTY', event: 'MESSAGE_RECEIVED', data: { enquiryId: 'e1' } }, roles)).toBe('/property-seeker/enquiries/e1');
    expect(mobileTarget({ category: 'PROPERTY', event: 'PROPERTY_VIEWING_UPDATED', data: { viewingId: 'v1' } }, roles)).toBe('/property-seeker/viewings');
    expect(mobileTarget({ category: 'JOB', event: 'JOB_APPLICATION_UPDATED', data: { applicationId: 'a1' } }, roles)).toBe('/belize-connect/applications/a1');
    expect(mobileTarget({ category: 'ORDER', event: 'ORDER_PLACED', data: { orderId: 'o1' } }, roles)).toBe('/orders/o1');
    expect(mobileTarget({ category: 'PROPERTY', event: 'SAVED_SEARCH_PROPERTY_MATCH', data: { kind: 'PROPERTIES', count: 1, listings: [{ slug: 'river-house' }] } }, roles)).toBe('/realestate/river-house');
    expect(mobileTarget({ category: 'PROPERTY', event: 'SAVED_SEARCH_PROPERTY_MATCH', data: { kind: 'PROPERTIES', count: 3, listings: [{ slug: 'a' }] } }, roles)).toBe('/realestate');
    expect(mobileTarget({ category: 'JOB', event: 'SAVED_SEARCH_JOB_MATCH', data: { kind: 'JOBS', count: 1, listings: [{ slug: 'cook' }] } }, roles)).toBe('/belize-connect/job/cook');
    expect(mobileTarget({ category: 'JOB', event: 'SAVED_SEARCH_JOB_MATCH', data: { kind: 'JOBS', count: 2, listings: [] } }, roles)).toBe('/connect');
  });
  it('opens a message notification on its thread, and only when the notification names one', () => {
    expect(mobileTarget({ category: 'MESSAGE', event: 'MESSAGE_RECEIVED', data: { conversationId: 'c1' } }, roles)).toBe('/messages/c1');
    expect(mobileTarget({ category: 'MESSAGE', event: 'MESSAGE_RECEIVED', data: {} }, roles)).toBeNull();
  });
  it('has no target where the phone has no screen', () => {
    expect(mobileTarget({ category: 'DELIVERY', event: 'SHIPMENT_BOOKED', data: { reference: 'BML-1' } }, roles)).toBeNull(); // shipment tracker
    expect(mobileTarget({ category: 'DELIVERY', event: 'DELIVERY_UPDATED', data: { deliveryId: 'd1' } }, roles)).toBeNull();
    expect(mobileTarget({ category: 'ORDER', event: 'VENDOR_ORDER', data: { vendorOrderId: 'vo1' } }, roles)).toBeNull(); // a sub-order id is not an order id
    expect(mobileTarget({ category: 'SYSTEM', event: 'ANNOUNCEMENT', data: null }, roles)).toBeNull();
  });
  it('a lister or owner notification is not sent to a customer screen, and a driver one goes to the driver screen', () => {
    expect(mobileTarget({ category: 'PROPERTY', event: 'PROPERTY_ENQUIRY_CREATED', data: { enquiryId: 'e1', listingId: 'l1' } }, ['CUSTOMER', 'PROPERTY_OWNER'])).toBeNull();
    expect(mobileTarget({ category: 'DELIVERY', event: 'OFFER', data: { deliveryId: 'd1' } }, ['CUSTOMER', 'DELIVERY_DRIVER'])).toBe('/deliveries/d1'); // the driver's screen, never a customer order
  });
  it('relative time reads plainly', () => {
    const now = Date.parse('2027-01-10T12:00:00Z');
    expect(relativeTime('2027-01-10T11:59:50Z', now)).toBe('just now');
    expect(relativeTime('2027-01-10T11:55:00Z', now)).toBe('5 minutes ago');
    expect(relativeTime('2027-01-07T12:00:00Z', now)).toBe('3 days ago');
  });
});

describe('the unread cue', () => {
  it("Home shows the server's unread count (not a count of what was loaded)", async () => {
    routes['GET /notifications/unread-count'] = { count: 7 };
    render(<Home />);
    expect(await screen.findByText('7 unread')).toBeTruthy();
    expect(of('GET', '/notifications/unread-count')).not.toHaveLength(0);
    fireEvent.click(screen.getByText('Notifications'));
    expect(pushed).toEqual(['/notifications']);
  });
  it('says nothing is unread when the server says 0', async () => {
    routes['GET /notifications/unread-count'] = { count: 0 };
    render(<Home />);
    expect(await screen.findByText('None unread')).toBeTruthy();
  });
});

describe('the list', () => {
  it('tapping a notification that has a screen marks it read on the server and opens it', async () => {
    routes['GET /notifications?limit=20'] = page([note()]);
    routes['GET /notifications/unread-count'] = { count: 1 };
    routes['PATCH /notifications/n1/read'] = { ok: true };
    render(<NotificationsScreen />);
    fireEvent.click(await screen.findByLabelText('Open: Viewing request updated'));
    await waitFor(() => expect(of('PATCH', '/notifications/n1/read')).toHaveLength(1));
    expect(pushed).toEqual(['/property-seeker/viewings']);
  });
  it('a message notification opens its thread, marking it read first', async () => {
    routes['GET /notifications?limit=20'] = page([note({ id: 'n9', category: 'MESSAGE', event: 'MESSAGE_RECEIVED', title: 'New message', data: { conversationId: 'c1' } })]);
    routes['GET /notifications/unread-count'] = { count: 1 };
    routes['PATCH /notifications/n9/read'] = { ok: true };
    render(<NotificationsScreen />);
    fireEvent.click(await screen.findByLabelText('Open: New message'));
    await waitFor(() => expect(of('PATCH', '/notifications/n9/read')).toHaveLength(1));
    expect(pushed).toEqual(['/messages/c1']);
  });
  it('a notification whose subject has no phone screen is readable and offers NO tap', async () => {
    routes['GET /notifications?limit=20'] = page([note({ id: 'n2', category: 'DELIVERY', event: 'SHIPMENT_BOOKED', title: 'New message', body: 'Ana wrote to you.', data: { reference: 'BML-1' } })]);
    routes['GET /notifications/unread-count'] = { count: 1 };
    routes['PATCH /notifications/n2/read'] = { ok: true };
    render(<NotificationsScreen />);
    expect(await screen.findByText('New message')).toBeTruthy();
    expect(screen.getByText('Ana wrote to you.')).toBeTruthy();
    expect(screen.queryByLabelText('Open: New message')).toBeNull();
    expect(screen.queryByText('Open')).toBeNull();
    fireEvent.click(screen.getByText('New message')); // tapping the text goes nowhere
    expect(pushed).toEqual([]);
    fireEvent.click(screen.getByText('Mark read')); // the one explicit action
    await waitFor(() => expect(of('PATCH', '/notifications/n2/read')).toHaveLength(1));
    expect(pushed).toEqual([]);
  });
  it("a refused mark-as-read is shown in the server's words and the item stays unread", async () => {
    routes['GET /notifications?limit=20'] = page([note({ id: 'n3', category: 'DELIVERY', event: 'SHIPMENT_BOOKED', data: { reference: 'BML-1' }, title: 'New message' })]);
    routes['GET /notifications/unread-count'] = { count: 1 };
    routes['PATCH /notifications/n3/read'] = new ApiError('server', 'Notification not found.', 404);
    render(<NotificationsScreen />);
    fireEvent.click(await screen.findByText('Mark read'));
    expect(await screen.findByText('Notification not found.')).toBeTruthy();
    expect(screen.getByText('Mark read')).toBeTruthy();
  });
  it('mark all read calls read-all', async () => {
    routes['GET /notifications?limit=20'] = page([note(), note({ id: 'n4' })]);
    routes['GET /notifications/unread-count'] = { count: 2 };
    routes['PATCH /notifications/read-all'] = { ok: true };
    render(<NotificationsScreen />);
    fireEvent.click(await screen.findByText('Mark all read'));
    await waitFor(() => expect(of('PATCH', '/notifications/read-all')).toHaveLength(1));
  });
});

describe('inquiry replies', () => {
  const enquiry = { id: 'e1', listingId: 'l1', listing: { title: 'River house', slug: 'river-house', reference: 'R1', status: 'PUBLISHED' }, type: 'PRICE', status: 'RESPONDED', createdAt: '2027-01-02T00:00:00Z', respondedAt: '2027-01-03T00:00:00Z', message: 'Is the price negotiable?', preferredContact: null, contactPhone: null, closedAt: null };
  it('picks out only unread notifications about this inquiry', () => {
    const items = [note({ id: 'a', data: { enquiryId: 'e1' } }), note({ id: 'b', data: { enquiryId: 'e2' } }), note({ id: 'c', read: true, data: { enquiryId: 'e1' } })] as any[];
    expect(unreadForInquiry(items, 'e1').map((n) => n.id)).toEqual(['a']);
  });
  it('an unread reply notification shows a cue on the inquiry, and opening the conversation marks it read', async () => {
    params = { id: 'e1' };
    routes['GET /property-seeker/enquiries/e1'] = enquiry;
    routes['GET /notifications?limit=50&unread=true&category=PROPERTY'] = page([note({ id: 'r1', event: 'MESSAGE_RECEIVED', title: 'Reply to your inquiry', data: { enquiryId: 'e1' } }), note({ id: 'other', data: { enquiryId: 'e9' } })]);
    routes['POST /property-seeker/enquiries/e1/conversation'] = { id: 'c1' };
    routes['GET /conversations/c1'] = { id: 'c1', subject: 'x', status: 'OPEN', canSend: true, messages: [] };
    routes['PATCH /notifications/r1/read'] = { ok: true };
    render(<EnquiryDetailScreen />);
    expect(await screen.findByText(/You have an unread notification about this inquiry/)).toBeTruthy();
    fireEvent.click(await screen.findByText('Open conversation'));
    await waitFor(() => expect(of('PATCH', '/notifications/r1/read')).toHaveLength(1));
    expect(of('PATCH', '/notifications/other/read')).toHaveLength(0);
    await waitFor(() => expect(screen.queryByText(/unread notification/)).toBeNull());
  });
  it('no unread notification means no cue', async () => {
    params = { id: 'e1' };
    routes['GET /property-seeker/enquiries/e1'] = enquiry;
    routes['GET /notifications?limit=50&unread=true&category=PROPERTY'] = page([]);
    render(<EnquiryDetailScreen />);
    await screen.findByText('Open conversation');
    expect(screen.queryByText(/unread notification/)).toBeNull();
  });
});

describe('what alerts promise', () => {
  it('no longer says the app cannot show notifications, and still says no email or push', () => {
    expect(ALERT_CHANNEL_NOTE).not.toMatch(/does not show notifications/);
    expect(ALERT_CHANNEL_NOTE).toMatch(/Notifications on Home/);
    expect(ALERT_CHANNEL_NOTE).toMatch(/No email or push is sent/);
  });
});

describe('filters and dismissing', () => {
  const U = '/notifications/unread-count';
  it('a category chip asks the server for that category only, and All goes back', async () => {
    routes['GET /notifications?limit=20'] = page([note({ id: 'a', title: 'Anything' })]);
    routes['GET /notifications?limit=20&category=JOB'] = page([note({ id: 'j', category: 'JOB', title: 'A job one' })]);
    routes['GET ' + U] = { count: 1 };
    render(<NotificationsScreen />);
    await screen.findByText('Anything');
    fireEvent.click(screen.getByLabelText('Show Jobs'));
    expect(await screen.findByText('A job one')).toBeTruthy();
    expect(screen.queryByText('Anything')).toBeNull();
    fireEvent.click(screen.getByLabelText('Show All'));
    expect(await screen.findByText('Anything')).toBeTruthy();
    expect(screen.queryByText('A job one')).toBeNull();
  });
  it('offers a chip for every category the shared list names', async () => {
    routes['GET /notifications?limit=20'] = page([]);
    routes['GET ' + U] = { count: 0 };
    render(<NotificationsScreen />);
    await screen.findByText('No notifications');
    for (const c of NOTIFICATION_CATEGORIES) expect(screen.getByLabelText('Show ' + NOTIFICATION_CATEGORY_LABELS[c])).toBeTruthy();
  });
  it('Unread only asks the server for unread, combines with a category, and says so when nothing matches', async () => {
    routes['GET /notifications?limit=20'] = page([note({ id: 'a', title: 'Anything' })]);
    routes['GET /notifications?limit=20&unread=true&category=JOB'] = page([]);
    routes['GET /notifications?limit=20&unread=true'] = page([note({ id: 'u', title: 'Only unread' })]);
    routes['GET ' + U] = { count: 1 };
    render(<NotificationsScreen />);
    await screen.findByText('Anything');
    fireEvent.click(screen.getByLabelText('Unread only'));
    expect(await screen.findByText('Only unread')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Show Jobs'));
    expect(await screen.findByText('Nothing matches this filter')).toBeTruthy();
  });
  it('load more keeps the active filter', async () => {
    routes['GET /notifications?limit=20&category=JOB'] = page([note({ id: 'j1', category: 'JOB', title: 'J1' })], 1, 'cur1');
    routes['GET /notifications?limit=20&category=JOB&cursor=cur1'] = page([note({ id: 'j2', category: 'JOB', title: 'J2' })]);
    routes['GET /notifications?limit=20'] = page([]);
    routes['GET ' + U] = { count: 2 };
    render(<NotificationsScreen />);
    await screen.findByText('No notifications');
    fireEvent.click(screen.getByLabelText('Show Jobs'));
    await screen.findByText('J1');
    fireEvent.click(screen.getByText('Load more'));
    expect(await screen.findByText('J2')).toBeTruthy();
  });
  it('Mark all read says that it covers every category when a filter is on', async () => {
    routes['GET /notifications?limit=20&category=JOB'] = page([note({ id: 'j1', category: 'JOB' })]);
    routes['GET /notifications?limit=20'] = page([note()]);
    routes['GET ' + U] = { count: 1 };
    render(<NotificationsScreen />);
    await screen.findByText('Mark all read');
    fireEvent.click(screen.getByLabelText('Show Jobs'));
    expect(await screen.findByText('Mark all read (every category)')).toBeTruthy();
  });
  it('Dismiss deletes it on the server, removes it from the list and re-reads the unread count', async () => {
    routes['GET /notifications?limit=20'] = page([note({ id: 'a', title: 'First' }), note({ id: 'b', title: 'Second' })]);
    routes['GET ' + U] = { count: 2 };
    routes['DELETE /notifications/a'] = { ok: true };
    render(<NotificationsScreen />);
    await screen.findByText('First');
    fireEvent.click(screen.getAllByText('Dismiss')[0]!);
    await waitFor(() => expect(screen.queryByText('First')).toBeNull());
    expect(screen.getByText('Second')).toBeTruthy();
    expect(of('DELETE', '/notifications/a')).toHaveLength(1);
    await waitFor(() => expect(of('GET', U).length).toBeGreaterThan(1));
  });
  it("a refused dismiss is shown in the server's words and the notification stays", async () => {
    routes['GET /notifications?limit=20'] = page([note({ id: 'a', title: 'First' })]);
    routes['GET ' + U] = { count: 1 };
    routes['DELETE /notifications/a'] = new ApiError('server', 'Not allowed.', 403);
    render(<NotificationsScreen />);
    await screen.findByText('First');
    fireEvent.click(screen.getByText('Dismiss'));
    expect(await screen.findByText('Not allowed.')).toBeTruthy();
    expect(screen.getByText('First')).toBeTruthy();
  });
});
