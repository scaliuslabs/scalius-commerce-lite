// The store's sign-in settings as a sign-in reads them: the identity policy
// and how a typed phone is read (the main market's one country, the countries it accepts).
import type { Database } from "@scalius/database/client";
import type { PhoneReading } from "@scalius/shared/customer-utils";
import type { CustomerIdentitySettings } from "@scalius/shared/customer-auth-policy";
import {
    acceptedCustomerCountries,
    customerAuthDocument,
    customerCountriesDocument,
    phoneReadingOf,
    selectDocumentsWithSellingCountries,
} from "../settings";

export async function readSignInPolicy(db: Database): Promise<{
    identity: CustomerIdentitySettings;
    phoneReading: PhoneReading;
}> {
    // The countries the markets sell to ride in the same statement: a phone
    // from any of them is accepted whatever the merchant's list says.
    const { rows, sellingCountries, phoneCountry } = await selectDocumentsWithSellingCountries(db, [customerAuthDocument, customerCountriesDocument]);
    const [auth, countries] = await Promise.all([
        customerAuthDocument.fromRows(rows),
        customerCountriesDocument.fromRows(rows),
    ]);
    const accepted = acceptedCustomerCountries(countries.value, sellingCountries);
    return {
        identity: auth.value,
        phoneReading: phoneReadingOf(phoneCountry, accepted),
    };
}
