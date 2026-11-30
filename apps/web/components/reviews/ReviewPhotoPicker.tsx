'use client';

import { MAX_REVIEW_PHOTOS, REVIEW_PHOTO_ACCEPT, type ReviewPhoto } from '../../lib/review-photos';
import { Spinner } from '../ui';

interface Props {
  photos: ReviewPhoto[];
  slotsLeft: number;
  disabled?: boolean;
  previewOf: (id: string) => string | null;
  onAdd: (files: File[]) => void;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}

/**
 * Photos for a review being written. Every photo shows its real state —
 * uploading, uploaded, or failed with the reason the server gave — and can be
 * removed (or retried) before the review is submitted. No percentage is shown:
 * the browser does not report upload bytes through fetch, and an invented bar
 * would be worse than saying "Uploading…".
 */
export function ReviewPhotoPicker({ photos, slotsLeft, disabled, previewOf, onAdd, onRemove, onRetry }: Props) {
  return (
    <div>
      <span className="bmpl-label">Photos</span>
      <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">
        Optional. Up to {MAX_REVIEW_PHOTOS} photos.
      </p>

      {photos.length > 0 && (
        <ul className="mt-2 space-y-2">
          {photos.map((p) => {
            const src = previewOf(p.id);
            return (
              <li
                key={p.id}
                className="flex items-start gap-3 rounded-bmpl-md border border-[color:var(--bmpl-border)] p-2"
              >
                {src ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={src} alt="" className="h-14 w-14 shrink-0 rounded-bmpl-md object-cover" />
                ) : (
                  <div className="h-14 w-14 shrink-0 rounded-bmpl-md bg-slate-100" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-[color:var(--bmpl-text)]">{p.name}</p>
                  {p.state === 'uploading' && (
                    <p className="mt-0.5 flex items-center gap-1.5 text-xs text-[color:var(--bmpl-text-muted-strong)]" role="status">
                      <Spinner className="h-3 w-3" /> Uploading…
                    </p>
                  )}
                  {p.state === 'done' && (
                    <p className="mt-0.5 text-xs font-semibold text-[color:var(--bmpl-link)]">Uploaded</p>
                  )}
                  {p.state === 'failed' && (
                    <p className="mt-0.5 break-words text-xs text-[color:var(--bmpl-text)]" role="alert">
                      {p.error}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 gap-1">
                  {p.state === 'failed' && (
                    <button
                      type="button"
                      onClick={() => onRetry(p.id)}
                      className="min-h-[44px] rounded-bmpl-md px-3 text-sm font-semibold text-[color:var(--bmpl-link)]"
                    >
                      Retry
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onRemove(p.id)}
                    disabled={disabled}
                    aria-label={`Remove ${p.name}`}
                    className="min-h-[44px] rounded-bmpl-md px-3 text-sm font-semibold text-[color:var(--bmpl-text)] disabled:opacity-50"
                  >
                    Remove
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {slotsLeft > 0 && (
        <label className="mt-2 inline-flex min-h-[44px] cursor-pointer items-center rounded-bmpl-md border border-[color:var(--bmpl-border)] px-3 text-sm font-semibold text-[color:var(--bmpl-text)]">
          {photos.length === 0 ? 'Add photos' : 'Add more photos'}
          <input
            type="file"
            accept={REVIEW_PHOTO_ACCEPT}
            multiple
            className="hidden"
            disabled={disabled}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (files.length > 0) onAdd(files);
            }}
          />
        </label>
      )}
    </div>
  );
}
