// The language a buyer shopped in, for a statement that reads their order or
// their record anyway: `language` on an order, and an app's message to them.
import { marketPresences, orders } from "@scalius/database/schema";
import { checkoutLanguageBaseCode } from "@scalius/shared/checkout-language-format";
import { sql, type AnyColumn, type SQLWrapper } from "drizzle-orm";
import { qualifiedColumn } from "../../utils/qualified-column";

/** The presence of a customer's latest order, inside a statement that reads the customer. */
export function latestOrderPresenceSql(customerId: AnyColumn) {
  // The outer customer column is qualified: bare, `id` would name the order's own id in here.
  return sql<string | null>`(
    SELECT latest_order.presence FROM ${orders} AS latest_order
    WHERE latest_order.customer_id = ${qualifiedColumn(customerId)} AND latest_order.deleted_at IS NULL
    ORDER BY latest_order.created_at DESC LIMIT 1
  )`;
}

/** The presence a buyer ordered on (`bn`, `en-in`), else the locale of the store's root (`buyerLanguage` reads either). */
export function buyerLocaleSql(presence: SQLWrapper) {
  return sql<string | null>`coalesce(${presence}, (SELECT root_presence.locale FROM ${marketPresences} AS root_presence
    WHERE root_presence.kind = 'subfolder' AND root_presence.value = '' LIMIT 1))`;
}

/** The language (`bn`) of a `buyerLocaleSql`: a presence and a locale both begin with it. */
export const buyerLanguage: (locale: string | null) => string = checkoutLanguageBaseCode;
