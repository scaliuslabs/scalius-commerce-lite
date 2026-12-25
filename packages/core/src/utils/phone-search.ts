// What a dashboard search term is (an email, a phone) and the phones it can
// mean, shared by the order and customer lists and the dashboard's search box.
import { sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { phoneNamesItsCountry } from "@scalius/shared/customer-utils";
import { toLatinDigits } from "@scalius/shared/phone-input";
import { phoneSearchPrefixes } from "@scalius/shared/phone-search";
import { isEmailAddress } from "@scalius/shared/text-scan";
import { sellingCountriesFromSql, sellingCountriesSql } from "./selling-countries";
import { storeCountrySql } from "./store-country";

const PHONE_DIGIT_MIN_LENGTH = 4;

/** A whole email address: matched exactly, never as a prefix of a longer one. */
export function isEmailSearch(input: string): boolean {
    return isEmailAddress(input.trim());
}

/** Bangla (০–৯) and Arabic digits typed by the merchant read as Latin digits (R2-ORD-14). */
export function isLikelyPhoneSearch(input: string): boolean {
    const compact = input.replace(/\s/g, "");
    if (!compact) return false;

    const digits = toLatinDigits(input).replace(/\D/g, "");
    return digits.length >= PHONE_DIGIT_MIN_LENGTH && digits.length / compact.length > 0.5;
}

/** A list's search box, read once per request. */
export interface ListSearch {
    /** What was typed, trimmed. */
    term: string;
    /** The digits a phone it means starts with (`phoneSearchPrefixes`); empty when it is not a phone. */
    phones: readonly string[];
}

/**
 * A typed search, or null when the box is empty. A phone typed without its
 * country code is looked up in every country the store sells to, as those
 * buyers' numbers were read when they ordered; only that costs a read.
 */
export async function readListSearch(db: Database, typed: string | null | undefined): Promise<ListSearch | null> {
    const term = typed?.trim();
    if (!term) return null;
    if (!isLikelyPhoneSearch(term)) return { term, phones: [] };
    return { term, phones: phoneSearchPrefixes(term, phoneNamesItsCountry(term) ? [] : await readPhoneCountries(db)) };
}

/** The store's country, then the others its active markets sell to. */
async function readPhoneCountries(db: Database): Promise<string[]> {
    const [row] = await db.select({ home: storeCountrySql(), selling: sellingCountriesSql() })
        .from(sql`(SELECT 1 AS one) AS phone_countries_row`);
    return [...(row?.home ? [row.home] : []), ...sellingCountriesFromSql(row?.selling)];
}
