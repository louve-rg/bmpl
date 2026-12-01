/**
 * The pre-dispatch stage display rule (BMPL-129) now lives in @bmpl/shared so
 * the web app and the mobile app cannot choose different labels. This module is
 * kept so existing web imports and the web golden test are unchanged.
 */
export { deliveryStatusDisplay } from '@bmpl/shared';
export type { StageAwareDelivery, DeliveryStatusDisplay } from '@bmpl/shared';
