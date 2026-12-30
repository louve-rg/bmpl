import type { ShipmentView } from '../../lib/shipping';

/**
 * Whether the courier's collection FROM the sender was checked against the
 * pickup code (MDF-1837's per-leg `pickupVerification`). The pickup code card
 * disappears once it is used, and leg status cannot tell a checked collection
 * from an unchecked one.
 *
 * Renders nothing when the field is absent (web and API deploy separately) or
 * null (the sender hands nothing over on that leg).
 */
export function PickupVerification({ shipment }: { shipment: ShipmentView }) {
  const leg = shipment.legs.find((l) => l.pickupVerification);
  const check = leg?.pickupVerification;
  if (!leg || !check || (check.status === 'PENDING' && leg.status === 'CANCELLED')) return null;

  const collected = leg.status === 'IN_PROGRESS' || leg.status === 'COMPLETED';
  const message = {
    VERIFIED: 'Collection verified: the courier gave your pickup code.',
    OVERRIDDEN: 'Collection confirmed by BML staff, without the pickup code.',
    FAILED: 'Collection could not be verified. Please contact support.',
    PENDING: collected ? 'Collected, but no pickup code was checked.' : 'Not verified yet.',
  }[check.status];

  return (
    <div data-theme="light" className="rounded-bmpl-xl border border-slate-200 bg-white p-4 shadow-bmpl-sm sm:p-5">
      <h2 className="text-sm font-semibold text-slate-900">Collection from you</h2>
      <p className="mt-1 text-sm text-slate-600">{message}</p>
      {check.verifiedAt && (
        <p className="mt-1 text-xs text-slate-600">
          <time dateTime={check.verifiedAt}>
            {new Date(check.verifiedAt).toLocaleString('en-BZ', { dateStyle: 'medium', timeStyle: 'short' })}
          </time>
        </p>
      )}
    </div>
  );
}
