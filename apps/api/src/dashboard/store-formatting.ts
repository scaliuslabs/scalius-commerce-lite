import { readStoreCountry } from "@scalius/core/utils/store-country";
import { retryTransientD1 } from "@scalius/core/utils/transient-d1";
import type { Database } from "@scalius/database/client";
import { storeTimeZoneOf } from "../utils/store-time-zone";

/** What a signed-in page needs before it writes or reads any date or number. */
export interface StoreFormatting { timeZone: string; countryCode: string | null }

export async function storeFormatting(env: Env, db: Database): Promise<StoreFormatting> {
  return { timeZone: storeTimeZoneOf(env), countryCode: await retryTransientD1(() => readStoreCountry(db)) };
}
