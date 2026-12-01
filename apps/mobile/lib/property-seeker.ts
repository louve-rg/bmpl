/**
 * What a property seeker DOES about a listing: send an enquiry, request a viewing, save it,
 * and SEE the answers (their enquiries, the conversation thread with the lister's replies,
 * their viewings). Same endpoints web calls (`/property-seeker/*`, `/conversations/*`).
 *
 * Nothing here decides anything. Whether a listing can be enquired about, whether the
 * person may (their own listing, a non-ACTIVE account), and whether a viewing can still be
 * cancelled are the SERVER's rules, and a refusal is shown in the server's own words (see
 * `errorMessage`), never a paraphrase. A date picker sends what the person chose and
 * nothing inferred. Labels come from @bmpl/shared (the tables web uses).
 */
import {
  PROPERTY_ENQUIRY_TYPES,
  PROPERTY_REPORT_REASONS,
  VIEWING_REQUEST_STATUS_LABELS,
  canTransitionViewing,
  type PropertyEnquiryStatus,
  type PropertyEnquiryType,
  type PropertyReportReason,
  type ViewingRequestStatus,
} from '@bmpl/shared';
import type { ApiClient } from './http';
import type { PropertyCard } from './realestate';

export type ContactPreference = 'EMAIL' | 'PHONE' | 'MESSAGE';

export interface EnquiryCard {
  id: string;
  listingId: string;
  listing: { title: string; slug: string; reference: string; status: string };
  type: PropertyEnquiryType;
  status: PropertyEnquiryStatus;
  createdAt: string;
  respondedAt: string | null;
}
export interface EnquiryDetail extends EnquiryCard {
  message: string;
  preferredContact: ContactPreference | null;
  contactPhone: string | null;
  closedAt: string | null;
}

export interface ViewingCard {
  id: string;
  listingId: string;
  listing: { title: string; slug: string; reference: string };
  status: ViewingRequestStatus;
  requestedDate: string;
  requestedTime: string | null;
  confirmedDate: string | null;
  confirmedTime: string | null;
  createdAt: string;
}
export interface ViewingDetail extends ViewingCard {
  message: string | null;
  timezone: string | null;
  alternateDate: string | null;
  alternateTime: string | null;
  cancellationReason: string | null;
  timeline: { from: ViewingRequestStatus | null; to: ViewingRequestStatus; note: string | null; at: string }[];
}

export interface ThreadMessage {
  id: string;
  body: string;
  deleted: boolean;
  senderName: string;
  isMine: boolean;
  createdAt: string;
}
export interface Thread {
  id: string;
  subject: string;
  status: string;
  canSend: boolean;
  messages: ThreadMessage[];
}

export interface SavedProperty extends PropertyCard {
  savedAt: string;
  closed: boolean;
}

/* ------------------------------------------------------------- the bodies */

export const ENQUIRY_TYPES = PROPERTY_ENQUIRY_TYPES;
export const REPORT_REASONS = PROPERTY_REPORT_REASONS;
/** Restates web's PROPERTY_ENQUIRY_TYPE_LABELS / _STATUS_LABELS (web-only tables). */
export const ENQUIRY_TYPE_LABELS: Record<PropertyEnquiryType, string> = {
  GENERAL: 'General inquiry',
  PRICE: 'Price',
  AVAILABILITY: 'Availability',
  FINANCING: 'Financing',
  RENTAL_TERMS: 'Rental terms',
  PROPERTY_DETAILS: 'Property details',
  OTHER: 'Other',
};
export const ENQUIRY_STATUS_LABELS: Record<PropertyEnquiryStatus, string> = { OPEN: 'Open', RESPONDED: 'Responded', CLOSED: 'Closed' };
/** The server's limits (createEnquirySchema): 2-4000 characters. */
export const ENQUIRY_MIN = 2;
export const ENQUIRY_MAX = 4000;

export interface EnquiryForm {
  type: PropertyEnquiryType;
  message: string;
  preferredContact: ContactPreference | null;
  contactPhone: string;
}

/** Why the enquiry cannot be sent yet, in words; null when it can. The server still decides. */
export function enquiryProblem(f: EnquiryForm): string | null {
  const n = f.message.trim().length;
  if (n < ENQUIRY_MIN) return 'Please write a short message.';
  if (n > ENQUIRY_MAX) return `Please keep your message under ${ENQUIRY_MAX} characters.`;
  return null;
}

/** POST /property-seeker/enquiries body. Empty optional fields are omitted, never sent as empty strings. */
export function buildEnquiryBody(listingId: string, f: EnquiryForm) {
  return {
    listingId,
    type: f.type,
    message: f.message.trim(),
    ...(f.preferredContact ? { preferredContact: f.preferredContact } : {}),
    ...(f.contactPhone.trim() ? { contactPhone: f.contactPhone.trim() } : {}),
  };
}

