import { describe, expect, it } from 'vitest';
import { driverFee } from './driver-fee';

describe('driverFee', () => {
  it("names the job's own currency", () => {
    expect(driverFee(1250, 'USD')).toBe('US$12.50');
    expect(driverFee(1250, 'BZD')).toBe('BZ$12.50');
  });

  it('keeps the old form for a shipment leg with no currency, without inventing one', () => {
    expect(driverFee(1250, null)).toBe('$12.50');
  });
});
