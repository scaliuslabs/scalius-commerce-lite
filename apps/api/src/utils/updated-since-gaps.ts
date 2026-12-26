// What a list that takes `updatedSince` promises its follower, in the words of
// the parameter itself. A change is told only when the write that makes it moves
// the row's own time, so "none is missed" stands on the lists a test proves it
// for (routes/admin/updated-since-moves.d1.test.ts), and on no other.

/** Whatever these show moves the row: each has a test that says so. */
const PROVEN = ["orders.list", "order_margins.list", "products.list", "product_shipping_profiles.list"] as const;

/** What these show that changes without moving the row, and where an app hears of it. */
export const UPDATED_SINCE_GAPS = {
  "customers.list": "`totalOrders` and `lastOrderAt` (follow the orders)",
  "inventory_levels.list": "`stockVersion`, which a reservation moves too (a refused stock write answers the one of now)",
  "abandoned_checkouts.list": "that a checkout was abandoned or became an order (take the event `checkout.abandoned`)",
  "warranties.list": "the latest claim (read the record again)",
  "product_specs.list": "a value renamed or merged into another (follow `attribute_values.list`)",
} as const;

const KEEP = "Only records updated at or after this ISO 8601 time: keep the last `updatedAt` you saw to resume a sync.";

/** The words of a list nobody has checked beyond the record's own fields: they claim no more. */
export const UPDATED_SINCE = `${KEEP} A change of the record's own fields comes a few seconds after it is made; what it shows of other records may change without.`;

/** The words of a list that is proven, or whose gap is known. */
export function updatedSinceWords(list: (typeof PROVEN)[number] | keyof typeof UPDATED_SINCE_GAPS): string {
  return list in UPDATED_SINCE_GAPS
    ? `${KEEP} A change comes a few seconds after it is made. Not told: ${UPDATED_SINCE_GAPS[list as keyof typeof UPDATED_SINCE_GAPS]}.`
    : `${KEEP} A change comes a few seconds after it is made, so that none is missed.`;
}
