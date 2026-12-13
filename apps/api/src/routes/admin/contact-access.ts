// Searching and filtering by buyer contact data (COMMERCE-HOOKS H5): an app
// may not look a buyer up by what it may not read. A list's email filter
// needs `read_customer_emails`, a phone filter `read_customer_phones`, and a
// free-text search the scope of what it matches (a phone, an email, or the
// names, emails and phones the text index holds). Without it the request is
// refused with 403 `contact_scope_required`, never silently widened or
// ignored. Nor may it set what it may not read: a write of a contact field
// (an order's contact or address) needs the same scope, refused the same way.
// Staff and the merchant's own agents read contact fields, so they may
// search by them and set them.
import type { Context } from "hono";
import { AppError } from "@scalius/core/errors";
import { isEmailSearch, isLikelyPhoneSearch } from "@scalius/core/utils/phone-search";
import type { ProtectedCustomerData } from "@scalius/shared/plugins/protected-data";
import type { PluginPrincipal } from "../../agent-access/types";

const SCOPE_OF: Record<ProtectedCustomerData, string> = {
  name: "read_customer_names",
  email: "read_customer_emails",
  phone: "read_customer_phones",
  address: "read_customer_addresses",
};

/** The categories the caller may not read: an app's ungranted ones; nothing for staff and agents. */
function hiddenCategories(c: Context): ReadonlySet<ProtectedCustomerData> {
  const plugin = c.get("pluginPrincipal") as PluginPrincipal | undefined;
  if (!plugin) return new Set();
  return new Set((Object.keys(SCOPE_OF) as ProtectedCustomerData[]).filter((category) => !plugin.protectedData.has(category)));
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (items: readonly string[]) => items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items.join("");

function refuse(parameter: string, categories: readonly ProtectedCustomerData[], action = "Searching or filtering by"): never {
  const scopes = categories.map((category) => SCOPE_OF[category]);
  throw new AppError(
    403,
    "contact_scope_required",
    `${action} ${parameter} needs the ${listed(scopes)} scope${scopes.length > 1 ? "s" : ""}.`,
    { parameter, scopes },
  );
}

/** Refuses a filter on a contact field the caller may not read. */
export function assertContactFilterAllowed(c: Context, parameter: string, category: ProtectedCustomerData): void {
  if (hiddenCategories(c).has(category)) refuse(parameter, [category]);
}

/**
 * The contact categories a free-text order or customer search reads: a phone
 * written any way, a whole email, or a word of the names, emails and phones
 * in the text index.
 */
export function contactSearchCategories(term: string): ProtectedCustomerData[] {
  const value = term.trim();
  if (!value) return [];
  if (isLikelyPhoneSearch(value)) return ["phone"];
  if (isEmailSearch(value)) return ["email"];
  return ["name", "email", "phone"];
}

/** Refuses a free-text search over contact data the caller may not read. */
export function assertContactSearchAllowed(c: Context, parameter: string, term: string | null | undefined): void {
  if (!term) return;
  const hidden = hiddenCategories(c);
  if (hidden.size === 0) return;
  const missing = contactSearchCategories(term).filter((category) => hidden.has(category));
  if (missing.length > 0) refuse(parameter, missing);
}

/**
 * Refuses a write of contact fields the caller may not read: `fields` names
 * each body field it sets with its category. One refusal names every field
 * and scope missing, so the app learns all it needs at once.
 */
export function assertContactWriteAllowed(c: Context, fields: ReadonlyArray<readonly [field: string, category: ProtectedCustomerData]>): void {
  const hidden = hiddenCategories(c);
  if (hidden.size === 0) return;
  const missing = fields.filter(([, category]) => hidden.has(category));
  if (missing.length === 0) return;
  const categories = [...new Set(missing.map(([, category]) => category))];
  refuse([...new Set(missing.map(([field]) => field))].join(", "), categories, "Setting");
}

/** The flat fields of an order details edit that set the delivery or billing address. */
const ORDER_ADDRESS_FIELDS = [
  "shippingCountryCode", "shippingAddress", "shippingAddressLine2", "shippingDependentLocality", "shippingLocality",
  "shippingAdminArea", "shippingPostalCode", "shippingCompany", "city", "zone", "area",
  "billingSameAsShipping", "billingCountryCode", "billingCompany", "billingAddress", "billingAddressLine2",
  "billingDependentLocality", "billingLocality", "billingAdminArea", "billingPostalCode",
] as const;

/** The contact fields a flat order details edit (`dashboard.orders.update_details`) sets, each with its category. */
export function orderDetailsContactWrites(input: Readonly<Record<string, unknown>>): Array<readonly [string, ProtectedCustomerData]> {
  const writes: Array<readonly [string, ProtectedCustomerData]> = [];
  if (input.customerName !== undefined) writes.push(["customerName", "name"]);
  if (input.customerEmail !== undefined) writes.push(["customerEmail", "email"]);
  if (input.customerPhone !== undefined) writes.push(["customerPhone", "phone"]);
  if (input.billingName !== undefined) writes.push(["billingName", "name"]);
  for (const field of ORDER_ADDRESS_FIELDS) if (input[field] !== undefined) writes.push([field, "address"]);
  return writes;
}
