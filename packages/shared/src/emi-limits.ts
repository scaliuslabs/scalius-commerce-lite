// The bounds of an EMI plan, without the schemas that check one (emi.ts).

export const EMI_MAX_PLANS = 24;
export const EMI_MIN_MONTHS = 2;
export const EMI_MAX_MONTHS = 60;
/** 50% total fee is far above any real plan; it bounds typos. */
export const EMI_MAX_FEE_BPS = 5_000;
