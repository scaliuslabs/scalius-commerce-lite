// Whether an ordinary buyer (a guest, nobody the merchant named) can pay at
// this store at all. One answer for Home's setup list, Settings → Payments and
// the cart's and checkout's words, so the dashboard never calls a store ready
// that refuses every order. Browser-safe, no dependencies.

/** A payment method that is on and ready, as the checkout configuration lists it. */
export interface ListedPaymentMethod {
  id?: string;
  flow?: string;
  /** The delivery countries it serves; absent or `any`: every country. */
  countries?: "any" | readonly string[];
}

/** Pay later (the invoice, an app's deferred method): offered only to signed-in buyers the merchant or an app names. */
export function isPayLaterMethod(method: ListedPaymentMethod): boolean {
  return method.flow === "deferred" || method.id === "net_terms";
}

/** The methods open to every buyer; with a `country`, those that serve a delivery there. */
export function openPaymentMethods<Method extends ListedPaymentMethod>(methods: readonly Method[], country?: string | null): Method[] {
  return methods.filter((method) => !isPayLaterMethod(method)
    && (!country || !method.countries || method.countries === "any" || method.countries.includes(country)));
}
