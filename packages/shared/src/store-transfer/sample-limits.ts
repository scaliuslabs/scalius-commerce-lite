// The sample catalogue's size and currency, without the schema of its source (sample-catalog.ts).

/** Every sample SKU starts with this. */
export const SAMPLE_SKU_PREFIX = "SAMPLE-";
/** The currency the sample catalog is priced in. */
export const SAMPLE_CATALOG_CURRENCY = "BDT";
/** Taka per US dollar for sample prices: a fixed, round placeholder rate, not a market quote. */
export const SAMPLE_USD_TO_BDT = 120;
/** Products per category. */
export const SAMPLE_PER_CATEGORY = 2;
/** At most this many sample products. */
export const SAMPLE_CATALOG_MAX = 48;
/** Units on hand for a sample SKU: none, so a sample is shown sold out and cannot be ordered. */
export const SAMPLE_STOCK = 0;
