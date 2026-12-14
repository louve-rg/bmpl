export * from './roles';
export * from './districts';
export * from './geo';
export * from './permissions';
export * from './audit';
export * from './notifications';
export * from './notification-links';
export * from './wallet';
export * from './user';
export * from './avatar';
export * from './storage';
export * from './marketplace';
export * from './payments';
export * from './settlement';
export * from './reviews';
export * from './driver';
export * from './passenger';
export * from './dispatch';
export * from './delivery-stage-display';
export * from './shipping-provider-status';
export * from './shipping';
export * from './service-schedule';
export * from './belize-time';
export * from './hub-hours';
export * from './availability-windows';
export * from './shipment-eta';
export * from './route-planner';
export * from './dispatch-ranking';
export * from './driver-queue';
export * from './service-coverage';
export * from './driver-job';
export * from './driver-leg-actions';
export * from './route-optimizer';
export * from './delivery-progress';
export * from './messaging';
export * from './engagement';
export * from './discovery';
export * from './analytics';
export * from './ops';
export * from './jobs';
export * from './job-display';
export * from './job-apply';
export * from './money-display';
export * from './money-input';
export * from './realestate';
export * from './marketing';
export * from './slug';
export * from './units';

/** Shared, framework-agnostic branding tokens (mirrored in the UI package). */
export const BRAND = {
  name: 'Belize Marketplace & Logistics',
  shortName: 'Belize Marketplace',
  tagline: 'Your Complete Commerce Solution',
  colors: {
    blue: '#1e40af',
    deep: '#1e3a8a',
    card: '#3b82f6',
    light: '#60a5fa',
    accent: '#0ea5e9',
    navy: '#0f172a',
  },
} as const;
export * from './area-units';
export * from './role-sections';
export * from './pricing';
export * from './property-display';
