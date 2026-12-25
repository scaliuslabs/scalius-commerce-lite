/**
 * The cart a checkout saves before its order (`abandoned_checkouts`): one
 * shape for the storefront that sends it, the stored snapshot and everyone
 * who reads it (the dashboard, apps, the recovery link). It keeps what the
 * buyer put together (options, inputs, purchase options, codes), so a cart
 * brought back is the cart they left; every price is priced again.
 */
import { CART_LINE_INPUT_LIMITS, LINE_PROPERTY_INPUT_LIMITS, linePropertyInputOf, normalizeLinePurchaseOptions } from "./line-identity";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "./order-limits";

const MAX_OPTIONS = 10;
const MAX_DISCOUNT_CODES = 10;
const MAX_AMOUNT = 1_000_000_000_000;

/** A buyer input on a saved line: its answer, and the label the buyer read. */
export interface SavedCartProperty {
  key: string;
  value: string;
  label: string;
  revision?: string;
}

export interface SavedCartLine {
  /** The product. */
  id: string;
  variantId?: string;
  slug?: string;
  name: string;
  quantity: number;
  /** One unit as the buyer saw it, in major units of the checkout's currency. */
  price: number;
  imageMediaId?: string;
  /** The variant's option values, as the cart names them. */
  options?: Array<{ name: string; label: string }>;
  properties?: SavedCartProperty[];
  /** The apps' ways to buy the line, by id. */
  purchaseOptions?: Array<{ id: string }>;
  freeDelivery?: boolean;
}

export interface SavedCart {
  items: SavedCartLine[];
  totalAmount: number;
  /** The codes the buyer applied. */
  discountCodes: string[];
  /** Off the items, as the store last priced the cart. */
  discountAmount: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, max) || undefined : undefined;
}

function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(MAX_AMOUNT, value) : undefined;
}

function list<T>(value: unknown, max: number, read: (entry: Record<string, unknown>) => T | null): T[] {
  return (Array.isArray(value) ? value.slice(0, max) : []).flatMap((entry) => {
    const found = record(entry);
    const kept = found ? read(found) : null;
    return kept ? [kept] : [];
  });
}

function property(entry: Record<string, unknown>): SavedCartProperty | null {
  const key = text(entry.key, 160);
  // An answer is kept whole or not at all: a cut engraving is another engraving.
  if (!key || typeof entry.value !== "string" || !entry.value || entry.value.length > LINE_PROPERTY_INPUT_LIMITS.valueLength) return null;
  return { ...linePropertyInputOf({ key, value: entry.value, revision: entry.revision }), label: text(entry.label, 120) ?? key };
}

/** Reads a cart as a checkout sends or stored it: well-formed lines and bounded facts, nothing else. */
export function readSavedCart(value: unknown): SavedCart {
  const cart = record(value);
  let inputsLeft: number = CART_LINE_INPUT_LIMITS.valueCharacters;
  const items = list(cart?.items, MAX_ORDER_LINES, (item): SavedCartLine | null => {
    const id = text(item.id, 160);
    const name = text(item.name, 255);
    const price = amount(item.price);
    const quantity = typeof item.quantity === "number" ? Math.floor(item.quantity) : 0;
    if (!id || !name || price === undefined || !(quantity >= 1 && quantity <= MAX_LINE_QUANTITY)) return null;
    const variantId = text(item.variantId, 160);
    const slug = text(item.slug, 200);
    const imageMediaId = text(item.imageMediaId, 160);
    const options = list(item.options, MAX_OPTIONS, (option) => {
      const optionName = text(option.name, 100);
      const label = text(option.label, 200);
      return optionName && label ? { name: optionName, label } : null;
    });
    const properties = list(item.properties, LINE_PROPERTY_INPUT_LIMITS.entries, property)
      .filter((entry) => (inputsLeft -= entry.value.length) >= 0);
    const chosen = normalizeLinePurchaseOptions(list(item.purchaseOptions, MAX_OPTIONS, (option) => text(option.id, 200) ?? null));
    return {
      id,
      ...(variantId ? { variantId } : {}),
      ...(slug ? { slug } : {}),
      name,
      quantity,
      price,
      ...(imageMediaId ? { imageMediaId } : {}),
      ...(options.length > 0 ? { options } : {}),
      ...(properties.length > 0 ? { properties } : {}),
      ...(chosen.ok && chosen.options.length > 0 ? { purchaseOptions: chosen.options.map((id) => ({ id })) } : {}),
      ...(typeof item.freeDelivery === "boolean" ? { freeDelivery: item.freeDelivery } : {}),
    };
  });
  const codes = Array.isArray(cart?.discountCodes) ? cart.discountCodes : [];
  return {
    items,
    totalAmount: amount(cart?.totalAmount) ?? items.reduce((total, item) => total + item.price * item.quantity, 0),
    discountCodes: [...new Set(codes.flatMap((code) => text(code, 100) ?? []))].slice(0, MAX_DISCOUNT_CODES),
    discountAmount: amount(cart?.discountAmount) ?? 0,
  };
}
