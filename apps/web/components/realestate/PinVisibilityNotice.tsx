import { type LocationVisibility } from '@bmpl/shared';
import { Alert, Button } from '../ui';

/** The visibility tiers on which the API (`publicLocation()`) sends coordinates to the
 *  public page. The page then rounds every point to a ~1 km grid, so the exact pin never
 *  reaches a visitor on any tier. The other two tiers never carry a coordinate. */
export function showsMapPin(v: LocationVisibility): boolean {
  return v === 'APPROXIMATE_MAP' || v === 'EXACT_ADDRESS';
}

const HIDDEN_BY: Partial<Record<LocationVisibility, string>> = {
  DISTRICT_ONLY: 'only the district',
  LOCALITY_ONLY: 'only the locality and district',
};

/** What the owner is asked before a hidden pin becomes a public map. Shared by the form and the live listing page. */
export function widenDescription(visibility: LocationVisibility): string {
  return `Once this listing is approved, everyone will be able to see a map of the area around your pin (about 1 km, never the exact pin)${visibility === 'EXACT_ADDRESS' ? ' and the general address you typed' : ''}. You can switch back to a more private setting at any time.`;
}

/**
 * Shown when a listing has a pin but its visibility setting means the pin will
 * never reach a visitor. Nothing is changed until the owner presses a button;
 * it renders nothing when there is no pin or the pin is already visible.
 */
export function PinVisibilityNotice({
  hasPin,
  visibility,
  onChoose,
  busy = false,
  live = false,
}: {
  hasPin: boolean;
  visibility: LocationVisibility;
  onChoose: (v: LocationVisibility) => void;
  busy?: boolean;
  /** The listing is public now and the buttons save: say what that does to it (MDF-1834). */
  live?: boolean;
}) {
  if (!hasPin || showsMapPin(visibility)) return null;
  return (
    <Alert tone="warning" title="Your pin will not be shown on the public map" className="space-y-2">
      <p data-testid="pin-hidden-notice">
        Location visibility is set so visitors see {HIDDEN_BY[visibility]}. The pin you dropped stays private and
        the listing shows no map. Choose a map setting to publish it.
      </p>
      {live && (
        <p data-testid="pin-live-next">
          This listing is live, so you will be asked to confirm twice. Then the change is saved, an administrator reviews
          the listing again, and it is off the public site until approved.
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onChoose('APPROXIMATE_MAP')}>
          Show an approximate map
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onChoose('EXACT_ADDRESS')}>
          Show the map and general address
        </Button>
      </div>
      <p className="text-xs">
        Either way visitors see a map of the area (about 1 km), never your exact pin. The second option also publishes the general address you type.
      </p>
    </Alert>
  );
}