export interface ViewingForm {
  requestedDate: string; // YYYY-MM-DD, as typed or chosen
  requestedTime: string;
  message: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function viewingProblem(f: ViewingForm): string | null {
  if (!f.requestedDate.trim()) return 'Choose a preferred date.';
  if (!DATE_ONLY.test(f.requestedDate.trim()) || Number.isNaN(new Date(f.requestedDate.trim()).getTime())) return 'Enter the date as YYYY-MM-DD.';
  return null;
}

/** POST /property-seeker/viewing-requests body: only what the person entered. */
export function buildViewingBody(listingId: string, f: ViewingForm) {
  return {
    listingId,
    requestedDate: f.requestedDate.trim(),
    ...(f.requestedTime.trim() ? { requestedTime: f.requestedTime.trim() } : {}),
    ...(f.message.trim() ? { message: f.message.trim() } : {}),
  };
}

/** Whether to OFFER cancel: the shared transition table the API enforces. A refusal is still shown as the server words it. */
export const canCancelViewing = (status: ViewingRequestStatus): boolean => canTransitionViewing(status, 'CANCELLED');

export const viewingStatusText = (s: string): string => (VIEWING_REQUEST_STATUS_LABELS as Record<string, string>)[s] ?? s;

/** A calendar date the API sent (a date-only value is stored at UTC midnight): show that same day, not the day before west of UTC. */
export function dayText(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { timeZone: 'UTC' });
}

/* -------------------------------------------------------------------- api */

/** Restates web's PROPERTY_REPORT_REASON_LABELS (a web-only table); the reasons themselves are @bmpl/shared's. */
export const REPORT_REASON_LABELS: Record<PropertyReportReason, string> = {
  SCAM: 'Scam or fraud',
  INCORRECT_INFO: 'Incorrect information',
  DUPLICATE: 'Duplicate listing',
  PROHIBITED: 'Prohibited content',
  MISLEADING_PRICE: 'Misleading price',
  PRIVACY: 'Privacy concern',
  DISCRIMINATION: 'Discrimination',
  ALREADY_SOLD: 'Already sold / rented',
  ILLEGAL: 'Illegal activity',
  OTHER: 'Other',
};

/** The body web's ReportDialog sends: the reason, and the note only when one was written (max 1000). */
export const buildReportBody = (reason: PropertyReportReason, note: string): { reason: PropertyReportReason; note?: string } =>
  note.trim() ? { reason, note: note.trim() } : { reason };

export const reportProblem = (note: string): string | null => (note.trim().length > 1000 ? 'Details can be at most 1000 characters.' : null);

export interface RecentlyViewedProperty extends PropertyCard {
  viewedAt: string;
}

export function seekerApi(api: Pick<ApiClient, 'get' | 'post' | 'delete'>) {
  return {
    report: (listingId: string, body: ReturnType<typeof buildReportBody>) => api.post<unknown>(`/property-seeker/report/${encodeURIComponent(listingId)}`, body),
    recentlyViewed: () => api.get<{ items: RecentlyViewedProperty[] }>('/property-seeker/recently-viewed'),
    recordView: (listingId: string) => api.post<unknown>(`/property-seeker/recently-viewed/${encodeURIComponent(listingId)}`),

    createEnquiry: (body: ReturnType<typeof buildEnquiryBody>) => api.post<EnquiryDetail>('/property-seeker/enquiries', body),
    enquiries: () => api.get<EnquiryCard[]>('/property-seeker/enquiries'),
    enquiry: (id: string) => api.get<EnquiryDetail>(`/property-seeker/enquiries/${encodeURIComponent(id)}`),
    openConversation: (enquiryId: string) => api.post<{ id: string }>(`/property-seeker/enquiries/${encodeURIComponent(enquiryId)}/conversation`),
    thread: (conversationId: string) => api.get<Thread>(`/conversations/${encodeURIComponent(conversationId)}`),
    reply: (conversationId: string, body: string) => api.post<Thread>(`/conversations/${encodeURIComponent(conversationId)}/messages`, { body }),

    createViewing: (body: ReturnType<typeof buildViewingBody>) => api.post<ViewingDetail>('/property-seeker/viewing-requests', body),
    viewings: () => api.get<ViewingCard[]>('/property-seeker/viewing-requests'),
    viewing: (id: string) => api.get<ViewingDetail>(`/property-seeker/viewing-requests/${encodeURIComponent(id)}`),
    cancelViewing: (id: string, cancellationReason?: string) =>
      api.post<ViewingDetail>(`/property-seeker/viewing-requests/${encodeURIComponent(id)}/cancel`, { cancellationReason: cancellationReason?.trim() || undefined }),

    saved: () => api.get<{ items: SavedProperty[] }>('/property-seeker/saved'),
    savedIds: () => api.get<{ listingIds: string[] }>('/property-seeker/saved/ids'),
    save: (listingId: string) => api.post<unknown>(`/property-seeker/saved/${encodeURIComponent(listingId)}`),
    unsave: (listingId: string) => api.delete<unknown>(`/property-seeker/saved/${encodeURIComponent(listingId)}`),
  };
}
