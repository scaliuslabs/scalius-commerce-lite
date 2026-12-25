import { z } from "zod";
// "#libphonenumber" (package.json "imports") is the full `max` metadata on the
// server (Workers, Node, tests): validation checks each country's number
// patterns, not only lengths. Browser bundles keep the small default metadata,
// so a browser may accept a number the API refuses; the API is the authority.
import { parsePhoneNumber, isSupportedCountry, isValidPhoneNumber, type CountryCode } from "#libphonenumber";
import { BD_MOBILE_REQUIRED_MESSAGE, compactPhone, isBangladeshNumber, normalizeBdMobile, toLatinDigits } from "./phone-input";

// Re-exported for browser code that lazy-loads full validation (customer auth,
// the checkout phone country picker) without its own libphonenumber dependency.
export {
  getCountries,
  getCountryCallingCode,
  isValidPhoneNumber,
  parsePhoneNumberFromString,
} from "#libphonenumber";

export type PhoneCountryPolicyMode = "include" | "exclude";

export interface PhoneCountryPolicy {
  countries?: readonly string[];
  mode?: PhoneCountryPolicyMode;
}

type PhoneCountryPolicyInput = readonly string[] | PhoneCountryPolicy | undefined;
type ParsedPhoneNumber = NonNullable<ReturnType<typeof parsePhoneNumber>>;

export function normalizePhoneCountryCodes(countries: readonly string[] | undefined): string[] {
  const normalized = new Set<string>();
  for (const country of countries ?? []) {
    const code = country.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) {
      normalized.add(code);
    }
  }
  return [...normalized];
}

export function normalizePhoneCountryPolicy(policy: PhoneCountryPolicyInput): Required<PhoneCountryPolicy> {
  if (Array.isArray(policy)) {
    return {
      countries: normalizePhoneCountryCodes(policy),
      mode: "include",
    };
  }

  const objectPolicy = policy as PhoneCountryPolicy | undefined;
  return {
    countries: normalizePhoneCountryCodes(objectPolicy?.countries),
    mode: objectPolicy?.mode === "exclude" ? "exclude" : "include",
  };
}

/**
 * The phone countries a store accepts: the merchant's customer-country policy
 * united with every country an active market sells to (MARKETS-DESIGN step
 * 3b). A buyer shipping to a market must be able to give a number from there,
 * so a market country is accepted whatever the policy says, and the policy
 * only adds countries (include) or refuses countries no market sells to
 * (exclude). One rule for the storefront, the API and core:
 *
 * - no policy (an empty list): every country, as before;
 * - include `L`: `L` and the market countries;
 * - exclude `X`: `X` without the market countries (nothing left: every country).
 *
 * `marketCountries` absent or empty leaves the policy as it is. The merchant's
 * order is kept, market additions follow in the order given.
 */
export function acceptedPhoneCountryPolicy(
  policy: PhoneCountryPolicyInput,
  marketCountries: readonly string[] | undefined,
): Required<PhoneCountryPolicy> {
  const merchant = normalizePhoneCountryPolicy(policy);
  const markets = normalizePhoneCountryCodes(marketCountries);
  if (merchant.countries.length === 0 || markets.length === 0) return merchant;
  if (merchant.mode === "exclude") {
    const sold = new Set(markets);
    return { countries: merchant.countries.filter((country) => !sold.has(country)), mode: "exclude" };
  }
  const listed = new Set(merchant.countries);
  return { countries: [...merchant.countries, ...markets.filter((country) => !listed.has(country))], mode: "include" };
}

function assertParsedPhoneCountryAllowed(parsed: ParsedPhoneNumber, policy: PhoneCountryPolicyInput): void {
  const normalizedPolicy = normalizePhoneCountryPolicy(policy);
  if (normalizedPolicy.countries.length === 0) return;

  const restrictedCountries = new Set(normalizedPolicy.countries);
  const country = parsed.country?.toUpperCase();
  const countryLabel = country ?? "this country";
  const isConfiguredCountry = country ? restrictedCountries.has(country) : false;

  if (normalizedPolicy.mode === "include" && !isConfiguredCountry) {
    throw new Error(`Phone numbers from ${countryLabel} are not accepted`);
  }

  if (normalizedPolicy.mode === "exclude" && isConfiguredCountry) {
    throw new Error(`Phone numbers from ${countryLabel} are not accepted`);
  }
}

export function assertPhoneCountryAllowed(input: string, policy: PhoneCountryPolicyInput): void {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Phone number is required");

  const parsed = parsePhoneNumber(trimmed);
  if (!parsed) throw new Error("Could not parse phone number");

  assertParsedPhoneCountryAllowed(parsed, policy);
}

export { formatBdLandline, storeLandline } from "./bd-landline";

/**
 * How a typed number is read. `country` is required on purpose: a number typed
 * without its country code belongs to the address's country, else to the one
 * country the store's main market sells to. A reader that knows neither, or a
 * main market of several countries (null), takes only `+` numbers and says that
 * the code is missing. Guessing a country here would send a code, a message or
 * a courier to a stranger.
 */
export interface PhoneReading {
  country: string | null;
  /** The countries a number may come from; absent: every country. */
  accepted?: PhoneCountryPolicyInput;
}

/** Why a number without its country code is refused where no one country is known. */
export const PHONE_COUNTRY_MISSING_MESSAGE = "Add the number's country code: start with + (for example +33)";

