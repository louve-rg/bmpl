/**
 * Money for display, in the house BZ$ form. Single-sourced: web's marketing
 * pages, the job salary formatter, admin and mobile all go through this.
 *
 * Input is MINOR units (BZD cents). "BZ$250,000"; whole amounts drop cents,
 * fractional ones always show two decimals ("BZ$1,500.50", never "BZ$1,500.5"); thousands are separated. Returns "—" for
 * null/undefined. No currency conversion happens here.
 */
export function formatBZD(minor: number | null | undefined): string {
  if (minor == null) return '—';
  const dollars = minor / 100;
  const amount = dollars.toLocaleString('en-US', {
    minimumFractionDigits: dollars % 1 === 0 ? 0 : 2,
    maximumFractionDigits: dollars % 1 === 0 ? 0 : 2,
  });
  return `BZ$${amount}`;
}
