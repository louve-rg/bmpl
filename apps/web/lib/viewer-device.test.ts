import { describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ headers: () => new Headers() }));

import { deviceFromUserAgent, homepagePath, placementPath } from './viewer-device';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID_PHONE =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const ANDROID_TABLET =
  'Mozilla/5.0 (Linux; Android 14; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const WINDOWS_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const MAC_SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

describe('deviceFromUserAgent', () => {
  it('phones are MOBILE', () => {
    expect(deviceFromUserAgent(IPHONE)).toBe('MOBILE');
    expect(deviceFromUserAgent(ANDROID_PHONE)).toBe('MOBILE');
  });

  it('desktops and tablets are DESKTOP', () => {
    expect(deviceFromUserAgent(WINDOWS_CHROME)).toBe('DESKTOP');
    expect(deviceFromUserAgent(MAC_SAFARI)).toBe('DESKTOP');
    expect(deviceFromUserAgent(IPAD)).toBe('DESKTOP');
    expect(deviceFromUserAgent(ANDROID_TABLET)).toBe('DESKTOP');
  });

  it('says nothing when there is no User-Agent, so the API applies no device filter', () => {
    expect(deviceFromUserAgent(null)).toBeUndefined();
    expect(deviceFromUserAgent(undefined)).toBeUndefined();
    expect(deviceFromUserAgent('   ')).toBeUndefined();
  });
});

describe('placementPath', () => {
  it('sends the viewer device so a mobile-only placement is not served to desktop', () => {
    expect(placementPath('MARKETPLACE', { device: 'MOBILE' })).toBe('/marketing/placements/MARKETPLACE?device=MOBILE');
    expect(placementPath('MARKETPLACE', { device: 'DESKTOP' })).toBe('/marketing/placements/MARKETPLACE?device=DESKTOP');
  });

  it('keeps the category and adds the device', () => {
    expect(placementPath('CATEGORY_PAGE', { categoryId: 'cat_1', device: 'MOBILE' })).toBe(
      '/marketing/placements/CATEGORY_PAGE?categoryId=cat_1&device=MOBILE',
    );
  });

  it('adds nothing when the device is unknown', () => {
    expect(placementPath('MARKETPLACE')).toBe('/marketing/placements/MARKETPLACE');
    expect(placementPath('CATEGORY_PAGE', { categoryId: 'a b' })).toBe('/marketing/placements/CATEGORY_PAGE?categoryId=a+b');
  });
});

describe('homepagePath', () => {
  it('sends the viewer device on the single homepage call, or nothing when unknown', () => {
    expect(homepagePath('MOBILE')).toBe('/marketing/homepage?device=MOBILE');
    expect(homepagePath('DESKTOP')).toBe('/marketing/homepage?device=DESKTOP');
    expect(homepagePath()).toBe('/marketing/homepage');
  });
});
