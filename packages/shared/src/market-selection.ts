// The buyer's market choice in its cookie. On its own: the checkout's first paint reads it, and none of the matrix.

/** The buyer's market choice, as Shopify names it: `<COUNTRY>:<presence>` (`IN:en-in`, `BD:`). */
export const MARKET_SELECTION_COOKIE = "localization";

export interface MarketSelection {
  country: string;
  /** The presence the selector sent the buyer to (`''` for the root). */
  presence: string;
  /** Which press chose the country, a new one each time; absent where only a language was chosen. */
  stamp?: string;
}

export function formatMarketSelection({ country, presence, stamp }: MarketSelection): string {
  return `${country}:${presence}${stamp ? `:${stamp}` : ""}`;
}

export function parseMarketSelection(value: string | null | undefined): MarketSelection | null {
  const match = /^([A-Z]{2}):([a-z]{2}(?:-[a-z]{2})?)?(?::([a-z0-9]{1,12}))?$/.exec(value?.trim() ?? "");
  return match ? { country: match[1]!, presence: match[2] ?? "", ...(match[3] ? { stamp: match[3] } : {}) } : null;
}

/** The selection cookie's value from a Cookie header. */
export function readMarketSelectionCookie(cookieHeader: string | null | undefined): MarketSelection | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1 || part.slice(0, separator).trim() !== MARKET_SELECTION_COOKIE) continue;
    try {
      return parseMarketSelection(decodeURIComponent(part.slice(separator + 1).trim()));
    } catch {
      return null;
    }
  }
  return null;
}
