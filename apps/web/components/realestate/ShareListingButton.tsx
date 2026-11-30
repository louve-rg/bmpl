'use client';

import { useState } from 'react';
import { Button } from '../ui';

/**
 * Share a listing: the device share sheet where there is one, otherwise a WhatsApp link,
 * a copy-link button and print. Only the public page URL, the title and the already-labelled
 * price (BZ$ / US$, as shown on the page) are shared; nothing about the viewer.
 */
export function ShareListingButton({ title, price, className = '' }: { title: string; price: string; className?: string }) {
  const [note, setNote] = useState<string | null>(null);

  async function nativeShare() {
    try {
      await navigator.share({ title, text: `${title} · ${price}`, url: window.location.href });
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') setNote('Could not open the share sheet.');
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setNote('Link copied');
    } catch {
      setNote('Could not copy. Copy the address from your browser bar.');
    }
  }
  function whatsapp() {
    const text = `${title} · ${price}\n${window.location.href}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
  }

  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  return (
    <div className={className}>
      <p className="bmpl-eyebrow mb-2">Share</p>
      <div className="flex flex-wrap gap-2">
        {canNativeShare && (
          <Button type="button" size="sm" variant="outline" onClick={nativeShare}>
            Share…
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" onClick={whatsapp}>
          WhatsApp
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={copy}>
          Copy link
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => window.print()}>
          Print
        </Button>
      </div>
      {note && (
        <p role="status" className="mt-1 text-xs text-[color:var(--bmpl-text-muted-strong)]">
          {note}
        </p>
      )}
    </div>
  );
}
