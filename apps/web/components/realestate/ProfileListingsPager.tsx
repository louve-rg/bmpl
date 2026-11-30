import Link from 'next/link';
import { profileHref, rangeLabel, type ProfileKind, type ProfileListingsView } from '../../lib/profile-listings';

const LINK =
  'rounded-bmpl-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-[color:var(--bmpl-text)] transition hover:border-belize-light/60';

/** "Showing 51–100 of 130" plus Prev / Next. Renders nothing when the API gave no total. */
export function ProfileListingsPager({
  kind,
  slug,
  view,
}: {
  kind: ProfileKind;
  slug: string;
  view: ProfileListingsView;
}) {
  if (!view.counted) return null;
  const { page, totalPages } = view;
  const label = rangeLabel(view);
  return (
    <div className="mt-6 space-y-3 text-sm">
      {label && <p className="text-[color:var(--bmpl-text-muted)]">{label}</p>}
      {totalPages > 1 && (
        <nav aria-label="Listing pages" className="flex items-center gap-2">
          {page > 1 && (
            <Link href={profileHref(kind, slug, Math.min(page - 1, totalPages))} className={LINK}>
              ← Prev
            </Link>
          )}
          <span className="px-3 py-1.5 text-[color:var(--bmpl-text-muted)]">
            Page {page} of {totalPages}
          </span>
          {page < totalPages && (
            <Link href={profileHref(kind, slug, page + 1)} className={LINK}>
              Next →
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
