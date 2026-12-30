import { describe, expect, it } from 'vitest';
import { showsOwnHandoffCode } from '@bmpl/shared';
import { pickupPhotoSection, reportIssueState } from './driver-shipping-job';

describe('pickupPhotoSection', () => {
  it('shows nothing before the driver has accepted — nothing to photograph at a door you have not committed to', () => {
    // Post-SHIP-B wire shape: addressUnlocked is already true from offer time; contactUnlocked is the real gate.
    expect(pickupPhotoSection({ addressUnlocked: true, contactUnlocked: false }, true)).toEqual({
      showExisting: false,
      showAdd: false,
    });
    // Even with a photo already attached (shouldn't happen pre-accept, but the gate must still hold).
    expect(
      pickupPhotoSection({ addressUnlocked: true, contactUnlocked: false, pickupPhotoUrls: ['x'] }, true),
    ).toEqual({ showExisting: false, showAdd: false });
  });

  it('offers "add", with nothing existing to show, once accepted with no photo attached yet, while the leg still has a next action', () => {
    expect(pickupPhotoSection({ addressUnlocked: true, contactUnlocked: true }, true)).toEqual({
      showExisting: false,
      showAdd: true,
    });
    expect(
      pickupPhotoSection({ addressUnlocked: true, contactUnlocked: true, pickupPhotoUrls: [] }, true),
    ).toEqual({ showExisting: false, showAdd: true });
  });

  it('falls back to addressUnlocked when contactUnlocked is absent — an api deploy older than SHIP-B', () => {
    expect(pickupPhotoSection({ addressUnlocked: false }, true)).toEqual({
      showExisting: false,
      showAdd: false,
    });
    expect(pickupPhotoSection({ addressUnlocked: true }, true)).toEqual({
      showExisting: false,
      showAdd: true,
    });
  });

  it('hides "add" once the leg has no next action (COMPLETED/CANCELLED/EXCEPTION) and nothing was ever attached', () => {
    expect(pickupPhotoSection({ addressUnlocked: true, contactUnlocked: true }, false)).toEqual({
      showExisting: false,
      showAdd: false,
    });
  });

  /**
   * MDF-55 follow-up: `confirmPickupPhoto` now merges rather than replaces,
   * so a leg that already has a photo attached (from an earlier session,
   * possibly a different device) must still offer "add" while it can still
   * act — this is the exact bug this card exists to fix. Hiding "add" here
   * is the regression; the old test asserted the opposite on purpose.
   */
  it('shows the existing photo AND still offers "add" once one is attached, while the leg can still act', () => {
    expect(
      pickupPhotoSection(
        { addressUnlocked: true, contactUnlocked: true, pickupPhotoUrls: ['https://example.com/a.jpg'] },
        true,
      ),
    ).toEqual({ showExisting: true, showAdd: true });
  });

  it('shows the existing photo but no longer offers "add" once the leg has finished', () => {
    expect(
      pickupPhotoSection(
        { addressUnlocked: true, contactUnlocked: true, pickupPhotoUrls: ['https://example.com/a.jpg'] },
        false,
      ),
    ).toEqual({ showExisting: true, showAdd: false });
  });

  it('does not throw when pickupPhotoUrls is absent entirely — a real missing wire field, not an in-memory undefined', () => {
    const raw = JSON.parse(JSON.stringify({ addressUnlocked: true, contactUnlocked: true })) as {
      addressUnlocked: boolean;
      contactUnlocked?: boolean;
      pickupPhotoUrls?: string[];
    };
    expect(() => pickupPhotoSection(raw, true)).not.toThrow();
    expect(pickupPhotoSection(raw, true)).toEqual({ showExisting: false, showAdd: true });
  });
});

describe('reportIssueState', () => {
  it('is available once the driver has accepted — DRIVER_ACCEPTED (a failed collection), PICKUP_CONFIRMED, IN_TRANSIT, ARRIVING', () => {
    expect(reportIssueState('DRIVER_ACCEPTED', false)).toBe('available');
    expect(reportIssueState('PICKUP_CONFIRMED', false)).toBe('available');
    expect(reportIssueState('IN_TRANSIT', false)).toBe('available');
    expect(reportIssueState('ARRIVING', false)).toBe('available');
  });

  it('is unavailable before the job is accepted, matching the server\'s own refusal window', () => {
    expect(reportIssueState('ASSIGNED', false)).toBe('unavailable');
  });

  it('is unavailable once the leg is terminal — DELIVERED, CANCELLED', () => {
    expect(reportIssueState('DELIVERED', false)).toBe('unavailable');
    expect(reportIssueState('CANCELLED', false)).toBe('unavailable');
  });

  it('is "reported" once this session has already reported, regardless of status — a stale reportable status must never offer the control again', () => {
    expect(reportIssueState('IN_TRANSIT', true)).toBe('reported');
    expect(reportIssueState('ASSIGNED', true)).toBe('reported');
  });
});

describe('showsOwnHandoffCode (MDF-717)', () => {
  it('is true only for a FIRST_MILE leg at ARRIVING — the hub handoff where the courier holds his own code', () => {
    expect(showsOwnHandoffCode('FIRST_MILE', 'ARRIVING')).toBe(true);
  });

  it('is false for a FIRST_MILE leg at any other status — nothing to present before arriving', () => {
    expect(showsOwnHandoffCode('FIRST_MILE', 'DRIVER_ACCEPTED')).toBe(false);
    expect(showsOwnHandoffCode('FIRST_MILE', 'IN_TRANSIT')).toBe(false);
    expect(showsOwnHandoffCode('FIRST_MILE', 'PICKUP_CONFIRMED')).toBe(false);
  });

  it('is false for a LAST_MILE leg at ARRIVING — that is the final door delivery, where the RECIPIENT holds the code, never the driver', () => {
    expect(showsOwnHandoffCode('LAST_MILE', 'ARRIVING')).toBe(false);
  });

  it('is false for a DIRECT leg at ARRIVING, for the same reason as LAST_MILE', () => {
    expect(showsOwnHandoffCode('DIRECT', 'ARRIVING')).toBe(false);
  });

  it('is true for a LAST_MILE leg at DRIVER_ACCEPTED — the hub collection where the courier holds his own pickup code (follow-up)', () => {
    expect(showsOwnHandoffCode('LAST_MILE', 'DRIVER_ACCEPTED')).toBe(true);
  });

  it('is false for a LAST_MILE leg at any other status — nothing to present once the parcel is already his', () => {
    expect(showsOwnHandoffCode('LAST_MILE', 'PICKUP_CONFIRMED')).toBe(false);
    expect(showsOwnHandoffCode('LAST_MILE', 'IN_TRANSIT')).toBe(false);
  });

  it('is false for a DIRECT leg at DRIVER_ACCEPTED — DIRECT never reaches a hub counter', () => {
    expect(showsOwnHandoffCode('DIRECT', 'DRIVER_ACCEPTED')).toBe(false);
  });
});
