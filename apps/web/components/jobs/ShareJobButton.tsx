'use client';

import { useState } from 'react';
import { Button } from '../ui';

/**
 * Shares the job's public URL: the device share sheet where the browser has one,
 * otherwise copies the link. The link is the page URL, nothing else is sent.
 */
export function ShareJobButton({ title, className = '' }: { title: string; className?: string }) {
  const [note, setNote] = useState<string | null>(null);

  async function share() {
    const url = window.location.href;
    try {
      if (typeof navigator.share === 'function') {
        await navigator.share({ title, url });
        return;
      }
      await navigator.clipboard.writeText(url);
      setNote('Link copied');
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return; // user closed the share sheet
      setNote('Could not copy — copy the address from your browser bar.');
    }
  }

  return (
    <div className={className}>
      <Button type="button" variant="ghost" className="w-full justify-center" onClick={share}>
        Share this job
      </Button>
      {note && (
        <p role="status" className="mt-1 text-center text-xs text-slate-600">
          {note}
        </p>
      )}
    </div>
  );
}
