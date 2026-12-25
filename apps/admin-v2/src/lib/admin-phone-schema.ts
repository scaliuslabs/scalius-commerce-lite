// The dashboard's one phone rule for forms: the customer editor, an address
// book entry, a new or edited order. A number of the store's country in any
// spacing and Bangla digits, or a full international number; saved as E.164. Its messages say how to write the number (never a schema's own
// wording) and are read when validation runs, so they follow the language.
import { z } from "zod";
import { phoneNamesItsCountry, validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { translate } from "~/i18n";
import { formMessages } from "~/i18n/forms";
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

/**
 * A phone field: E.164 out, or "" for an empty optional one. The server
 * applies the store's accepted-countries setting on save.
 */
export function adminPhoneSchema({ optional = false }: { optional?: boolean } = {}) {
  return z.string().transform((raw, context) => {
    if (!raw.trim()) {
      if (optional) return "";
      context.addIssue({ code: "custom", message: translate(formMessages, "phoneRequired") });
      return z.NEVER;
    }
    const phone = toE164Phone(raw);
    if (phone) return phone;
    context.addIssue({ code: "custom", message: translate(formMessages, phoneProblemKey(raw)) });
    return z.NEVER;
  });
}

/** The message for a typed phone that can't be saved, or null (empty is the caller's to judge). */
export function adminPhoneError(raw: string): string | null {
  return raw.trim() && !toE164Phone(raw) ? translate(formMessages, phoneProblemKey(raw)) : null;
}
