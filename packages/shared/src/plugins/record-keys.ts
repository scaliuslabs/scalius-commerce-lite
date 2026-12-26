// What names a record (packages/plugin-sdk/docs/commerce-hooks.md, "Keys"):
// the one list every declared read speaks, a function's, a buyer slot's and
// (inside a list's `where`) theirs too. A key is never a value the app
// passes: the platform fills it from what it knows for sure (who is signed
// in, which order the page shows, what the buyer answered). A key that names
// nothing (a guest, no order yet, an empty answer) reads no record at all,
// never everybody's.
// Part of the versioned plugin API.

import { z } from "zod";
import type { PluginFunctionPoint } from "./manifest";
import { STOREFRONT_UI_SLOT_PAGES, type StorefrontUiSlot } from "./storefront-protocol";

export const ATTRIBUTE_RECORD_KEY = /^attribute\.[a-z][a-z0-9_-]{0,47}$/;
/** The buyer's answers to one of the app's own line inputs: a seat, a time. */
export const LINE_INPUT_RECORD_KEY = /^line\.input\.[a-z][a-z0-9_-]{0,47}$/;
/** Attributes one composite key joins, and the separator between their values. */
export const RECORD_KEY_JOIN_MAX = 4;
export const RECORD_KEY_JOIN_SEPARATOR = ":";

const attributeKey = z.string().regex(ATTRIBUTE_RECORD_KEY, "Use attribute.<checkout attribute key>.");
export const joinedRecordKeySchema = z.object({ join: z.array(attributeKey).min(2).max(RECORD_KEY_JOIN_MAX) }).strict();

/** The keys that name one thing: what a list's `where` may match a field with (`{ key: "customer" }`). */
export const oneRecordKeySchema = z.union([
  z.enum(["customer", "order"]),
  z.string().regex(ATTRIBUTE_RECORD_KEY, "Use customer, order or attribute.<checkout attribute key>. A key that names several (line.variantId, discountCode) reads records by `key`, not a list."),
  joinedRecordKeySchema,
]);
export type OneRecordKey = z.infer<typeof oneRecordKeySchema>;

/**
 * The keys of a public page: what a section's or a product component's read
 * matches a field with. `product.brandId` and `product.categoryId` are the
 * shown product's own brand and category (a parent category is not matched).
 */
export const PAGE_RECORD_KEYS = ["product", "product.brandId", "product.categoryId", "collection", "category", "brand", "page"] as const;
export type PageRecordKey = (typeof PAGE_RECORD_KEYS)[number];
export const pageRecordKeySchema = z.enum(PAGE_RECORD_KEYS);

/** What the platform knows where a read runs. */
export interface RecordKeyFacts {
  customerId: string | null;
  /** The placed order the page shows; null at checkout, where there is none yet. */
  orderId?: string | null;
  /** The buyer's answer to one of the reading app's checkout attributes. */
  attribute(key: string): string | undefined;
}

/** `value` as a record id, or null when it cannot be one. */
export const recordId = (value: unknown): string | null =>
  typeof value === "string" && value.length >= 1 && value.length <= 128 && !/\p{Cc}/u.test(value) ? value : null;

/** The id a key names here, or null: then there is no record to read. */
export function recordKeyId(key: OneRecordKey, facts: RecordKeyFacts): string | null {
  if (key === "customer") return recordId(facts.customerId);
  if (key === "order") return recordId(facts.orderId);
  if (typeof key === "string") return recordId(facts.attribute(key.slice("attribute.".length)));
  // Every part answered, joined: a day and a window name one slot.
  const parts = key.join.map((part) => facts.attribute(part.slice("attribute.".length))?.trim() ?? "");
  return parts.every((part) => part.length > 0) ? recordId(parts.join(RECORD_KEY_JOIN_SEPARATOR)) : null;
}

/** Field types a list's `where` matches with a key: text, or a reference to that very thing. */
export function recordKeyFieldTypes(key: OneRecordKey): string[] {
  return ["single_line_text", ...(key === "customer" ? ["customer_reference"] : key === "order" ? ["order_reference"] : [])];
}

/** Where a declared read runs: a checkout function's point, or a buyer page's slot. */
export type RecordKeyPlace = { point: PluginFunctionPoint } | { slot: StorefrontUiSlot };

/** The points whose `commit` is written with the order: there `key: "order"` names the record the order will create. */
const ORDER_CREATING_POINTS: readonly string[] = ["cart.validate", "checkout.discounts"] satisfies PluginFunctionPoint[];

/** Why `key` can never name a record at `place`, or null when it can. `inList`: it is a value of a list's `where`. */
export function recordKeyMisplaced(key: unknown, place: RecordKeyPlace, inList: boolean): string | null {
  const page = "slot" in place ? STOREFRONT_UI_SLOT_PAGES[place.slot] : null;
  if (key === "discountCode" && "slot" in place && (page === "order" || page === "account")) return `\`discountCode\` names no record on ${place.slot}: codes are typed at checkout.`;
  if (typeof key === "string" && LINE_INPUT_RECORD_KEY.test(key) && page !== null && page !== "checkout") return `\`${key}\` names no record on ${(place as { slot: string }).slot}: line inputs are read at checkout.`;
  if (key !== "order") return null;
  if ("point" in place) {
    if (inList) return `\`order\` lists no record at ${place.point}: there is no order yet.`;
    return ORDER_CREATING_POINTS.includes(place.point) ? null
      : `\`order\` names no record at ${place.point}: there is no order yet, and only ${ORDER_CREATING_POINTS.join(" and ")} can create one.`;
  }
  return page === "order" ? null : `\`order\` names no record on ${place.slot}: that page shows no order.`;
}
