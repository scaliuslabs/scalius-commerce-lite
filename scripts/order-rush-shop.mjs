// The shop order-rush.mjs sells from: its throwaway keys, what it sells, and its books. The keys are no secret: a
// database it prepared holds only made-up buyers.

export const SCALIUS_SECRET = "order-rush-throwaway-secret-with-more-than-32-characters";
export const CREDENTIAL_ENCRYPTION_KEY = btoa("0123456789abcdef0123456789abcdef");
export const ADDRESSES = { storefrontUrl: "https://shop.example.com", apiUrl: "https://api.example.com", dashboardUrl: "https://admin.example.com" };
/** The one app that hears of every order. The buyers' processes answer for it: nothing leaves the machine. */
export const LISTENER_URL = "https://listener.example.com/orders";

/** The products on sale, one variant each, at a whole number of taka (cash on delivery collects no less). */
export const PRODUCTS = 4_000;
export const PRICE = 500;
export const productId = (index) => `rush_p_${index}`;
export const variantId = (index) => `rush_v_${index}`;
/** Where every order goes and how. */
export const PLACE = { city: "rush_city", zone: "rush_zone", shippingMethodId: "rush_courier" };
/** Every buyer of a run carries the run's name; every run's name starts so. */
export const RUN = "Order Rush ";

/** What a merchant sets on the first day: the currency and who sends the mail. */
export const OWN_SETTINGS = `INSERT INTO settings (id, key, value, type, category) VALUES
  ('rush_currency', 'document', '{"currencyCode":"BDT","currencySymbol":"৳","usdExchangeRate":"1"}', 'json', 'currency'),
  ('rush_email', 'document', '{"provider":"cloudflare","sender":"shop@example.com","resendApiKey":""}', 'json', 'email')`;

const SHELVES = [
  `INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES
    ('rush_city', 'Dhaka', 'BD', 1, NULL, '{}', '{}', 1), ('rush_zone', 'Gulshan', 'BD', 2, 'rush_city', '{}', '{}', 1) ON CONFLICT DO NOTHING`,
  "INSERT INTO delivery_zones (id, name) SELECT 'rush_dz', 'Bangladesh' WHERE NOT EXISTS (SELECT 1 FROM delivery_zone_regions WHERE country_code = 'BD') ON CONFLICT DO NOTHING",
  "INSERT INTO delivery_zone_regions (country_code, zone_id) SELECT 'BD', 'rush_dz' WHERE NOT EXISTS (SELECT 1 FROM delivery_zone_regions WHERE country_code = 'BD')",
  `INSERT INTO shipping_methods (id, name, fee_minor, kind, zone_id)
    SELECT 'rush_courier', 'Courier', 6000, 'delivery', zone_id FROM delivery_zone_regions WHERE country_code = 'BD' LIMIT 1 ON CONFLICT DO NOTHING`,
  "INSERT INTO categories (id, name, slug, status) VALUES ('rush_cat', 'Order rush', 'order-rush', 'published') ON CONFLICT DO NOTHING",
  `INSERT INTO products (id, name, slug, price_minor, category_id, is_active)
    SELECT 'rush_p_' || n, 'Rush product ' || n, 'rush-product-' || n, ${PRICE * 100}, 'rush_cat', 1 FROM generate_series(0, ${PRODUCTS - 1}) AS n ON CONFLICT DO NOTHING`,
  `INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, fulfillment_kind)
    SELECT 'rush_v_' || n, 'rush_p_' || n, 'RUSH-' || n, ${PRICE * 100}, 0, 1, 1, 'physical' FROM generate_series(0, ${PRODUCTS - 1}) AS n ON CONFLICT DO NOTHING`,
];

const one = async (client, sql, params) => (await client.query(sql, params)).rows[0];
const number = async (client, sql, params) => Number((await one(client, sql, params)).n);

/** What a database holds before a run touches it. */
export async function lookAt(client) {
  const tables = await number(client, "SELECT count(*) AS n FROM pg_tables WHERE schemaname = 'public'");
  const store = (await one(client, "SELECT to_regclass('public.orders') IS NOT NULL AND to_regclass('public.product_variants') IS NOT NULL AS store")).store;
  if (!store) return { tables, store, prepared: null, listening: false, foreignOrders: 0, foreignProducts: 0 };
  return {
    tables,
    store,
    // The digest of the schema this tool created there; null when somebody else did.
    prepared: /^order-rush (\w+)$/.exec((await one(client, "SELECT obj_description('public.orders'::regclass, 'pg_class') AS mark")).mark ?? "")?.[1] ?? null,
    listening: await number(client, "SELECT count(*) AS n FROM webhook_subscriptions WHERE url = $1", [LISTENER_URL]) > 0,
    foreignOrders: await number(client, "SELECT count(*) AS n FROM orders WHERE NOT starts_with(customer_name, $1)", [RUN]),
    foreignProducts: await number(client, "SELECT count(*) AS n FROM products WHERE NOT starts_with(id, 'rush_p_')"),
  };
}

