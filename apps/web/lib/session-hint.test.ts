// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { hasSessionHint } from './session-hint';

afterEach(() => {
  document.cookie = 'bml_hint=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  document.cookie = 'other=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
});

describe('hasSessionHint', () => {
  it('is false with no cookies at all', () => {
    expect(hasSessionHint()).toBe(false);
  });

  it('is false when other cookies exist but not bml_hint', () => {
    document.cookie = 'other=1';
    expect(hasSessionHint()).toBe(false);
  });

  it('is true once bml_hint is present, alongside other cookies', () => {
    document.cookie = 'other=1';
    document.cookie = 'bml_hint=1';
    expect(hasSessionHint()).toBe(true);
  });

  it('matches by cookie name only, not a specific value', () => {
    // The API issues a fixed literal, but the reader should not hard-code it —
    // presence is the whole signal, by design (a varying value would itself
    // be the timing signal the cookie must never carry).
    document.cookie = 'bml_hint=anything';
    expect(hasSessionHint()).toBe(true);
  });
});
