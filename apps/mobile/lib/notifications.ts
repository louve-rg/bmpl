import { audienceForRoles, notificationHref, type NotificationCategory } from '@bmpl/shared';
import type { ApiClient } from './http';

/**
 * In-app notifications, over the five routes web uses (GET /notifications, GET
 * /notifications/unread-count, PATCH /notifications/:id/read, PATCH /notifications/read-all).
 * In-app only: this adds no delivery channel (no push, no email, no device permission).
 * Plus GET/PUT /notifications/preferences; only the in-app choice is sent from the phone.
 */
export interface NotificationItem {
  id: string;
  type: string;
  category: NotificationCategory;
  event: string;
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  read: boolean;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationPage {
  items: NotificationItem[];
  nextCursor: string | null;
  unreadCount: number;
}

export interface NotificationPreference {
  category: NotificationCategory;
  inApp: boolean;
}

export function notificationsApi(api: Pick<ApiClient, 'get' | 'put' | 'patch' | 'delete'>) {
  return {
    list: (cursor?: string, extra: { unread?: boolean; category?: string; limit?: number } = {}) => {
      const p = new URLSearchParams({ limit: String(extra.limit ?? 20) });
      if (extra.unread) p.set('unread', 'true');
      if (extra.category) p.set('category', extra.category);
      if (cursor) p.set('cursor', cursor);
      return api.get<NotificationPage>(`/notifications?${p.toString()}`);
    },
    unreadCount: () => api.get<{ count: number }>('/notifications/unread-count'),
    markRead: (id: string) => api.patch<{ ok: boolean }>(`/notifications/${encodeURIComponent(id)}/read`),
    /** Soft-dismisses the caller's own notification (DELETE /notifications/:id). */
    remove: (id: string) => api.delete<{ ok: boolean }>(`/notifications/${encodeURIComponent(id)}`),
    markAllRead: () => api.patch<{ ok: boolean }>('/notifications/read-all'),
    preferences: () => api.get<NotificationPreference[]>('/notifications/preferences'),
    setInApp: (category: NotificationCategory, inApp: boolean) => api.put<NotificationPreference[]>('/notifications/preferences', { category, inApp }),
  };
}

const DRIVER_PAGES: Record<string, string> = {
  '/dashboard/driver/vehicles': '/driver-setup/vehicles',
  '/dashboard/driver/earnings': '/earnings',
  '/dashboard/driver/documents': '/driver-setup/apply',
  '/dashboard/driver/profile': '/driver-setup/profile',
};

/**
 * Where a notification opens ON THE PHONE, or null.
 *
 * The destination is web's own resolver (`notificationHref`, @bmpl/shared) for the person's
 * audience, then translated ONLY where a mobile screen exists. Everything else (the
 * shipment tracker, every vendor, employer, owner and agent page,
 * a vendor sub-order)
 * is null: the notification stays readable, but offers no tap that would go nowhere.
 */
export function mobileTarget(item: Pick<NotificationItem, 'category' | 'event' | 'data'>, approvedRoles: readonly string[]): string | null {
  const href = notificationHref(item, audienceForRoles(approvedRoles, item));
  if (!href) return null;
  const d = item.data ?? {};
  const m = (re: RegExp) => href.match(re);
  let x: RegExpMatchArray | null;
  // A customer order. A vendor sub-order id (vendorOrderId alone) is NOT an order id here.
  if ((x = m(/^\/orders\/([^/?#]+)$/)) && typeof d.orderId === 'string' && d.orderId === decodeURIComponent(x[1]!)) return `/orders/${x[1]}`;
  // A conversation (web: /dashboard/messages?c=<id>). The thread screen exists, so this one has a target.
  if ((x = m(/^\/dashboard\/messages\?c=([^&#]+)$/))) return `/messages/${x[1]}`;
  if ((x = m(/^\/dashboard\/properties\/enquiries\/([^/?#]+)$/))) return `/property-seeker/enquiries/${x[1]}`;
  if (href === '/dashboard/properties/viewings') return '/property-seeker/viewings';
  if ((x = m(/^\/dashboard\/jobs\/applications\/([^/?#]+)$/))) return `/belize-connect/applications/${x[1]}`;
  if ((x = m(/^\/properties\/([^/?#]+)$/))) return `/realestate/${x[1]}`;
  if (href === '/properties') return '/realestate';
  if ((x = m(/^\/jobs\/([^/?#]+)$/))) return `/belize-connect/job/${x[1]}`;
  if (href === '/jobs') return '/connect';
  // Driver. A marketplace delivery (/dashboard/driver/jobs/:id) opens the delivery screen.
  if ((x = m(/^\/dashboard\/driver\/jobs\/([^/?#]+)$/))) return `/deliveries/${x[1]}`;
  if ((x = m(/^\/dashboard\/driver\/shipping\/([^/?#]+)$/))) return `/jobs/${x[1]}`;
  const driverPage = DRIVER_PAGES[href];
  if (driverPage) return driverPage;
  return null;
}

/** Unread notifications about one inquiry (the lister's reply is filed under its enquiryId). */
export const unreadForInquiry = (items: readonly NotificationItem[], enquiryId: string): NotificationItem[] =>
  items.filter((n) => !n.read && n.data?.enquiryId === enquiryId);

/** "just now", "5 minutes ago", "3 days ago". */
export function relativeTime(iso: string, now = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const units: Array<[string, number]> = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, n] of units) if (s >= n) { const v = Math.round(s / n); return `${v} ${u}${v === 1 ? '' : 's'} ago`; }
  return 'just now';
}
