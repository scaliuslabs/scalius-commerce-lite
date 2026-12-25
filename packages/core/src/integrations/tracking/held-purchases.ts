// Purchases that wait for the store's own settings: Meta, GA4 or TikTok
// refused the saved credentials, or they cannot be read. The row waits in its
// queue until the settings are saved, and is given up once the platform would
// no longer take the event. Once an hour one of them is tried, so a platform
// that takes the saved settings again gets the rest without a save.
import { and, eq, gt, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { startsWithText } from "../../utils/text-match";

export type AdDestination = "meta" | "ga4" | "tiktok";

const DAY = 24 * 60 * 60;

/**
 * How old a purchase each platform still takes: Meta 7 days (a request with
 * an older event fails), GA4's Measurement Protocol 72 hours. TikTok's public
 * pages name no number, so it follows Meta.
 */
export const AD_PURCHASE_MAX_AGE_SECONDS: Record<AdDestination, number> = { meta: 7 * DAY, ga4: 3 * DAY, tiktok: 7 * DAY };

const HELD = "settings_refused: ";

/** What a held row stores as its error. */
export const heldPurchaseError = (reason: string) => `${HELD}${reason}`;
/** The reason alone, as staff read it. */
export const withoutHeldMark = (error: string) => error.startsWith(HELD) ? error.slice(HELD.length) : error;

/** The rows of a queue that wait for settings (the due index's range past now). */
export function heldForSettings(table: { status: SQLWrapper; nextAttemptAt: SQLWrapper; lastError: SQLWrapper }): SQL {
  return and(eq(table.status, "pending"), gt(table.nextAttemptAt, sql`unixepoch()`), startsWithText(table.lastError, HELD))!;
}
