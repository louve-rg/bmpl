import { describe, expect, it } from 'vitest';
import { buildEnquiryBody, buildViewingBody, canCancelViewing, dayText, enquiryProblem, viewingProblem, type EnquiryForm } from './property-seeker';

const form = (o: Partial<EnquiryForm> = {}): EnquiryForm => ({ type: 'GENERAL', message: '  Is it still available?  ', preferredContact: null, contactPhone: '', ...o });

describe('enquiry', () => {
  it('sends the trimmed message and type; empty optional fields are omitted, never empty strings', () => {
    expect(buildEnquiryBody('l1', form())).toEqual({ listingId: 'l1', type: 'GENERAL', message: 'Is it still available?' });
    expect(buildEnquiryBody('l1', form({ preferredContact: 'PHONE', contactPhone: ' 600 1234 ' }))).toEqual({
      listingId: 'l1', type: 'GENERAL', message: 'Is it still available?', preferredContact: 'PHONE', contactPhone: '600 1234',
    });
  });
  it("blocks only what the server's schema would (2-4000 characters)", () => {
    expect(enquiryProblem(form({ message: ' a ' }))).toMatch(/short message/);
    expect(enquiryProblem(form({ message: 'x'.repeat(4001) }))).toMatch(/4000/);
    expect(enquiryProblem(form())).toBeNull();
  });
});

describe('viewing', () => {
  it('sends only what was entered; a date picker value is passed through, nothing inferred', () => {
    expect(buildViewingBody('l1', { requestedDate: '2027-01-05', requestedTime: '', message: '' })).toEqual({ listingId: 'l1', requestedDate: '2027-01-05' });
    expect(buildViewingBody('l1', { requestedDate: ' 2027-01-05 ', requestedTime: ' 10:00 ', message: ' hi ' })).toEqual({
      listingId: 'l1', requestedDate: '2027-01-05', requestedTime: '10:00', message: 'hi',
    });
  });
  it('requires a real date', () => {
    expect(viewingProblem({ requestedDate: '', requestedTime: '', message: '' })).toMatch(/Choose a preferred date/);
    expect(viewingProblem({ requestedDate: '5 Jan', requestedTime: '', message: '' })).toMatch(/YYYY-MM-DD/);
    expect(viewingProblem({ requestedDate: '2027-13-45', requestedTime: '', message: '' })).toMatch(/YYYY-MM-DD/);
    expect(viewingProblem({ requestedDate: '2027-01-05', requestedTime: '', message: '' })).toBeNull();
  });
  it('offers cancel only where the shared transition table allows it', () => {
    expect(canCancelViewing('REQUESTED')).toBe(true);
    expect(canCancelViewing('CONFIRMED')).toBe(true);
    for (const s of ['CANCELLED', 'COMPLETED', 'DECLINED', 'NO_SHOW'] as const) expect(canCancelViewing(s)).toBe(false);
  });
  it('a date-only value keeps its calendar day (stored at UTC midnight)', () => {
    expect(dayText('2027-01-05T00:00:00.000Z')).toBe(new Date('2027-01-05T12:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC' }));
    expect(dayText(null)).toBe('');
  });
});
