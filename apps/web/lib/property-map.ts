import type { PropertyLocation } from './realestate';

/** ~1.1 km grid. The public map never shows a finer position than this. */
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Point for the public property map, or null when there is nothing to show.
 * Privacy: the position is ALWAYS rounded to two decimals here, even if the API
 * (EXACT_ADDRESS visibility) sent finer coordinates — erring toward approximate is
 * the safe direction. Districts-only / locality-only listings carry no coordinates
 * and get no map.
 */
export function approximateMapPoint(location: PropertyLocation | null | undefined) {
  if (!location) return null;
  const { latitude, longitude } = location;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { latitude: round2(latitude), longitude: round2(longitude), label: 'Approximate area' };
}

/**
 * Embeddable URL for a listing video, only for hosts we know how to embed safely
 * (YouTube, Vimeo). Anything else returns null and the page shows an outbound link.
 */
export function videoEmbedUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.replace(/^www\./, '');
  let id: string | null = null;
  if (host === 'youtu.be') id = u.pathname.slice(1);
  else if (host === 'youtube.com' || host === 'm.youtube.com') {
    id = u.pathname === '/watch' ? u.searchParams.get('v') : (/^\/(embed|shorts)\/([\w-]{6,})/.exec(u.pathname)?.[2] ?? null);
  } else if (host === 'vimeo.com') {
    const m = /^\/(\d+)/.exec(u.pathname);
    return m ? `https://player.vimeo.com/video/${m[1]}` : null;
  }
  return id && /^[\w-]{6,}$/.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
}
