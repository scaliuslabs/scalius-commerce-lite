// A guest who gave their phone and e-mail to two apps, each time as they liked
// to write them, beside others who are not them. One walk for both databases.
import type { Database } from "@scalius/database/client";
import { createObjectType, writeObjectRecords } from "../../objects";
import { objectTypeDeclarationSchema } from "@scalius/shared/plugins/objects";

export const GUEST_ORDER = `
  INSERT INTO customers (id, name, phone, email, origin) VALUES ('cus_salma', 'Salma', '+8801711111111', 'salma@example.com', 'order');
  INSERT INTO orders (id, customer_id, customer_name, customer_phone, customer_email, customer_whatsapp, shipping_phone, requires_shipping, status, payment_method, created_at, updated_at)
    VALUES ('ord_salma', 'cus_salma', 'Salma', '+8801711111111', 'salma@example.com', '+4915112345678', '+8801733333333', 0, 'delivered', 'cod', 1, 1);`;

const text = (key: string, contact?: { onErase: "delete" | "clear" }) => ({ key, name: key, type: "single_line_text" as const, ...(contact ? { contact } : {}) });
const WAITING = objectTypeDeclarationSchema.parse({ name: "Waiting", fields: [text("contact", { onErase: "delete" }), text("product")], indexes: ["contact"] });
const SELLERS = objectTypeDeclarationSchema.parse({ name: "Sellers", fields: [text("email", { onErase: "clear" }), text("shop")], indexes: [["email", "shop"], ["shop", "email"]], unique: ["email"] });
const NOTES = objectTypeDeclarationSchema.parse({ name: "Notes", fields: [text("phone")] });

/** Their own, in the spellings people use. */
const HERS = { dashes: "01711-111111", bangla: "০১৭১১ ১১১ ১১১", country: "+880 1711 111111", no_plus: "8801711111111", mail: " Salma@Example.com ", german: "0151 12345678" };
/** Somebody else's: another number, the parcel's recipient, the same end in another country, no contact at all. */
const OTHERS = { another: "01722-222222", recipient: "+8801733333333", abroad: "+49 1711111111", short: "111111", words: "ask at the shop", mail: "salma@example.org" };

export async function giveAppsTheirContacts(db: Database): Promise<void> {
  const owner = { kind: "plugin", pluginId: "acme.restock" } as const;
  for (const [type, declaration] of Object.entries({ waiting: WAITING, sellers: SELLERS, notes: NOTES })) await createObjectType(db, { ...declaration, type }, owner);
  const put = (object: string, id: string, record: object) => ({ op: "put" as const, object, id, record });
  await writeObjectRecords(db, "acme.restock", (name) => ({ waiting: WAITING, sellers: SELLERS, notes: NOTES })[name]!, [
    ...Object.entries(HERS).map(([id, contact]) => put("waiting", `hers_${id}`, { contact, product: "Lamp" })),
    ...Object.entries(OTHERS).map(([id, contact]) => put("waiting", `other_${id}`, { contact, product: "Lamp" })),
    put("waiting", "other_empty", { product: "Lamp" }),
    put("sellers", "hers", { email: "salma@example.com", shop: "Salma's lamps" }),
    put("sellers", "other", { email: "karim@example.com", shop: "Karim's lamps" }),
    // A field without the mark is the app's to erase.
    put("notes", "unmarked", { phone: "+8801711111111" }),
  ]);
}

/** What stays once she is erased, record by record. */
export const AFTER = [
  ["notes", "unmarked", { phone: "+8801711111111" }],
  ["sellers", "hers", { shop: "Salma's lamps" }],
  ["sellers", "other", { email: "karim@example.com", shop: "Karim's lamps" }],
  ...["other_abroad", "other_another", "other_empty", "other_mail", "other_recipient", "other_short", "other_words"].map((id) =>
    ["waiting", id, { ...(id === "other_empty" ? {} : { contact: OTHERS[id.slice(6) as keyof typeof OTHERS] }), product: "Lamp" }]),
];
export { SELLERS };
