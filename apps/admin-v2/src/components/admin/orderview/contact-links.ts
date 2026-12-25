import { normalizeBdMobile } from "@scalius/shared/phone-input";
import { getPhoneCountry } from "~/lib/store-time-zone";

/** One-tap Call, WhatsApp and SMS links for a customer's phone. */
export function customerContactLinks(phone: string): { call: string; sms: string; whatsapp: string | null } {
  const dialable = phone.replace(/[^\d+]/g, "");
  // wa.me wants the international number without "+". Stored numbers carry their country code; an old one
  // without it is read only as Bangladesh's own mobile, in a store there. The phone rules are not for this:
  // their metadata would come with every order page (scripts/admin-route-graph.mjs).
  const international = dialable.startsWith("+") && dialable.length > 8 ? dialable : getPhoneCountry() === "BD" ? normalizeBdMobile(phone) : null;
  return {
    call: `tel:${dialable}`,
    sms: `sms:${dialable}`,
    whatsapp: international && `https://wa.me/${international.slice(1)}`,
  };
}
