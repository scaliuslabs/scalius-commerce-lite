// The stored phones a typed search can mean. Every stored phone is E.164
// (`+8801712345678`), so a number typed as people write it at home (`01712…`)
// is looked up under the calling code of each country the store sells to.
// Server only: it reads the full number metadata.
import { getCountryCallingCode, isSupportedCountry, parsePhoneNumberFromString, type CountryCode } from "#libphonenumber";
import { compactPhone } from "./phone-input";

/** A number shorter than this names too many phones to look up. */
const MIN_DIGITS = 4;
/** A start typed without its first zero (`1712…`) must be longer, or every order number would be a phone too. */
const MIN_BARE_DIGITS = 5;
/** Countries read at most, the store's own first: each adds a lookup or two. */
const MAX_COUNTRIES = 20;

/**
 * The digits a stored phone starts with (its calling code included, no `+`)
 * for a whole number or the beginning of one, typed any way: `+44 7700 900123`,
 * `07700 9`, `447700`. `countries` are the store's own first, then the others
 * it sells to.
 */
export function phoneSearchPrefixes(input: string, countries: readonly string[]): string[] {
    const typed = compactPhone(input).replace(/^00/, "+");
    const digits = typed.replace(/\D/g, "");
    if (digits.length < MIN_DIGITS) return [];
    // As typed: the calling code came with it, or the number has none.
    const prefixes = new Set([digits]);
    const addWhole = (country?: CountryCode) => {
        const whole = parsePhoneNumberFromString(typed, country);
        if (whole?.isPossible()) prefixes.add(`${whole.countryCallingCode}${whole.nationalNumber}`);
    };
    if (typed.startsWith("+")) {
        addWhole();
        return [...prefixes];
    }
    const supported = [...new Set(countries)].filter((country): country is CountryCode => isSupportedCountry(country));
    for (const country of supported.slice(0, MAX_COUNTRIES)) {
        addWhole(country);
        if (!digits.startsWith("0") && digits.length < MIN_BARE_DIGITS) continue;
        const code = getCountryCallingCode(country);
        // Most countries drop the first zero behind the calling code; Italy keeps it.
        prefixes.add(`${code}${digits.replace(/^0/, "")}`);
        prefixes.add(`${code}${digits}`);
    }
    return [...prefixes];
}
