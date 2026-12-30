'use client';

import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type ApiError } from '../../../lib/api';
import { relativeTime } from '../../../lib/notifications';
import { StatusBadge } from '../../../components/StatusBadge';
import { Alert, Badge, Button, EmptyState, PageHeader, Spinner, Textarea } from '../../../components/ui';
import { adminCrumbs } from '../../../lib/admin-nav';

/**
 * Client shapes for the M17 admin support console. Mirrors the documented
 * GET /admin/support and GET /admin/support/:id responses.
 */
type SupportStatus = 'OPEN' | 'CLOSED';
type MessageType = 'USER' | 'SYSTEM' | 'INTERNAL_NOTE';

interface SupportRequester {
  name: string;
  email: string;
}

interface SupportListItem {
  id: string;
  subject: string;
  status: SupportStatus;
  requester: SupportRequester | null;
  messageCount: number;
  lastMessageAt: string | null;
  createdAt: string;
}

interface SupportAttachment {
  id: string;
  mimeType: string;
  fileName: string;
  fileSizeBytes: number;
  scanStatus: string;
  url: string;
}

interface SupportMessage {
  id: string;
  type: MessageType;
  body: string;
  deleted: boolean;
  senderId: string | null;
  senderName: string | null;
  isMine: boolean;
  attachments: SupportAttachment[];
  createdAt: string;
}

interface SupportParticipant {
  userId: string;
  role: string;
  name: string;
  canSend: boolean;
}

type RelatedType = 'ORDER' | 'VENDOR_ORDER' | 'DELIVERY' | 'SHIPMENT';

/**
 * The record a case was raised about, as the requester chose it. The API checks
 * they are a party to it, not that it is the right one. The id still comes from
 * their client, so it only becomes a link when it looks like an id, never a path.
 */
function RelatedRecord({ type, id, reference }: { type: RelatedType; id: string; reference?: string | null }) {
  const label = { ORDER: 'Order', VENDOR_ORDER: 'Vendor order', DELIVERY: 'Delivery', SHIPMENT: 'Shipment' }[type];
  // The shipment screen is keyed on the tracking reference; no reference means the API found no such shipment.
  const base = { ORDER: '/dashboard/orders', VENDOR_ORDER: null, DELIVERY: '/dashboard/dispatch', SHIPMENT: '/dashboard/logistics' }[type];
  const key = type === 'SHIPMENT' ? reference : id;
  return (
    <p className="mt-1 text-sm text-[color:var(--bmpl-text-muted-strong)]">
      Raised about:{' '}
      {base && key && /^[A-Za-z0-9_-]+$/.test(key) ? (
        <Link href={`${base}/${key}`} className="font-semibold text-[color:var(--bmpl-link)] hover:underline">
          Open the {label.toLowerCase()}
        </Link>
      ) : (
        <span>{label} <span className="break-all font-mono">{id}</span></span>
      )}{' '}
      <span className="text-xs">(chosen by the requester)</span>
    </p>
  );
}

interface SupportDetail {
  id: string;
  contextType: string;
  subject: string;
  contextLabel: string | null;
  /** What the requester said the case is about. Optional: older API builds omit both. */
  relatedType?: RelatedType | null;
  relatedId?: string | null;
  relatedReference?: string | null;
  status: SupportStatus;
  viewerRole: string | null;
  canSend: boolean;
  participants: SupportParticipant[];
  messages: SupportMessage[];
  /**
   * Present only when older messages remain. OPAQUE: hand it back as
   * `?cursor=` exactly as received -- never decode, inspect or construct
   * one. Its presence is the only signal that more history exists.
   */
  nextCursor?: string;
}

