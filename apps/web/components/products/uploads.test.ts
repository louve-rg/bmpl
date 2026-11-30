import { describe, expect, it } from 'vitest';
import { MAX_PRODUCT_IMAGE_BYTES, PRODUCT_IMAGE_MIME_ALLOWLIST } from '@bmpl/shared';
import {
  ALLOWED_IMAGE_TYPES_LABEL,
  HARD_LIMIT_BYTES,
  IMAGE_TOO_LARGE_MESSAGE,
  IMAGE_TYPE_UNSUPPORTED_MESSAGE,
  formatMegabytes,
  uploadErrorMessage,
} from './uploads';

describe('upload error wording', () => {
  it('states exactly the limit the client enforces, read from its constant', () => {
    const stated = /under (\d+(?:\.\d)?) MB/.exec(IMAGE_TOO_LARGE_MESSAGE)?.[1];
    expect(Number(stated) * 1024 * 1024).toBe(HARD_LIMIT_BYTES);
  });

  it('never promises a size the server would refuse', () => {
    expect(HARD_LIMIT_BYTES).toBeLessThanOrEqual(MAX_PRODUCT_IMAGE_BYTES);
  });

  it('a 413 and a client-side refusal use the same sentence', () => {
    expect(uploadErrorMessage({ status: 413, message: 'x' })).toBe(IMAGE_TOO_LARGE_MESSAGE);
    expect(uploadErrorMessage({ status: 400, message: 'A photo exceeds the maximum allowed size.' })).toBe(
      IMAGE_TOO_LARGE_MESSAGE,
    );
  });

  it('names exactly the types the server allow-lists', () => {
    expect(ALLOWED_IMAGE_TYPES_LABEL).toBe('JPEG, PNG, or WebP');
    expect(PRODUCT_IMAGE_MIME_ALLOWLIST.length).toBe(3);
    expect(uploadErrorMessage({ status: 415, message: 'x' })).toBe(IMAGE_TYPE_UNSUPPORTED_MESSAGE);
  });

  it('formats sizes for people, not as byte counts', () => {
    expect(formatMegabytes(4 * 1024 * 1024)).toBe('4 MB');
    expect(formatMegabytes(3.5 * 1024 * 1024)).toBe('3.5 MB');
    expect(formatMegabytes(MAX_PRODUCT_IMAGE_BYTES)).toBe('8 MB');
  });
});
