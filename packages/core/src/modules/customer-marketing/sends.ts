// What every marketing message keeps to, whichever app sends it (Settings,
// Customer accounts, Marketing): quiet hours on the customer's own clock and a
// weekly limit per customer over all apps (`utils/send-limit.ts`).

import type { Database } from "@scalius/database/client";
import type { MarketingConsentSettings } from "@scalius/shared/customer-marketing";
import { countryTimeZones, quietUntil } from "@scalius/shared/quiet-hours";
import { claimSend, releaseSend, type SendWindow } from "../../utils/send-limit";

/** When a marketing message may go to a customer in `country` (epoch seconds): `now`, or the end of their night. */
export function marketingSendTime(
    sending: MarketingConsentSettings["sending"],
    input: { country: string | null; storeTimeZone: string; now: number },
): number {
    const zones = countryTimeZones(input.country);
    // A country across several zones that holds the store's is judged by all of them, the store's first.
    const ordered = zones.includes(input.storeTimeZone) ? [input.storeTimeZone, ...zones.filter((zone) => zone !== input.storeTimeZone)] : zones;
    return quietUntil(input.now, ordered.length > 0 ? ordered : [input.storeTimeZone], sending);
}

const weekOf = (customerId: string): SendWindow => ({ key: `marketing-sends:${customerId}`, seconds: 7 * 24 * 60 * 60 });

/** Takes one of the customer's marketing messages of the last 7 days, before the send (`claimSend`). */
export const claimMarketingSend = (db: Database, input: { customerId: string; weeklyLimit: number; now: number }) =>
    claimSend(db, weekOf(input.customerId), input.weeklyLimit, input.now);

/** Gives it back, after a send that did not go. */
export const releaseMarketingSend = (db: Database, input: { customerId: string; at: number }) =>
    releaseSend(db, weekOf(input.customerId), input.at);
