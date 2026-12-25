import { homeCountry } from "@scalius/shared/place-fields";
import { readMainMarketCountries } from "@scalius/core/utils/store-country";
import { retryTransientD1 } from "@scalius/core/utils/transient-d1";
import type { Database } from "@scalius/database/client";
import { storeTimeZoneOf } from "../utils/store-time-zone";

/** What a signed-in page needs before it writes or reads any date, number or phone. */
export interface StoreFormatting { timeZone: string; countryCode: string | null; phoneCountries: string[] }

export async function storeFormatting(env: Env, db: Database): Promise<StoreFormatting> {
  const phoneCountries = await retryTransientD1(() => readMainMarketCountries(db));
  return { timeZone: storeTimeZoneOf(env), countryCode: homeCountry(phoneCountries), phoneCountries };
}
