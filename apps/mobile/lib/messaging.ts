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
}

/**
 * GET /conversations/:id returns the first 500 messages, oldest first, with no paging
 * (messaging.service.ts `getConversation`, `take: 500`). A thread that reaches the cap may be
 * missing its newest messages, and the screen says so rather than pretending to be complete.
 */
export const THREAD_FETCH_CAP = 500;

export function messagingApi(api: Pick<ApiClient, 'get' | 'post'>) {
  const enc = encodeURIComponent;
  return {
    list: () => api.get<ConversationSummary[]>('/conversations'),
    unreadCount: () => api.get<{ count: number }>('/conversations/unread-count'),
    thread: (id: string) => api.get<ConversationThread>(`/conversations/${enc(id)}`),
    send: (id: string, body: string) => api.post<ConversationThread>(`/conversations/${enc(id)}/messages`, { body }),
    markRead: (id: string) => api.post<{ ok: boolean }>(`/conversations/${enc(id)}/read`, {}),
  };
}
