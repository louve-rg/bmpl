import { describe, expect, it } from 'vitest';
import { closedReason } from './jobs';

const FUTURE = new Date(Date.now() + 5 * 86400000).toISOString();
const PAST = new Date(Date.now() - 5 * 86400000).toISOString();

describe('closedReason', () => {
  it('server availability wins', () => {
    expect(closedReason({ availability: 'CLOSED', applicationDeadline: FUTURE })).toMatch(/closed this listing/);
    expect(closedReason({ availability: 'EXPIRED', applicationDeadline: FUTURE })).toMatch(/deadline has passed/);
    expect(closedReason({ availability: 'OPEN', applicationDeadline: PAST })).toBeNull();
  });
  it('falls back to the deadline when the API sends no availability', () => {
    expect(closedReason({ applicationDeadline: PAST })).toMatch(/deadline has passed/);
    expect(closedReason({ applicationDeadline: FUTURE })).toBeNull();
    expect(closedReason({ applicationDeadline: null })).toBeNull();
  });
});
