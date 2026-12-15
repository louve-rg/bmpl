import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DriverOperations, type DriverOperationsView } from './DriverOperations';

function text(earnings: DriverOperationsView['earnings']) {
  const ops: DriverOperationsView = {
    availability: 'ONLINE',
    currentDelivery: null,
    pendingOffer: null,
    upcoming: [],
    counts: { activeNow: 0, deliveredToday: 1, deliveredThisWeek: 3, completedAllTime: 9 },
    earnings,
    performance: { ratingAverage: null, ratingCount: 0, acceptanceRate: null, completionRate: null },
    unreadNotifications: 0,
  };
  return renderToStaticMarkup(<DriverOperations ops={ops} />).replace(/<[^>]+>/g, '|');
}
const row = (currency: string, todayMinor: number, weekMinor: number, pendingPayoutMinor: number) => ({
  currency,
  todayMinor,
  weekMinor,
  pendingPayoutMinor,
});

describe('driver earnings tiles name the currency the data gave (MDF-1743)', () => {
  it('labels a single currency', () => {
    const t = text({ byCurrency: [row('BZD', 500, 8800, 700)] });
    for (const f of ['BZ$5.00', '3 · BZ$88.00', 'BZ$7.00', 'Paid out on settlement']) expect(t).toContain(f);
  });

  it('shows one line per currency and never a sum', () => {
    const t = text({ byCurrency: [row('BZD', 500, 8800, 0), row('USD', 700, 1200, 300)] });
    for (const f of ['|BZ$5.00|', '|US$7.00|', '|3 · BZ$88.00|', '|US$12.00|', '|US$3.00|', 'Paid out on settlement']) {
      expect(t).toContain(f);
    }
    expect(t).not.toContain('100.00');
  });

  it('shows a dash, not a zero, when there is nothing', () => {
    const t = text({ byCurrency: [] });
    expect(t).toContain('3 · —');
    expect(t).not.toContain('$');
    expect(t).not.toContain('Paid out on settlement');
  });

  it('does not crash on an API that has not sent byCurrency yet', () => {
    expect(text({} as DriverOperationsView['earnings'])).toContain('3 · —');
  });
});
