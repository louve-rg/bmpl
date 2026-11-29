'use client';

import { useState } from 'react';
import { formatPrice } from '../../lib/realestate';
import { estimateMonthlyPayment } from '../../lib/payment-estimate';
import { Card, Field, Input } from '../ui';

/**
 * Monthly payment estimate for a for-sale listing. The interest rate is typed by the buyer
 * (there is no default: BML does not know any lender's rate). Amounts stay in the listing's own
 * currency, labelled BZ$ / US$. Arithmetic on the buyer's inputs only: not an offer, not a valuation.
 */
export function PaymentEstimate({ priceMinor, currency }: { priceMinor: number; currency: string }) {
  const [down, setDown] = useState('20');
  const [rate, setRate] = useState('');
  const [years, setYears] = useState('20');

  const est =
    rate.trim() === ''
      ? null
      : estimateMonthlyPayment({
          priceMinor,
          downPaymentPercent: Number(down),
          annualRatePercent: Number(rate),
          years: Number(years),
        });
  const fmt = (m: number) => formatPrice(m, { purpose: 'FOR_SALE', currency });

  return (
    <Card className="space-y-4 p-5">
      <div>
        <h2 className="text-lg font-bold text-[color:var(--bmpl-text)]">Monthly payment estimate</h2>
        <p className="mt-1 text-sm text-[color:var(--bmpl-text-muted-strong)]">
          Enter the interest rate your lender quotes. Amounts are in {currency === 'USD' ? 'US$' : 'BZ$'} (the listing&apos;s currency).
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Down payment (%)">
          <Input type="number" inputMode="decimal" min={0} max={90} value={down} onChange={(e) => setDown(e.target.value)} />
        </Field>
        <Field label="Interest rate (% per year)">
          <Input type="number" inputMode="decimal" min={0} max={100} step="0.01" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="e.g. your lender's rate" />
        </Field>
        <Field label="Term (years)">
          <Input type="number" inputMode="numeric" min={1} max={40} value={years} onChange={(e) => setYears(e.target.value)} />
        </Field>
      </div>
      {est ? (
        <dl className="grid gap-2 text-sm sm:grid-cols-2" data-testid="payment-estimate">
          <div>
            <dt className="text-[color:var(--bmpl-text-muted-strong)]">Estimated monthly payment</dt>
            <dd className="text-xl font-bold text-[color:var(--bmpl-text)]">{fmt(est.monthlyMinor)}</dd>
          </div>
          <div>
            <dt className="text-[color:var(--bmpl-text-muted-strong)]">Down payment</dt>
            <dd className="font-semibold text-[color:var(--bmpl-text)]">{fmt(est.downPaymentMinor)}</dd>
          </div>
          <div>
            <dt className="text-[color:var(--bmpl-text-muted-strong)]">Amount borrowed</dt>
            <dd className="font-semibold text-[color:var(--bmpl-text)]">{fmt(est.loanMinor)}</dd>
          </div>
          <div>
            <dt className="text-[color:var(--bmpl-text-muted-strong)]">Total interest over the term</dt>
            <dd className="font-semibold text-[color:var(--bmpl-text)]">{fmt(est.totalInterestMinor)}</dd>
          </div>
        </dl>
      ) : (
        <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]" role="status">
          {rate.trim() === '' ? 'Enter an interest rate to see an estimate.' : 'Check the numbers: down payment 0-90%, rate 0-100%, term 1-40 whole years.'}
        </p>
      )}
      <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">
        An estimate from your own inputs, excluding taxes, insurance and fees. It is not a loan offer, an approval or a valuation of this property.
      </p>
    </Card>
  );
}
