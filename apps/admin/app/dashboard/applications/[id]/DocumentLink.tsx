'use client';

import { useState } from 'react';
import { api, type ApiError } from '../../../../lib/api';

/**
 * Fetches a short-lived signed URL on demand and opens it. Documents are never
 * public — the URL is minted per click and expires quickly (rules #5/#6).
 *
 * `canRead` is the caller's own documents.read grant (apps/admin/.../page.tsx
 * reads it off the same /me call it already makes for role_applications.review
 * — no extra request). Without it the link is absent, not disabled: the
 * previous version rendered unconditionally and relied entirely on the API's
 * 403. A 403 that DOES still happen (stale permission cache, a per-document
 * rule) is shown as a message rather than failing silently — the original
 * had no catch at all, so a refusal looked identical to nothing happening.
 */
export function DocumentLink({ documentId, label, canRead }: { documentId: string; label: string; canRead: boolean }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  if (!canRead) return null;

  async function open() {
    setBusy(true);
    setErr(null);
    try {
      const { url } = await api.get<{ url: string }>(`/admin/documents/${documentId}/url`);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not open this document.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1">
      {/* data-theme="light" resets the adaptive-token scope for this button:
          it's a literal, always-opaque bg-white, but AdminShell's ambient
          [data-theme="glass"] scope would otherwise leave the busy-state
          "opening..." text reading the glass value on this white background. */}
      <button
        onClick={open}
        disabled={busy}
        data-theme="light"
        className="flex items-center gap-2 rounded-bmpl-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-belize-blue transition hover:border-belize-light hover:bg-belize-blue/5 disabled:opacity-60"
      >
        📎 {label} {busy && <span className="text-xs text-[color:var(--bmpl-text-muted-strong)]">opening…</span>}
      </button>
      {err && <p className="text-xs font-medium text-amber-800">{err}</p>}
    </div>
  );
}
