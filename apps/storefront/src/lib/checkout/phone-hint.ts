// The checkout phone field's words for a country: the hint under it, which
// follows the delivery mode (courier, pickup, updates), and its placeholder.
// Bangladesh keeps the merchant's own copy (a local 01… mobile number); any
// other country asks for the country code and shows a libphonenumber example.
// Browser safe: no libphonenumber here; the example comes in as data.

import { checkoutText, pageDigits } from "@/lib/checkout-text";
import type { PhoneCountryMeta } from "@scalius/shared/phone-example";

type PhoneHintMode = "delivery" | "pickup" | "none";

export interface PhoneHintCopy {
  /** Bangladesh: what the delivery, pickup and no-delivery hints say. */
  help: string;
  pickupHelp: string;
  serviceHelp: string;
  /** Any other country: the same three, asking for the country code. */
  intlHelp: string;
  intlPickupHelp: string;
  intlServiceHelp: string;
  /** "Example: {example}" */
  exampleText: string;
  /** The Bangladesh placeholder; another country shows its own example. */
  placeholder: string;
  /** The field's label: the placeholder when no example exists. */
  label: string;
}

export interface PhoneHints {
  hints: Record<PhoneHintMode, string>;
  placeholder: string;
}

/** The checkout-language keys the phone hint reads (see `phoneHintCopy`). */
export interface PhoneHintLanguage {
  customerPhoneLabel: string;
  customerPhonePlaceholder: string;
  customerPhoneHelp: string;
  customerPhonePickupHelp: string;
  customerPhoneServiceHelp: string;
  customerPhoneIntlHelp: string;
  customerPhoneIntlPickupHelp: string;
  customerPhoneIntlServiceHelp: string;
  customerPhoneExampleText: string;
}

export function phoneHintCopy(language: PhoneHintLanguage): PhoneHintCopy {
  return {
    help: language.customerPhoneHelp,
    pickupHelp: language.customerPhonePickupHelp,
    serviceHelp: language.customerPhoneServiceHelp,
    intlHelp: language.customerPhoneIntlHelp,
    intlPickupHelp: language.customerPhoneIntlPickupHelp,
    intlServiceHelp: language.customerPhoneIntlServiceHelp,
    exampleText: language.customerPhoneExampleText,
    placeholder: language.customerPhonePlaceholder,
    label: language.customerPhoneLabel,
  };
}

/**
 * What the field says for `country` (null: not known, the number names its own).
 * `meta` is the country's example (null when libphonenumber has none: the hint
 * then names no example).
 */
export function phoneHints(
  country: string | null,
  copy: PhoneHintCopy,
  meta: Pick<PhoneCountryMeta, "example" | "national"> | null,
): PhoneHints {
  if (country === "BD") {
    return {
      hints: { delivery: copy.help, pickup: copy.pickupHelp, none: copy.serviceHelp },
      placeholder: pageDigits(copy.placeholder),
    };
  }
  const example = meta?.example
    ? ` ${checkoutText(copy.exampleText, { example: pageDigits(meta.example) })}`
    : "";
  return {
    hints: {
      delivery: `${copy.intlHelp}${example}`,
      pickup: `${copy.intlPickupHelp}${example}`,
      none: `${copy.intlServiceHelp}${example}`,
    },
    placeholder: meta?.national ? pageDigits(meta.national) : copy.label,
  };
}

/** Writes the hint (its delivery, pickup and no-delivery sentences) and the placeholder for a country. */
export function showPhoneHints(input: HTMLInputElement, language: PhoneHintLanguage, country: string, meta: PhoneCountryMeta | null): void {
  const words = phoneHints(country, phoneHintCopy(language), meta);
  const help = document.getElementById("customerPhone-help");
  if (help) {
    const sentences = Array.from(help.children).filter((child) => child.tagName === "SPAN");
    if (sentences.length === 3) {
      sentences[0]!.textContent = words.hints.delivery;
      sentences[1]!.textContent = words.hints.pickup;
      sentences[2]!.textContent = words.hints.none;
    } else {
      help.textContent = words.hints.delivery;
    }
  }
  input.placeholder = words.placeholder;
}
