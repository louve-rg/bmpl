import { describe, expect, it } from 'vitest';
import {
  canDeclineLeg,
  canReportLegIssue,
  driverLegAction,
  isAwaitingTerminalStaff,
  isExceptionBlocked,
  showsOwnHandoffCode,
  REPORTABLE_COURIER_STATUSES,
} from './driver-leg-actions';

const act = (jobKind: 'FIRST_MILE' | 'LAST_MILE', status: string, extra = {}) =>
  driverLegAction({ jobKind, status, ...extra });

describe('driverLegAction', () => {
  it('walks a first-mile leg: accept, pickup, in-transit, arriving, then terminal staff', () => {
    expect(act('FIRST_MILE', 'ASSIGNED')?.path).toBe('accept');
    expect(act('FIRST_MILE', 'DRIVER_ACCEPTED')).toEqual({ path: 'pickup', needsCode: false, needsReceivedBy: false });
    expect(act('FIRST_MILE', 'PICKUP_CONFIRMED')?.path).toBe('in-transit');
    expect(act('FIRST_MILE', 'IN_TRANSIT')?.path).toBe('arriving');
    expect(act('FIRST_MILE', 'ARRIVING')).toBeNull();
  });

  it('asks for the collection code only when the leg enforces one', () => {
    expect(act('FIRST_MILE', 'DRIVER_ACCEPTED', { requiresPickupPin: true })?.needsCode).toBe(true);
  });

  it('a last-mile leg is collected by terminal staff, then ends with a coded handover', () => {
    expect(act('LAST_MILE', 'DRIVER_ACCEPTED')).toBeNull();
    expect(act('LAST_MILE', 'ARRIVING')).toEqual({ path: 'handoff', needsCode: true, needsReceivedBy: true });
  });

  it('offers nothing once finished or on unknown statuses', () => {
    expect(act('LAST_MILE', 'COMPLETED')).toBeNull();
    expect(act('FIRST_MILE', 'CANCELLED')).toBeNull();
  });

  it('an open exception blocks every action and every report', () => {
    const job = { jobKind: 'FIRST_MILE' as const, status: 'IN_TRANSIT', legStatus: 'EXCEPTION' };
    expect(isExceptionBlocked(job)).toBe(true);
    expect(driverLegAction(job)).toBeNull();
    expect(canReportLegIssue(job)).toBe(false);
    expect(canDeclineLeg({ status: 'ASSIGNED', legStatus: 'EXCEPTION' })).toBe(false);
  });
});

describe('own code and waiting', () => {
  it('shows the courier their own code at exactly the two terminal moments', () => {
    expect(showsOwnHandoffCode('FIRST_MILE', 'ARRIVING')).toBe(true);
    expect(showsOwnHandoffCode('LAST_MILE', 'DRIVER_ACCEPTED')).toBe(true);
    expect(showsOwnHandoffCode('LAST_MILE', 'ARRIVING')).toBe(false);
    expect(showsOwnHandoffCode('FIRST_MILE', 'DRIVER_ACCEPTED')).toBe(false);
  });

  it('waits on terminal staff only at those moments', () => {
    expect(isAwaitingTerminalStaff({ jobKind: 'FIRST_MILE', status: 'ARRIVING' })).toBe(true);
    expect(isAwaitingTerminalStaff({ jobKind: 'LAST_MILE', status: 'ARRIVING' })).toBe(false);
    expect(isAwaitingTerminalStaff({ jobKind: 'FIRST_MILE', status: 'ARRIVING', legStatus: 'EXCEPTION' })).toBe(false);
  });
});

describe('report and decline windows', () => {
  it('reports only on a held parcel; declines only before acceptance', () => {
    expect(canReportLegIssue({ status: 'IN_TRANSIT' })).toBe(true);
    expect(canReportLegIssue({ status: 'ASSIGNED' })).toBe(false);
    expect(canDeclineLeg({ status: 'ASSIGNED' })).toBe(true);
    expect(canDeclineLeg({ status: 'DRIVER_ACCEPTED' })).toBe(false);
  });
});

describe('MDF-1844: the reportable window', () => {
  it('includes DRIVER_ACCEPTED, the failed-collection case, and the button follows the list exactly', () => {
    expect([...REPORTABLE_COURIER_STATUSES]).toEqual(['DRIVER_ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING']);
    for (const status of ['PENDING_ASSIGNMENT', 'ASSIGNED', 'DELIVERED', 'CANCELLED', ...REPORTABLE_COURIER_STATUSES]) {
      expect(canReportLegIssue({ status }), status).toBe((REPORTABLE_COURIER_STATUSES as readonly string[]).includes(status));
    }
  });
});