/** Whether a typed number names its own country (`+44 …`), so no country is needed to read it. */
export function phoneNamesItsCountry(input: string): boolean {
  return compactPhone(input).startsWith("+");
}

/**
 * Validate and format a phone number to E.164.
 * Returns the E.164 string or throws with a clear message.
 */
export function validateAndFormatPhone(input: string, { country, accepted }: PhoneReading): string {
  const home = normalizePhoneCountryCodes(country ? [country] : [])[0] ?? null;
  const international = phoneNamesItsCountry(input);
  const mobile = home === "BD" || international ? normalizeBdMobile(input) : null;
  const trimmed = mobile ?? toLatinDigits(input).trim();
  if (!trimmed) throw new Error("Phone number is required");
  if (!home && !international) throw new Error(PHONE_COUNTRY_MISSING_MESSAGE);
  // Bangladesh numbers must be mobile numbers: couriers call and codes are sent by SMS.
  if (!mobile && (home === "BD" ? isBangladeshNumber(trimmed) : /^\+880/.test(compactPhone(trimmed)))) {
    throw new Error(BD_MOBILE_REQUIRED_MESSAGE);
  }

  const nationalCountry = !trimmed.startsWith("+") && home !== null && home !== "BD" && isSupportedCountry(home)
    ? home as CountryCode
    : undefined;
  if (!(nationalCountry ? isValidPhoneNumber(trimmed, nationalCountry) : isValidPhoneNumber(trimmed))) {
    throw new Error("Invalid phone number format");
  }

  const parsed = nationalCountry ? parsePhoneNumber(trimmed, nationalCountry) : parsePhoneNumber(trimmed);
  if (!parsed) throw new Error("Could not parse phone number");
  if (parsed.country === "BD" && !normalizeBdMobile(parsed.number)) throw new Error(BD_MOBILE_REQUIRED_MESSAGE);

  assertParsedPhoneCountryAllowed(parsed, accepted);

  return parsed.format("E.164");
}

export type ContactPhoneProblem = "too_short" | "country_missing" | "bd_mobile_required" | "invalid" | "country_not_accepted";
export type ContactPhoneResult =
  | { ok: true; value: string }
  | { ok: false; reason: ContactPhoneProblem; message: string };

/**
 * A buyer's contact number (the order phone, a WhatsApp number, the profile's
 * numbers) read the one way checkout reads it: at least 7 characters, E.164 by
 * `reading` (in Bangladesh only mobile numbers). The message is the buyer's;
 * `reason` is for agents.
 */
export function parseContactPhone(input: string, reading: PhoneReading): ContactPhoneResult {
  const raw = input.trim();
  if (raw.length < 7) return { ok: false, reason: "too_short", message: "Phone number too short" };
  try {
    return { ok: true, value: validateAndFormatPhone(raw, reading) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === PHONE_COUNTRY_MISSING_MESSAGE) return { ok: false, reason: "country_missing", message };
    if (message === BD_MOBILE_REQUIRED_MESSAGE) return { ok: false, reason: "bd_mobile_required", message };
    if (message.includes("not accepted")) return { ok: false, reason: "country_not_accepted", message };
    return { ok: false, reason: "invalid", message: "Enter a valid phone number" };
  }
}

/**
 * Format E.164 phone to local/national format for delivery providers.
 * E.g., "+8801712345678" → "01712345678" (strips country code, keeps leading 0)
 * Falls back to stripping "+" if parsing fails.
 */
export function formatPhoneForProvider(e164: string): string {
  try {
    const parsed = parsePhoneNumber(e164);
    if (parsed) {
      return parsed.formatNational().replace(/[\s\-()]/g, "");
    }
  } catch {
    // Fall through to basic cleanup
  }
  // Basic fallback: strip + prefix
  return e164.replace(/^\+/, "");
}

// A phone as a request carries it: a number with its country code comes out in
// E.164; one without is only trimmed to Latin digits, because a schema knows no
// country: the service that takes it reads it in the address's or the main market's
// (`readTypedPhone`, core).
// Pure-annotated so browser bundles that only need the phone helpers above
// tree-shake Zod away instead of shipping it.
export const phoneNumberSchema = /* @__PURE__ */ z
  .string()
  .min(7, "Phone number too short")
  .max(16, "Phone number too long")
  .transform((val, context) => {
    const national = compactPhone(val);
    if (!phoneNamesItsCountry(val) && /^\d{7,15}$/.test(national)) return national;
    try {
      return validateAndFormatPhone(val, { country: null });
    } catch {
      context.addIssue({ code: "custom", message: "Enter a valid phone number" });
      return z.NEVER;
    }
  });

/**
 * Updates customer stats based on an order
 */
export function calculateCustomerStats(
  orders: {
    createdAt: Date | number;
  }[],
) {
  const totalOrders = orders.length;
  const lastOrderAt =
    orders.length > 0
      ? Math.max(
          ...orders.map((o) =>
            o.createdAt instanceof Date
              ? o.createdAt.getTime()
              : o.createdAt < 1_000_000_000_000
                ? o.createdAt * 1000
                : o.createdAt,
          ),
        )
      : null;

  return {
    totalOrders,
    lastOrderAt: lastOrderAt ? new Date(lastOrderAt) : null,
  };
}
