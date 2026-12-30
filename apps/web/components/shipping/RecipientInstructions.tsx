'use client';

import { useEffect, useState } from 'react';
import { shippingApi, type RecipientInstructionsResult } from '../../lib/shipping';
import type { ApiError } from '../../lib/api';
import { Alert, Button } from '../ui';

const time = (iso: string) => new Date(iso).toLocaleTimeString('en-BZ', { timeStyle: 'short' });

/**
 * The sender emails the recipient the tracking link and how to get their code
 * (MDF-1837). The response never carries a code, so neither does this card.
 */
export function RecipientInstructions({ reference }: { reference: string }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RecipientInstructionsResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Re-enable the button when the server's cooldown ends.
  useEffect(() => {
    if (!result?.retryAfter) return;
    const wait = new Date(result.retryAfter).getTime() - Date.now();
    if (wait <= 0) return;
    const t = setTimeout(() => setResult(null), wait);
    return () => clearTimeout(t);
  }, [result]);

  async function send() {
    setBusy(true);
    setErr(null);
    setResult(null);
    try {
      setResult(await shippingApi.sendRecipientInstructions(reference));
    } catch (e) {
      setErr((e as ApiError).message ?? 'We could not send that just now.');
    } finally {
      setBusy(false);
    }
  }

  const waiting = result !== null && result.outcome !== 'SEND_FAILED';

  return (
    <div data-theme="light" className="rounded-bmpl-xl border border-slate-200 bg-white p-4 shadow-bmpl-sm sm:p-5">
      <h2 className="text-sm font-semibold text-slate-900">Email your recipient</h2>
      <p className="mt-1 text-sm text-slate-600">
        We send them the tracking link and how to get their code. The email does not contain a code.
      </p>

      {result?.outcome === 'SENT' && (
        <Alert tone="success" className="mt-3">
          Sent to your recipient.
        </Alert>
      )}
      {result?.outcome === 'COOLDOWN' && (
        <Alert tone="info" className="mt-3">
          Already sent recently, so nothing new went out.
          {result.retryAfter && ` You can send again after ${time(result.retryAfter)}.`}
        </Alert>
      )}
      {result?.outcome === 'SEND_FAILED' && (
        <Alert tone="warning" className="mt-3">
          We could not send the email. Try again, or share the tracking link with them yourself.
        </Alert>
      )}
      {err && (
        <Alert tone="warning" className="mt-3">
          {err}
        </Alert>
      )}

      <Button variant="outline" className="mt-3 min-h-[44px] w-full sm:w-auto" disabled={busy || waiting} onClick={() => void send()}>
        {busy ? 'Sending…' : 'Send instructions'}
      </Button>
    </div>
  );
}
