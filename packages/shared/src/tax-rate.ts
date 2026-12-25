// A tax rate is basis points with at most two decimals: 1500 is 15%, 997.5 is
// Quebec's 9.975%. Everything that multiplies takes it as whole hundredths of a
// basis point, so no rate is ever rounded on its way to an amount.

export const TAX_RATE_MAX_BPS = 10_000;
/** 100% in hundredths of a basis point: what an amount times a rate is divided by. */
export const TAX_RATE_WHOLE = 1_000_000;

/** Whether a number is a rate: 0 to `max` basis points, no finer than a hundredth of one. */
export function isTaxRateBps(value: number, max = TAX_RATE_MAX_BPS): boolean {
  return Number.isFinite(value) && value >= 0 && value <= max && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
}

/** The rate in whole hundredths of a basis point: 997.5 is 99,750. */
export function taxRateHundredths(rateBps: number): number {
  if (!isTaxRateBps(rateBps)) throw new RangeError("Tax rate must be 0 to 10000 basis points, with at most two decimals.");
  return Math.round(rateBps * 100);
}

/** The rate as its two whole columns store it. */
export function taxRateColumns(rateBps: number): { rateBps: number; rateBpsHundredths: number } {
  const hundredths = taxRateHundredths(rateBps);
  return { rateBps: Math.floor(hundredths / 100), rateBpsHundredths: hundredths % 100 };
}

/** The rate its two columns hold. */
export function taxRateOfColumns(row: { rateBps: number; rateBpsHundredths: number }): number {
  return (row.rateBps * 100 + row.rateBpsHundredths) / 100;
}
