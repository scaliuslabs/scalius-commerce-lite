import { cartStore, commitNonLineCartState, MAX_CART_QUANTITY, normalizeDiscountCodes, type CartStore } from "@/store/cart";

/**
 * Takes back one change of the cart (undo): the units it took are added again, the units it added
 * leave, and the codes it dropped return. What the buyer did since then stays.
 */
export function undoCartChange(before: CartStore, after: CartStore): void {
  const current = cartStore.get();
  const items: CartStore["items"] = {};
  for (const key of new Set([...Object.keys(before.items), ...Object.keys(current.items)])) {
    const units = (cart: CartStore) => cart.items[key]?.quantity ?? 0;
    const quantity = Math.min(MAX_CART_QUANTITY, units(current) + units(before) - units(after));
    if (quantity > 0) items[key] = { ...(current.items[key] ?? before.items[key]!), quantity };
  }
  const dropped = before.discountCodes.filter((code) => !after.discountCodes.includes(code));
  const currency = current.currency ?? before.currency;
  commitNonLineCartState({
    ...current,
    items,
    discountCodes: normalizeDiscountCodes([...current.discountCodes, ...dropped]),
    ...(currency ? { currency } : {}),
    ...(before.accountCart ? { accountCart: true as const } : {}),
  });
}
