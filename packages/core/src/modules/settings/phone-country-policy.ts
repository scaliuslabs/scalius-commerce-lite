import { settings } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { ValidationError } from "@scalius/core/errors";
import { acceptedPhoneCountryPolicy, validateAndFormatPhone, type PhoneReading } from "@scalius/shared/customer-utils";
import { sql } from "drizzle-orm";
import { settingsDocumentsJoin, type SettingsDocumentRow } from "../../settings-store";
import { sellingCountriesFromSql, sellingCountriesSql } from "../../utils/selling-countries";
import { storeCountrySql } from "../../utils/store-country";
import { customerCountriesDocument, type CustomerCountries } from "./documents";

/**
 * The phone countries a store accepts, in the shape the customer-countries
 * document has: the merchant's policy united with every country an active
 * market sells to (`acceptedPhoneCountryPolicy`, the one rule). Checkout,
 * customer sign-in, staff orders and customers, and the import all apply
 * this, never the merchant's list alone, so a buyer shipping to a market can
 * always give a number from there.
 */
export function acceptedCustomerCountries(
    countries: CustomerCountries,
    sellingCountries: readonly string[] | undefined,
): CustomerCountries {
    const accepted = acceptedPhoneCountryPolicy(
        { countries: countries.allowedCountries, mode: countries.allowedCountriesMode },
        sellingCountries,
    );
    return { allowedCountries: [...accepted.countries], allowedCountriesMode: accepted.mode };
}

/**
 * Settings documents beside the countries the active markets sell to and the
 * store's own, in ONE statement (a one-row source joined with the documents), so a read that needs
 * both costs the call it already made. Declares `mk:selling`.
 */
export async function selectDocumentsWithSellingCountries(
    db: Database,
    documents: readonly { key: string }[],
): Promise<{ rows: SettingsDocumentRow[]; sellingCountries: string[]; storeCountry: string | null }> {
    const found = await db.select({
        selling: sellingCountriesSql(),
        storeCountry: storeCountrySql(),
        category: settings.category,
        value: settings.value,
        revision: settings.revision,
    })
        .from(sql`(SELECT 1 AS one) AS selling_countries_row`)
        .leftJoin(settings, settingsDocumentsJoin(documents));
    const list = Array.isArray(found) ? found : [];
    return {
        rows: list.flatMap((row) => row.category === null || row.value === null
            ? []
            : [{ category: row.category, value: row.value, revision: row.revision ?? 0 }]),
        sellingCountries: sellingCountriesFromSql(list[0]?.selling),
        storeCountry: list[0]?.storeCountry ?? null,
    };
}

/** The accepted countries as a phone reader takes them. */
export function phoneReadingOf(storeCountry: string | null, accepted: CustomerCountries): PhoneReading {
    return { country: storeCountry, accepted: { countries: accepted.allowedCountries, mode: accepted.allowedCountriesMode } };
}

/**
 * How the store reads a typed number, in one statement: one without its country
 * code in the store's own country, from the countries it accepts (the merchant's
 * policy and the market countries).
 */
export async function readPhoneReading(db: Database): Promise<PhoneReading> {
    const { rows, sellingCountries, storeCountry } = await selectDocumentsWithSellingCountries(db, [customerCountriesDocument]);
    const { value } = await customerCountriesDocument.fromRows(rows);
    return phoneReadingOf(storeCountry, acceptedCustomerCountries(value, sellingCountries));
}

/**
 * A typed number in E.164, as the store reads it, at trusted write boundaries:
 * what this returns is what is saved, never the text it was given. UI country
 * pickers are guidance; this check is the authority.
 */
export async function readTypedPhone(db: Database, phone: string): Promise<string> {
    const reading = await readPhoneReading(db);
    try {
        return validateAndFormatPhone(phone, reading);
    } catch (error) {
        throw new ValidationError(
            error instanceof Error ? error.message : "Phone number is not accepted.",
        );
    }
}
