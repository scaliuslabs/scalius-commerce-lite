// The dashboard's one phone field in a form's schema: the customer editor, an
// address book entry, a new or edited order. Its messages say how to write the
// number (never a schema's own wording) and are read when validation runs, so
// they follow the language. Apart from the rule itself (~/lib/admin-phone):
// this brings zod.
import { z } from "zod";
import { translate } from "~/i18n";
import { phoneFieldMessages } from "~/i18n/phone-field";
import { phoneProblemKey, toE164Phone } from "~/lib/admin-phone";

/**
 * A phone field: E.164 out, or "" for an empty optional one. The server
 * applies the store's accepted-countries setting on save.
 */
export function adminPhoneSchema({ optional = false }: { optional?: boolean } = {}) {
  return z.string().transform((raw, context) => {
    if (!raw.trim()) {
      if (optional) return "";
      context.addIssue({ code: "custom", message: translate(phoneFieldMessages, "phoneRequired") });
      return z.NEVER;
    }
    const phone = toE164Phone(raw);
    if (phone) return phone;
    context.addIssue({ code: "custom", message: translate(phoneFieldMessages, phoneProblemKey(raw)) });
    return z.NEVER;
  });
}
