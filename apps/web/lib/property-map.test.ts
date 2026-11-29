import { describe, it, expect } from 'vitest';
import { approximateMapPoint, videoEmbedUrl } from './property-map';

describe('approximateMapPoint', () => {
  it('rounds even exact coordinates to two decimals', () => {
    const p = approximateMapPoint({ visibility: 'EXACT_ADDRESS', district: 'BELIZE', latitude: 17.495678, longitude: -88.187654 });
    expect(p).toMatchObject({ latitude: 17.5, longitude: -88.19 });
  });
  it('returns null without coordinates', () => {
    expect(approximateMapPoint({ visibility: 'DISTRICT_ONLY', district: 'BELIZE' })).toBeNull();
    expect(approximateMapPoint(null)).toBeNull();
  });
});

describe('videoEmbedUrl', () => {
  it('embeds YouTube and Vimeo only', () => {
    expect(videoEmbedUrl('https://www.youtube.com/watch?v=abcdefghijk')).toBe('https://www.youtube-nocookie.com/embed/abcdefghijk');
    expect(videoEmbedUrl('https://youtu.be/abcdefghijk')).toBe('https://www.youtube-nocookie.com/embed/abcdefghijk');
    expect(videoEmbedUrl('https://vimeo.com/123456')).toBe('https://player.vimeo.com/video/123456');
  });
  it('refuses other hosts, http and junk', () => {
    expect(videoEmbedUrl('https://evil.example/watch?v=abcdefghijk')).toBeNull();
    expect(videoEmbedUrl('http://youtu.be/abcdefghijk')).toBeNull();
    expect(videoEmbedUrl('not a url')).toBeNull();
    expect(videoEmbedUrl(null)).toBeNull();
  });
});
