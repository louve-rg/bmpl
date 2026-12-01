import { describe, expect, it } from 'vitest';
import { deliveryStatusDisplay as shared } from '@bmpl/shared';
import { deliveryStatusDisplay as web } from './delivery-stage';

/**
 * The stage-vs-status label rule is single-sourced in @bmpl/shared so web and
 * mobile choose the same label. Web must use that very function; mobile's
 * orders.test.ts holds the matching assertion. If either app grows its own copy
 * of the rule, its test fails.
 */
describe('web delivery label rule is the shared one', () => {
  it('is the same function', () => {
    expect(web).toBe(shared);
  });
  it('gives the pre-hoist answer for every stage x label combination', () => {
    for (const stage of [undefined, null, 'AWAITING_VENDOR', 'OFFERED']) {
      for (const stageLabel of [undefined, null, '', 'Being packed by the store']) {
        const expected = stage && stageLabel ? { kind: 'stage', label: stageLabel } : { kind: 'status', status: 'PENDING_ASSIGNMENT' };
        expect(web({ status: 'PENDING_ASSIGNMENT', stage, stageLabel })).toEqual(expected);
      }
    }
  });
});
