// What a phone staff typed is: a number of the store's country in any spacing
// and Bangla digits, or a full international number; saved as E.164. The phone
// metadata comes with it, so only what opens on a phone field, or is loaded when
// one opens, imports this. Showing or dialling a stored number needs neither
// (~/lib/phone-display, orderview/contact-links).
import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { phoneNamesItsCountry } from "@scalius/shared/phone-input";
import { translate } from "~/i18n";
import { phoneFieldMessages } from "~/i18n/phone-field";
import { getPhoneCountry } from "~/lib/store-time-zone";

/** The E.164 number for a typed phone, or null when it isn't one. */
export function toE164Phone(raw: string): string | null {
  try {
    return validateAndFormatPhone(raw, { country: getPhoneCountry() });
  } catch {
    return null;
  }
}

/** What is wrong with a typed phone, as a `formMessages` key: its country is not known, or it is not a number. */
export function phoneProblemKey(raw: string): "phoneCodeMissing" | "phoneInvalid" {
  return getPhoneCountry() === null && !phoneNamesItsCountry(raw) ? "phoneCodeMissing" : "phoneInvalid";
}

/** The message for a typed phone that can't be saved, or null (empty is the caller's to judge). */
export function adminPhoneError(raw: string): string | null {
  return raw.trim() && !toE164Phone(raw) ? translate(phoneFieldMessages, phoneProblemKey(raw)) : null;
}