function uniqueById(list: SupportMessage[]): SupportMessage[] {
  const seen = new Set<string>();
  return list.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

type StatusFilter = 'ALL' | 'OPEN' | 'CLOSED';

const FILTERS: Array<{ key: StatusFilter; label: string }> = [
  { key: 'ALL', label: 'All' },
  { key: 'OPEN', label: 'Open' },
  { key: 'CLOSED', label: 'Closed' },
];

function apiStatus(err: unknown): number | undefined {
  return typeof err === 'object' && err !== null ? (err as ApiError).status : undefined;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[i]}`;
}

export default function SupportPage() {
  const [filter, setFilter] = useState<StatusFilter>('ALL');
  const [items, setItems] = useState<SupportListItem[]>([]);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error' | 'forbidden'>('loading');

  const [selectedId, setSelectedId] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setListState('loading');
    try {
      // The endpoint documents status=OPEN|CLOSED; "All" is served client-side by
      // merging both status feeds so the console can show every conversation.
      let rows: SupportListItem[];
      if (filter === 'ALL') {
        const [open, closed] = await Promise.all([
          api.get<SupportListItem[]>('/admin/support?status=OPEN'),
          api.get<SupportListItem[]>('/admin/support?status=CLOSED'),
        ]);
        rows = [...open, ...closed];
      } else {
        rows = await api.get<SupportListItem[]>(`/admin/support?status=${filter}`);
      }
      rows.sort((a, b) => {
        const at = a.lastMessageAt ?? a.createdAt;
        const bt = b.lastMessageAt ?? b.createdAt;
        return bt.localeCompare(at);
      });
      setItems(rows);
      setListState('ready');
      setSelectedId((prev) => (prev && rows.some((r) => r.id === prev) ? prev : rows[0]?.id ?? null));
    } catch (err) {
      setListState(apiStatus(err) === 403 ? 'forbidden' : 'error');
    }
  }, [filter]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  return (
    <div>
      <PageHeader
        breadcrumbs={adminCrumbs('Support')}
        eyebrow="Support"
        title="Support console"
        description="Customer support conversations and order communication. Reply to customers or add staff-only internal notes."
      />

      <div className="mb-5 flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => {
          const active = filter === f.key;
          return (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              aria-pressed={active}
              className={`rounded-full px-3.5 py-1.5 text-sm font-semibold transition ${
                active
                  ? 'bg-belize-blue text-white shadow-bmpl-sm'
                  : 'border border-[color:var(--bmpl-border)] text-[color:var(--bmpl-text)] hover:border-belize-blue hover:bg-belize-blue/5'
              }`}
            >
              {f.label}
            </button>
          );
        })}
      </div>

      {listState === 'forbidden' ? (
        <Alert tone="warning" title="Access restricted">
          You do not have permission to view support conversations. The <code>support.read</code> permission is required.
        </Alert>
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          {/* Conversation list */}
          <div className="rounded-bmpl-xl border border-slate-200 bg-white">
            {listState === 'loading' ? (
              <div className="flex items-center gap-2 p-4 text-sm text-slate-500">
                <Spinner className="h-4 w-4" /> Loading…
              </div>
            ) : listState === 'error' ? (
              <div className="p-4">
                <Alert tone="error">Could not load support conversations.</Alert>
              </div>
            ) : items.length === 0 ? (
              <div className="p-6">
                <EmptyState title="No conversations" description="Nothing to show for this filter yet." />
              </div>
            ) : (
              <ul className="max-h-[70vh] divide-y divide-slate-100 overflow-y-auto">
                {items.map((it) => {
                  const active = it.id === selectedId;
                  return (
                    <li key={it.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(it.id)}
                        aria-current={active ? 'true' : undefined}
                        className={`flex w-full flex-col gap-1.5 px-4 py-3.5 text-left transition ${
                          active ? 'bg-blue-50' : 'hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-belize-navy">{it.subject}</span>
                          <StatusBadge status={it.status} />
                        </div>
                        <div className="flex items-center gap-2 text-xs text-[color:var(--bmpl-oncolor-light-text-muted)]">
                          <span className="min-w-0 truncate">
                            {it.requester ? `${it.requester.name} · ${it.requester.email}` : 'Unknown requester'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-xs text-[color:var(--bmpl-text-muted-strong)]">
                          <span>{it.messageCount} {it.messageCount === 1 ? 'message' : 'messages'}</span>
                          <span aria-hidden>·</span>
                          <span>{relativeTime(it.lastMessageAt ?? it.createdAt)}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Detail pane */}
          {selectedId ? (
            <ConversationDetail key={selectedId} id={selectedId} onChanged={loadList} />
          ) : (
            listState === 'ready' && (
              <div className="rounded-bmpl-xl border border-slate-200 bg-white p-6">
                <EmptyState title="No conversation selected" description="Choose a conversation from the list to view the thread." />
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}

function ConversationDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [detail, setDetail] = useState<SupportDetail | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'forbidden'>('loading');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [reply, setReply] = useState('');
  const [note, setNote] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [sendingNote, setSendingNote] = useState(false);

  const threadRef = useRef<HTMLDivElement | null>(null);

  // Older history, fetched a page at a time and kept separate from `detail`
  // so it is never disturbed by a reply/note/close action replacing `detail`.
  // olderCursor: undefined = no older page fetched yet (use detail.nextCursor),
  // null = the server has no more.
  const [older, setOlder] = useState<SupportMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  // Set just before an older page is requested, consumed by the layout
  // effect below once the new messages are in the DOM -- keeps the message
  // staff was reading in the same visual spot instead of the transcript
  // jumping as content is added above it.
  const pendingOlderAdjustRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  const cursor = olderCursor === undefined ? detail?.nextCursor : (olderCursor ?? undefined);
  const messages = detail ? uniqueById([...older, ...detail.messages]) : [];

  useLayoutEffect(() => {
    const pending = pendingOlderAdjustRef.current;
    const el = threadRef.current;
    if (pending && el) {
      el.scrollTop = pending.scrollTop + (el.scrollHeight - pending.scrollHeight);
      pendingOlderAdjustRef.current = null;
    }
  }, [older]);

  async function loadOlder() {
    if (!detail || !cursor || loadingOlder) return;
    const el = threadRef.current;
    pendingOlderAdjustRef.current = el ? { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop } : null;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const page = await api.get<SupportDetail>(`/admin/support/${id}?cursor=${encodeURIComponent(cursor)}`);
      setOlder((prev) => [...page.messages, ...prev]);
      setOlderCursor(page.nextCursor ?? null);
    } catch (err) {
      // A refusal (e.g. a malformed cursor, 400) is shown, never read as "no
      // more history": olderCursor is untouched, so the button stays and can
      // retry the exact same cursor.
      pendingOlderAdjustRef.current = null;
      setOlderError(apiStatus(err) === 403 ? 'You do not have permission to view this conversation.' : 'Could not load older messages.');
    } finally {
      setLoadingOlder(false);
    }
  }

  const load = useCallback(async () => {
    setState('loading');
    setOlder([]);
    setOlderCursor(undefined);
    setOlderError(null);
    try {
      const d = await api.get<SupportDetail>(`/admin/support/${id}`);
      setDetail(d);
      setState('ready');
    } catch (err) {
      setState(apiStatus(err) === 403 ? 'forbidden' : 'error');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep the thread scrolled to the newest message when it changes.
  useEffect(() => {
    if (state === 'ready' && threadRef.current) {
      threadRef.current.scrollTop = threadRef.current.scrollHeight;
    }
  }, [state, detail?.messages.length]);

  const applyDetail = useCallback(
    (d: SupportDetail) => {
      setDetail(d);
      setState('ready');
      onChanged();
    },
    [onChanged],
  );

  async function runAction(fn: () => Promise<SupportDetail>) {
    setBusy(true);
    setActionError(null);
    try {
      applyDetail(await fn());
    } catch (err) {
      setActionError(apiStatus(err) === 403 ? 'You do not have permission to do that.' : 'Action failed. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function submitReply() {
    const body = reply.trim();
    if (!body) return;
    setSendingReply(true);
    setActionError(null);
    try {
      const d = await api.post<SupportDetail>(`/admin/support/${id}/messages`, { body });
      setReply('');
      applyDetail(d);
    } catch (err) {
      setActionError(apiStatus(err) === 403 ? 'You do not have permission to reply.' : 'Could not send reply. Please try again.');
    } finally {
      setSendingReply(false);
    }
  }

  async function submitNote() {
    const body = note.trim();
    if (!body) return;
    setSendingNote(true);
    setActionError(null);
    try {
      const d = await api.post<SupportDetail>(`/admin/support/${id}/notes`, { body });
      setNote('');
      applyDetail(d);
    } catch (err) {
      setActionError(apiStatus(err) === 403 ? 'You do not have permission to add notes.' : 'Could not save note. Please try again.');
    } finally {
      setSendingNote(false);
    }
  }

  if (state === 'loading') {
    return (
      <div className="flex items-center gap-2 rounded-bmpl-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
        <Spinner className="h-4 w-4" /> Loading conversation…
      </div>
    );
  }
  if (state === 'forbidden') {
    return (
      <div className="rounded-bmpl-xl border border-slate-200 bg-white p-4">
        <Alert tone="warning" title="Access restricted">
          You do not have permission to view this conversation.
        </Alert>
      </div>
    );
  }
  if (state === 'error' || !detail) {
    return (
      <div className="rounded-bmpl-xl border border-slate-200 bg-white p-4">
        <Alert tone="error">
          Could not load this conversation.{' '}
          <button type="button" onClick={() => void load()} className="font-semibold underline">
            Retry
          </button>
        </Alert>
      </div>
    );
  }

  const requester = detail.participants.find((p) => p.role === 'USER' || p.role === 'CUSTOMER');
  const canJoin = !detail.canSend;

  return (
    <div className="flex min-h-[60vh] flex-col rounded-bmpl-xl border border-slate-200 bg-white">
      {/* Context header */}
      <div className="flex flex-col gap-3 border-b border-slate-200 p-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-belize-navy">{detail.subject}</h2>
            <StatusBadge status={detail.status} />
          </div>
          {detail.contextLabel && <p className="mt-1 text-xs font-medium text-[color:var(--bmpl-text-muted-strong)]">{detail.contextLabel}</p>}
          {detail.relatedType && detail.relatedId && <RelatedRecord type={detail.relatedType} id={detail.relatedId} reference={detail.relatedReference} />}
          <p className="mt-1 text-sm text-slate-500">
            {requester ? requester.name : 'Requester'}
            {detail.viewerRole && <span className="ml-2 text-xs text-[color:var(--bmpl-text-muted-strong)]">· You: {detail.viewerRole.replace(/_/g, ' ')}</span>}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {canJoin && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void runAction(() => api.post<SupportDetail>(`/admin/support/${id}/join`))}
            >
              Join
            </Button>
          )}
          {detail.status === 'OPEN' ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void runAction(() => api.post<SupportDetail>(`/admin/support/${id}/close`))}
            >
              Close
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void runAction(() => api.post<SupportDetail>(`/admin/support/${id}/reopen`))}
            >
              Reopen
            </Button>
          )}
        </div>
      </div>

      {actionError && (
        <div className="px-4 pt-4">
          <Alert tone="error">{actionError}</Alert>
        </div>
      )}

      {/* Thread */}
      <div ref={threadRef} className="flex-1 space-y-4 overflow-y-auto p-4">
        {cursor && (
          <div className="flex flex-col items-center gap-2 pb-2">
            {olderError && (
              <Alert tone="error" className="w-full">
                {olderError}
              </Alert>
            )}
            <Button type="button" size="sm" variant="outline" onClick={() => void loadOlder()} disabled={loadingOlder}>
              {loadingOlder ? 'Loading…' : 'Load older messages'}
            </Button>
          </div>
        )}
        {messages.length === 0 ? (
          <p className="py-8 text-center text-sm text-[color:var(--bmpl-text-muted-strong)]">No messages yet.</p>
        ) : (
          messages.map((m) => <MessageRow key={m.id} message={m} />)
        )}
      </div>

      {/* Composers */}
      <div className="space-y-4 border-t border-slate-200 p-4">
        {detail.canSend ? (
          <>
            {/* Customer-visible reply */}
            <div className="rounded-bmpl-lg border border-slate-200 p-3">
              <div className="mb-2 flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-belize-blue" aria-hidden />
                <span className="text-sm font-semibold text-belize-navy">Reply to customer</span>
                <Badge tone="info">Visible to customer</Badge>
              </div>
              <Textarea
                rows={3}
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                placeholder="Write a reply the customer will see…"
                aria-label="Reply to customer"
              />
              <div className="mt-2 flex justify-end">
                <Button size="sm" disabled={sendingReply || !reply.trim()} onClick={() => void submitReply()}>
                  {sendingReply ? (
                    <>
                      <Spinner className="h-4 w-4" /> Sending…
                    </>
                  ) : (
                    'Send reply'
                  )}
                </Button>
              </div>
            </div>

            {/* Internal note */}
            <div className="rounded-bmpl-lg border border-amber-300 bg-amber-50 p-3">
              <div className="mb-2 flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden />
                <span className="text-sm font-semibold text-amber-800">Add internal note</span>
                <Badge tone="warning">Staff only — never shown to customer</Badge>
              </div>
              <Textarea
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Add a staff-only internal note…"
                aria-label="Add internal note (staff only)"
                className="bg-white"
              />
              <div className="mt-2 flex justify-end">
                <Button size="sm" variant="outline" disabled={sendingNote || !note.trim()} onClick={() => void submitNote()}>
                  {sendingNote ? (
                    <>
                      <Spinner className="h-4 w-4" /> Saving…
                    </>
                  ) : (
                    'Add note'
                  )}
                </Button>
              </div>
            </div>
          </>
        ) : (
          <Alert tone="neutral">
            {canJoin
              ? 'Join this conversation to reply to the customer or add internal notes.'
              : 'You cannot send messages in this conversation.'}
          </Alert>
        )}
      </div>
    </div>
  );
}

function MessageRow({ message }: { message: SupportMessage }) {
  if (message.type === 'SYSTEM') {
    return (
      <div className="flex justify-center">
        <p className="rounded-full bg-slate-100 px-3 py-1 text-center text-xs text-[color:var(--bmpl-oncolor-light-text-muted)]">
          {message.deleted ? 'Message removed' : message.body}
        </p>
      </div>
    );
  }

  const isNote = message.type === 'INTERNAL_NOTE';

  return (
    <div className={message.isMine ? 'flex flex-col items-end' : 'flex flex-col items-start'}>
      <div
        className={`max-w-[85%] rounded-bmpl-lg border px-3.5 py-2.5 ${
          isNote
            ? 'border-amber-300 bg-amber-50'
            : message.isMine
              ? 'border-blue-300 bg-blue-50'
              : 'border-slate-200 bg-white'
        }`}
      >
        <div className="mb-1 flex flex-wrap items-center gap-2">
          {isNote && <Badge tone="warning">Internal note — staff only</Badge>}
          <span className="text-xs font-semibold text-belize-navy">{message.senderName ?? 'Unknown'}</span>
          <span className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{relativeTime(message.createdAt)}</span>
        </div>
        {message.deleted ? (
          <p className="text-sm italic text-[color:var(--bmpl-text-muted-strong)]">This message was removed.</p>
        ) : (
          // Plain text only — rendered as React text, never as HTML.
          <p className={`whitespace-pre-wrap break-words text-sm ${isNote ? 'text-amber-900' : 'text-belize-navy'}`}>
            {message.body}
          </p>
        )}
        {!message.deleted && message.attachments.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            {message.attachments.map((a) => (
              <AttachmentChip key={a.id} attachment={a} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * ATT-1 (god's dispatch, conv-ac77e8): `ready` used to require `CLEAN` or
 * `PASSED` -- nothing ever writes `scanStatus` (no scan worker exists) and
 * `PASSED` isn't even in the enum (`ATTACHMENT_SCAN_STATUSES`,
 * packages/shared/src/messaging.ts), so `ready` could never be true and
 * every support attachment, image or not, fell to the `<span>` with no
 * `href` below -- staff could never open or view anything a customer sent.
 * Mirrors the customer-facing gate exactly (`AttachmentView`,
 * apps/web/app/dashboard/messages/page.tsx): only `FLAGGED` blocks viewing.
 * `PENDING` is cosmetic only (a "scanning" label on the non-image chip),
 * same as the customer side -- support staff are strictly more privileged
 * than the conversation's own participants, who already see this object
 * over the same signed URL the instant it's PENDING.
 */
function AttachmentChip({ attachment }: { attachment: SupportAttachment }) {
  const isImage = attachment.mimeType.startsWith('image/');
  const pending = attachment.scanStatus === 'PENDING';
  const flagged = attachment.scanStatus === 'FLAGGED';

  if (flagged) {
    return (
      <span
        className="inline-flex items-center gap-1.5 rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700"
        title={`Scan status: ${attachment.scanStatus}`}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5 shrink-0" aria-hidden>
          <path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
        </svg>
        {attachment.fileName} · unavailable
      </span>
    );
  }

  if (isImage) {
    return (
      <a
        href={attachment.url}
        target="_blank"
        rel="noopener noreferrer"
        className="block overflow-hidden rounded-bmpl-md border border-slate-200"
        title={attachment.fileName}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={attachment.url} alt={attachment.fileName} className="h-20 w-20 object-cover" />
      </a>
    );
  }

  return (
    <a
      href={attachment.url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs text-belize-navy transition hover:border-belize-blue hover:bg-belize-blue/5"
      title={`Scan status: ${attachment.scanStatus}`}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 text-[color:var(--bmpl-text-muted-strong)]" aria-hidden>
        <path d="M14 3v5h5M8 3h6l5 5v11a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" />
      </svg>
      <span className="max-w-[10rem] truncate">{attachment.fileName}</span>
      <span className="text-[color:var(--bmpl-text-muted-strong)]">{pending ? 'scanning' : formatBytes(attachment.fileSizeBytes)}</span>
    </a>
  );
}
