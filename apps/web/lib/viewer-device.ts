import { headers } from 'next/headers';
import type { PromotionPlacementType } from '@bmpl/shared';

/**
 * Which kind of device a promotion should be served to. An admin can pin a placement
 * to MOBILE or DESKTOP (apps/admin placements, `PromotionPlacement.device`); the API
 * only applies that filter when the caller says which device it is asking for
 * (`GET /marketing/placements/:placement?device=`). Nothing on the web ever said, so
 * every pin was ignored and every viewer got every promotion.
 *
 * Detection is server-side, from the request's User-Agent, on the server-rendered
 * promo surfaces. A viewport check in the browser would render the wrong promotion
 * first and swap it afterwards.
 */
export type ViewerDevice = 'MOBILE' | 'DESKTOP';

/**
 * `undefined` means "could not tell" (no User-Agent header): the API then applies no
 * device filter, exactly as it did before, rather than guessing a device for the viewer.
 * Tablets are DESKTOP: they get the full-width layout, not the phone one.
 */
export function deviceFromUserAgent(userAgent: string | null | undefined): ViewerDevice | undefined {
  const ua = (userAgent ?? '').trim();
  if (!ua) return undefined;
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua)) return 'DESKTOP';
  // Android phones say "Mobile"; Android tablets do not.
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'MOBILE' : 'DESKTOP';
  if (/iPhone|iPod|Windows Phone|IEMobile|BlackBerry|Opera Mini|Mobi/i.test(ua)) return 'MOBILE';
  return 'DESKTOP';
}

/** The device of the request being server-rendered right now. */
export function currentViewerDevice(): ViewerDevice | undefined {
  return deviceFromUserAgent(headers().get('user-agent'));
}

/** `/marketing/placements/:placement` with the viewer's category and device applied. */
export function placementPath(
  placement: PromotionPlacementType | string,
  opts: { categoryId?: string; device?: ViewerDevice } = {},
): string {
  const q = new URLSearchParams();
  if (opts.categoryId) q.set('categoryId', opts.categoryId);
  if (opts.device) q.set('device', opts.device);
  const qs = q.toString();
  return `/marketing/placements/${placement}${qs ? `?${qs}` : ''}`;
}

/** `/marketing/homepage` (all five homepage placements in one call) with the viewer's device applied. */
export function homepagePath(device?: ViewerDevice): string {
  return device ? `/marketing/homepage?device=${device}` : '/marketing/homepage';
}
