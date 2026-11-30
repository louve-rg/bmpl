import { describe, expect, it } from 'vitest';
import { MAX_REVIEW_MEDIA } from '@bmpl/shared';
import {
  MAX_REVIEW_PHOTOS,
  REVIEW_PHOTO_ACCEPT,
  patchPhoto,
  photoSlotsLeft,
  photoSubmitBlock,
  uploadedPhotoKeys,
  type ReviewPhoto,
} from './review-photos';

const photo = (id: string, state: ReviewPhoto['state'], extra: Partial<ReviewPhoto> = {}): ReviewPhoto => ({
  id,
  name: `${id}.jpg`,
  state,
  ...extra,
});

describe('review photos', () => {
  it('takes its cap and accepted types from the shared server constants', () => {
    expect(MAX_REVIEW_PHOTOS).toBe(MAX_REVIEW_MEDIA);
    expect(REVIEW_PHOTO_ACCEPT).toBe('image/jpeg,image/png,image/webp');
  });

  it('counts the slots left and never goes negative', () => {
    expect(photoSlotsLeft([])).toBe(MAX_REVIEW_MEDIA);
    const full = Array.from({ length: MAX_REVIEW_MEDIA + 1 }, (_, i) => photo(String(i), 'done'));
    expect(photoSlotsLeft(full)).toBe(0);
  });

  it('blocks submit while a photo is uploading or failed, with a plain reason', () => {
    expect(photoSubmitBlock([])).toBeNull();
    expect(photoSubmitBlock([photo('a', 'done', { key: 'k' })])).toBeNull();
    expect(photoSubmitBlock([photo('a', 'uploading')])).toMatch(/finish uploading/);
    expect(photoSubmitBlock([photo('a', 'done', { key: 'k' }), photo('b', 'failed', { error: 'x' })])).toMatch(
      /did not upload/,
    );
  });

  it('sends only keys of photos that really uploaded', () => {
    const photos = [
      photo('a', 'done', { key: 'reviews/u/a.jpg' }),
      photo('b', 'failed', { error: 'nope' }),
      photo('c', 'uploading'),
      photo('d', 'done', { key: 'reviews/u/d.png' }),
    ];
    expect(uploadedPhotoKeys(photos)).toEqual(['reviews/u/a.jpg', 'reviews/u/d.png']);
  });

  it('patches one photo without touching the others', () => {
    const before = [photo('a', 'uploading'), photo('b', 'done', { key: 'k' })];
    const after = patchPhoto(before, 'a', { state: 'failed', error: 'The server said no.' });
    expect(after[0]).toMatchObject({ state: 'failed', error: 'The server said no.' });
    expect(after[1]).toBe(before[1]);
  });
});
