'use client';

import { Check, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { COMPARE_EVENT, readCompare, toggleSlug, writeCompare } from '../../lib/property-compare';

/** Adds/removes a listing from the browser's comparison set (max 4). */
export function CompareButton({ slug, className = '' }: { slug: string; className?: string }) {
  const [on, setOn] = useState(false);
  const [full, setFull] = useState(false);

  useEffect(() => {
    const sync = () => setOn(readCompare().includes(slug));
    sync();
    window.addEventListener(COMPARE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(COMPARE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, [slug]);

  function click() {
    const r = toggleSlug(readCompare(), slug);
    setFull(r.full);
    if (!r.full) writeCompare(r.list);
  }

  return (
    <div className={className}>
      <button
        type="button"
        onClick={click}
        aria-pressed={on}
        className={`inline-flex items-center gap-1 rounded-bmpl-md border px-2.5 py-1 text-xs font-medium transition ${
          on
            ? 'border-belize-blue bg-belize-blue text-white'
            : 'border-slate-300 bg-white text-slate-700 hover:border-belize-light/60'
        }`}
      >
        {on ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Plus className="h-3.5 w-3.5" aria-hidden />}
        {on ? 'Comparing' : 'Compare'}
      </button>
      {full && (
        <p className="mt-1 text-xs text-amber-700" role="status">
          You can compare up to 4 properties. Remove one first.
        </p>
      )}
    </div>
  );
}
