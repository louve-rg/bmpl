import type { ApiClient } from './http';

/**
 * Conversations, over the routes web uses (the API controller is `conversations`):
 * GET /conversations, GET /conversations/unread-count, GET /conversations/:id,
 * POST /conversations/:id/messages, POST /conversations/:id/read.
 * Not here, on purpose: attachments, closing/reopening, starting a support thread.
 */
export interface ConversationSummary {
  id: string;
  subject: string;
  status: string;
  contextLabel: string;
  lastMessage: { preview: string; type: string; createdAt: string } | null;
  lastMessageAt: string | null;
  unreadCount: number;
}

export interface ConversationMessage {
  id: string;
  type: string;
  body: string;
  deleted: boolean;
  senderName: string | null;
  isMine: boolean;
  attachments: unknown[];
  createdAt: string;
}

export interface ConversationThread {
  id: string;
  subject: string;
  status: string;
  canSend: boolean;
  messages: ConversationMessage[];
  /**
   * Present only when older messages remain. OPAQUE: hand it back as `?cursor=` exactly as received, never
   * decode, inspect or build one. Its presence is the only signal that more history exists.
   */
  nextCursor?: string;
}

export function messagingApi(api: Pick<ApiClient, 'get' | 'post'>) {
  const enc = encodeURIComponent;
  return {
    list: () => api.get<ConversationSummary[]>('/conversations'),
    unreadCount: () => api.get<{ count: number }>('/conversations/unread-count'),
    /** Without a cursor: the newest page. With the previous page's `nextCursor`: the page of messages just older than it. */
    thread: (id: string, cursor?: string) =>
      api.get<ConversationThread>(`/conversations/${enc(id)}${cursor ? `?cursor=${enc(cursor)}` : ''}`),
    send: (id: string, body: string) => api.post<ConversationThread>(`/conversations/${enc(id)}/messages`, { body }),
    markRead: (id: string) => api.post<{ ok: boolean }>(`/conversations/${enc(id)}/read`, {}),
  };
}