/** Why a run must not use a database, or null. `fresh` and `anyStore` are what the person said on the command line. */
export function refusal(found, digest, { fresh = false, anyStore = false } = {}) {
  if (found.tables === 0) return null;
  if (!found.store) return "it holds tables that are no store's. Give an empty database.";
  const foreign = found.foreignOrders + found.foreignProducts > 0 || found.prepared === null;
  const holds = found.foreignOrders + found.foreignProducts > 0
    ? `it holds ${found.foreignOrders} orders and ${found.foreignProducts} products this tool did not create`
    : "it holds a store this tool did not create";
  if (fresh) return foreign ? `${holds}, and --fresh would delete them. Give an empty database.` : null;
  if (foreign) return anyStore ? null : `${holds}. A run adds thousands of made-up orders: give an empty database, or a copy of a store with --any-store.`;
  if (found.prepared !== digest) return "it was prepared by another version of the store, or not to the end. Add --fresh to build it again, or give an empty database.";
  return null;
}

/** Empties a database this tool prepared. */
export async function emptyDatabase(client) {
  const { rows } = await client.query("SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname = 'public'");
  await client.query(`DROP TABLE ${rows.map(({ name }) => name).join(", ")} CASCADE`);
  await client.query("DROP SCHEMA IF EXISTS scalius_compat CASCADE");
}

/** Says in the database that this tool made it, from which schema: `lookAt` reads it. */
export async function markPrepared(client, digest) {
  await client.query(`COMMENT ON TABLE orders IS 'order-rush ${digest}'`);
}

/** Puts the products on the shelf, each with `stock` units free to sell. */
export async function fillShelves(client, stock) {
  for (const statement of SHELVES) await client.query(statement);
  await client.query("UPDATE product_variants SET stock = reserved_stock + $1 WHERE starts_with(id, 'rush_v_') AND stock <> reserved_stock + $1", [stock]);
  await client.query("ANALYZE");
}

/** Units free to sell, by variant: what the books compare. */
export async function shelfCount(client) {
  const { rows } = await client.query("SELECT id, stock - reserved_stock AS free FROM product_variants WHERE starts_with(id, 'rush_v_')");
  return new Map(rows.map(({ id, free }) => [id, Number(free)]));
}

/**
 * The books of a run in one database, read when its last buyer has left: `answered` is every order id a buyer was
 * given, `before` the shelf when the first one came. Each line is what must be, what is, and whether they agree.
 */
export async function checkBooks(client, { run, answered, before }) {
  const after = await shelfCount(client);
  const { rows: sold } = await client.query(`SELECT item.variant_id AS id, sum(item.quantity) AS units FROM order_items AS item
    JOIN orders ON orders.id = item.order_id WHERE orders.customer_name = $1 GROUP BY item.variant_id`, [run]);
  const units = new Map(sold.map((row) => [row.id, Number(row.units)]));
  const wrong = [...before].filter(([id, free]) => free - (after.get(id) ?? Number.NaN) !== (units.get(id) ?? 0));
  const written = await number(client, "SELECT count(*) AS n FROM orders WHERE customer_name = $1", [run]);
  const missing = await number(client, "SELECT count(*) AS n FROM unnest($1::text[]) AS answer(id) WHERE NOT EXISTS (SELECT 1 FROM orders WHERE orders.id = answer.id AND customer_name = $2)", [answered, run]);
  const events = await one(client, `SELECT count(*) AS n, count(DISTINCT resource_id) AS orders, count(*) FILTER (WHERE event_outbox.status <> 'dispatched') AS waiting
    FROM event_outbox JOIN orders ON orders.id = event_outbox.resource_id WHERE topic = 'order.created' AND customer_name = $1`, [run]);
  const twice = await number(client, "SELECT count(*) AS n FROM (SELECT order_number FROM orders GROUP BY order_number HAVING count(*) > 1 OR order_number IS NULL) AS repeated");
  const total = (map) => [...map.values()].reduce((sum, value) => sum + value, 0);
  return {
    lines: [
      { rule: "orders written equal orders answered", expected: new Set(answered).size, found: written, ok: written === answered.length && new Set(answered).size === answered.length && missing === 0 },
      { rule: "stock gone equals stock sold, product by product", expected: total(units), found: total(before) - total(after), ok: wrong.length === 0 },
      { rule: "no product below zero", expected: 0, found: [...after.values()].filter((free) => free < 0).length, ok: [...after.values()].every((free) => free >= 0) },
      { rule: "no order number twice", expected: 0, found: twice, ok: twice === 0 },
      { rule: "one event an order", expected: written, found: Number(events.n), ok: Number(events.n) === written && Number(events.orders) === written },
    ],
    eventsWaiting: Number(events.waiting),
    unitsSold: total(units),
  };
}

/** The server and how much the database holds, for the result. */
export async function sizes(client) {
  const { server, ...settings } = await one(client, `SELECT current_setting('server_version') AS server, current_setting('shared_buffers') AS shared_buffers,
    current_setting('max_connections') AS max_connections, current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
  return {
    server,
    settings,
    bytes: await number(client, "SELECT pg_database_size(current_database()) AS n"),
    orders: await number(client, "SELECT count(*) AS n FROM orders"),
    products: await number(client, "SELECT count(*) AS n FROM products"),
    customers: await number(client, "SELECT count(*) AS n FROM customers"),
  };
}
