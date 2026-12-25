import { toE164Phone } from "~/lib/admin-phone-schema";

/** One-tap Call, WhatsApp and SMS links for a customer's phone. */
export function customerContactLinks(phone: string): { call: string; sms: string; whatsapp: string | null } {
  const dialable = phone.replace(/[^\d+]/g, "");
  // wa.me wants the international number without "+". One left in an unfinished
  // checkout may lack its country code: it is the store's country's, or no link.
  const international = dialable.startsWith("+") && dialable.length > 8 ? dialable : toE164Phone(phone);
  return {
    call: `tel:${dialable}`,
    sms: `sms:${dialable}`,
    whatsapp: international && `https://wa.me/${international.slice(1)}`,
  };
}
