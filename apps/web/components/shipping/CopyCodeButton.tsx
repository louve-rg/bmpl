'use client';

import { useState } from 'react';
import { Button } from '../ui';

/**
 * MDF-1840 (workstream D-web): a small "Copy" control for a verification
 * code shown on screen so the sender can hand it over without retyping it —
 * the sender's own pickup code (`ShipmentJourney`) and the recipient's
 * collection code as the sender sees it (`SenderCollectionCode`) both need
 * the exact same affordance. Mirrors `ShareTrackingLink`'s own copy/"Copied"
 * pattern (same clipboard call, same 2-second reset, same silent fallback
 * when the clipboard API is blocked) rather than inventing a second one —
 * the code stays visible and selectable either way, so a blocked clipboard
 * never leaves the sender with no way to get it.
 */
export function CopyCodeButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Button variant="ghost" size="sm" onClick={() => void copy()} className="mt-2">
      {copied ? 'Copied' : 'Copy code'}
    </Button>
  );
}
