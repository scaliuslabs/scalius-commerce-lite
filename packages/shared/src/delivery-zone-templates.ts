// The Dhaka-centric starting delivery charges (Settings → Shipping's suggested
// setups, and the Bangladesh step of the new-store setup), in taka. One table,
// so the charges the dashboard shows are the ones the zones get.
//
// Why these numbers: they are what a courier charges a merchant for a parcel
// up to 1 kg (Pathao from ৳60 inside Dhaka and ৳70 for 0.5–1 kg; Paperfly's
// published card ৳70 same city, ৳110 suburbs, ৳130 rest of the country),
// so a new store does not pay part of every delivery out of its margin. They
// are starting values: the merchant sees them before they are added and edits
// them like any rate.

export type DeliveryZoneTemplate = "dhaka_two_zone" | "dhaka_three_zone";

export const DELIVERY_ZONE_TEMPLATES: readonly DeliveryZoneTemplate[] = ["dhaka_two_zone", "dhaka_three_zone"];

/** A template's charges in major units: inside Dhaka, near Dhaka (three zones only), outside Dhaka. */
export interface DeliveryZoneTemplateFees {
    inside: number;
    near?: number;
    outside: number;
}

export const DELIVERY_ZONE_TEMPLATE_FEES: Readonly<Record<DeliveryZoneTemplate, Readonly<DeliveryZoneTemplateFees>>> = {
    dhaka_two_zone: { inside: 70, outside: 130 },
    dhaka_three_zone: { inside: 70, near: 110, outside: 130 },
};
