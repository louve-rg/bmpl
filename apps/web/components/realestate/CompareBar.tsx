'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { COMPARE_EVENT, readCompare, writeCompare } from '../../lib/property-compare';

/** Sticky bar shown while at least one property is selected for comparison. */
export function CompareBar() {
  const [slugs, setSlugs] = useState<string[]>([]);
  useEffect(() => {
    const sync = () => setSlugs(readCompare());
    sync();
    window.addEventListener(COMPARE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(COMPARE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  if (slugs.length === 0) return null;
  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200 bg-white p-3 shadow-bmpl-md">
      <div className="container-bmpl flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="text-slate-700">{slugs.length} selected to compare (max 4)</span>
        <span className="flex items-center gap-3">
          <button type="button" onClick={() => writeCompare([])} className="text-slate-500 hover:underline">
            Clear
          </button>
          {slugs.length >= 2 ? (
            <Link
              href={`/properties/compare?slugs=${slugs.map(encodeURIComponent).join(',')}`}
              className="rounded-bmpl-md bg-belize-blue px-3 py-1.5 font-semibold text-white"
            >
              Compare {slugs.length}
            </Link>
          ) : (
            <span className="text-slate-500">Select at least 2</span>
          )}
        </span>
      </div>
    </div>
  );
}
