import { MAX_REVIEW_MEDIA, PRODUCT_IMAGE_MIME_ALLOWLIST } from '@bmpl/shared';

/**
 * Pure state rules for the photos on a review being written. No React, no
 * network: the picker hook (components/reviews/useReviewPhotos.ts) owns the
 * uploads and calls these to decide what the form may do.
 *
 * Limits are the server's own, imported — never restated here. Type and size
 * are NOT pre-checked: the API sniffs the real type from the bytes and states
 * its own refusal, which is shown as-is (never rewritten into a different
 * limit than the one the server enforces).
 */
export type ReviewPhotoState = 'uploading' | 'done' | 'failed';

export interface ReviewPhoto {
  id: string;
  name: string;
  state: ReviewPhotoState;
  /** Storage key the server returned; present once state === 'done'. */
  key?: string;
  /** The server's (or the network's) own words for why this photo failed. */
  error?: string;
}

export const MAX_REVIEW_PHOTOS = MAX_REVIEW_MEDIA;

/** The `accept` attribute: exactly the types the API allow-lists for review photos. */
export const REVIEW_PHOTO_ACCEPT = PRODUCT_IMAGE_MIME_ALLOWLIST.join(',');

/** How many more photos can still be added. */
export const photoSlotsLeft = (photos: ReviewPhoto[]): number =>
  Math.max(0, MAX_REVIEW_PHOTOS - photos.length);

/**
 * Why the review cannot be submitted yet because of its photos, or null when it
 * can. The text and rating the buyer typed are never touched by this.
 */
export function photoSubmitBlock(photos: ReviewPhoto[]): string | null {
  if (photos.some((p) => p.state === 'uploading')) return 'Wait for your photos to finish uploading.';
  if (photos.some((p) => p.state === 'failed')) {
    return 'A photo did not upload. Retry it or remove it to submit your review.';
  }
  return null;
}

/** Keys to send as `mediaKeys` — only photos that really reached storage. */
export const uploadedPhotoKeys = (photos: ReviewPhoto[]): string[] =>
  photos.flatMap((p) => (p.state === 'done' && p.key ? [p.key] : []));

/** Immutable update of one photo. */
export const patchPhoto = (photos: ReviewPhoto[], id: string, patch: Partial<ReviewPhoto>): ReviewPhoto[] =>
  photos.map((p) => (p.id === id ? { ...p, ...patch } : p));
