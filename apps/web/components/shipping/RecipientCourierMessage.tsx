'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { shippingApi } from '../../lib/shipping';

/**
 * A linked recipient's own entry point into their courier conversation (Edward
 * req 7, option B). Renders only when the API reports an open conversation; a
 * null answer or any failure renders nothing, so no capability-shaped button
 * appears before a driver has accepted. Client gating is UX only — the server
 * authorizes the read against the session user.
 */
export function RecipientCourierMessage({ reference }: { reference: string }) {
  const router = useRouter();
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    let cancelled = false;
    shippingApi
      .incomingCourierConversation(reference)
      .then((r) => {
        if (!cancelled) setConversationId(r.conversationId);
      })
      .catch(() => {
        if (!cancelled) setConversationId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [reference]);

  if (!conversationId) return null;

  // Joining happens on press, not on view. Until the recipient is a participant
  // the driver's messages do not notify them. If joining fails they can still
  // read and reply, so open the conversation anyway.
  async function open() {
    setOpening(true);
    try {
      await shippingApi.openIncomingCourierConversation(reference);
    } catch {
      // fall through to the conversation already found
    }
    router.push(`/dashboard/messages?c=${conversationId}`);
  }

  return (
    <button
      type="button"
      onClick={() => void open()}
      disabled={opening}
      className="inline-flex min-h-[48px] items-center rounded-bmpl-xl border border-slate-200 bg-white px-4 text-sm font-semibold text-belize-blue shadow-bmpl-sm hover:border-belize-blue/40"
    >
      Message your courier
    </button>
  );
}
