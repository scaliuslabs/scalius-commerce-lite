/**
 * Test-only: what every batch of the store must keep, read from the batch itself as each test database is sent it.
 *
 * A database that runs writes beside each other (PostgreSQL, Turso's concurrent mode) shows a batch what was committed,
 * never what another is about to commit. What a batch decides on it has therefore written, or holds (`holdRows`), before
 * it asks. D1 runs one batch after the other and would never show a miss, so the rule is read here, on every suite:
 *
 * 1. A guard reads only tables the batch wrote or held (in a batch that waits for its rows, `waitsForRows`: before it), or
 *    rows that stand behind one (`STANDS_BEHIND`), or what may change the moment after (`ONE_WAY`).
 * 2. Whoever writes a row of an order (`OF_AN_ORDER`) writes or holds the order in the same batch.
 * 3. A waiting batch that writes a product's filter values holds the row the filter counts stand behind (`holdNamed`).
 * 4. A batch with holds is sent by `safeBatch`, which leaves them out here.
 *
 * Never import this from Worker code.
 */
import { appendFileSync } from "node:fs";
import { statementTables, writtenTable } from "../read-observer";
import { waitsForRows } from "../waiting-writes";

/** Rows of one order: who holds the order has them all (packages/core/src/modules/order-kernel/order-rows.ts). */
const OF_AN_ORDER = new Set([
  "order_items", "order_payments", "payment_plans", "payment_disputes", "cod_tracking", "refund_attempts", "order_refunds", "order_refund_lines",
  "order_refund_charges", "refund_gift_card_settlements", "order_withheld_units", "order_returns", "order_return_lines", "delivery_shipments",
  "order_fulfillments", "order_fulfillment_lines", "order_holds", "order_invoices", "order_tax_snapshots", "order_discount_allocations", "order_events",
  "order_charges", "order_amendments",
]);
/** A payment page or a private link may end by itself; a new one is the order's to allow. */
const OPENS_ON_AN_ORDER = /^\s*insert into "?(?:payment_session_attempts|order_receipts)\b/i;

/** Rows never written without one of the rows named: who holds that one has them. */
const STANDS_BEHIND: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries([...OF_AN_ORDER, "payment_session_attempts", "order_receipts"].map((table) => [table, ["orders"]])),
  // A place's units move with the SKU's counters, by the ledger's trigger.
  inventory_levels: ["product_variants"],
  inventory_movements: ["product_variants", "orders"],
  // A key is loaded, revoked and handed out with its pool held (digital/licence-keys.ts).
  digital_licence_keys: ["digital_assets", "product_variants"],
  digital_assets: ["product_variants"],
  // A save of a product holds its SKUs first (product-admin/aggregate-revision.ts).
  products: ["product_variants"],
  // Whoever gives a product a value writes the attribute first (its trigger on PostgreSQL, postgres-trigger-holds.ts).
  product_attribute_values: ["product_attributes"],
  // Who shows a file in a text, and who claims one for deletion, write one row first (media-references/reference-guard.ts).
  media: ["checkout_fences"],
  // A change of the tax settings holds one row for them all (`holdNamed`).
  ...Object.fromEntries(["tax_settings", "tax_classes", "tax_regions", "tax_rates"].map((table) => [table, ["checkout_fences"]])),
};

/**
 * What a guard may ask without a hold, and why that is right: it may change the moment after, and the batch then counts
 * as made just before that change. Never something whose own writer asks for what this batch writes.
 */
const ONE_WAY: Readonly<Record<string, readonly string[]>> = {
  // An order counts as placed just before an edit of what it was priced from, or of the places its channel sells from.
  CHECKOUT_FENCE_MOVED: ["checkout_fences"],
  INVENTORY_RESERVATION_CONFLICT: ["inventory_locations", "sales_channel_locations", "orders", "order_items"],
  // The keys asked are the order's own, handed out and taken back with the order held.
  ORDER_INVENTORY_CONFLICT: ["inventory_locations", "digital_licence_keys"],
  // An order of an untracked SKU counts as placed just before the SKU went: it keeps what it was sold as.
  OPTION_MATRIX_RETIRE_CONFLICT: ["orders", "order_items"],
  VARIANT_DELETE_CONFLICT: ["orders", "order_items"],
  // A product's SKUs are made and priced by saves that write the product too, as these do.
  GIFT_CARD_PRODUCT_RULES: ["product_variants"],
  PRODUCT_SELLABLE_PRICE: ["product_variants"],
  // A policy saved in the same moment is for the next one.
  AUTO_FULFIL_ELIGIBILITY_CHANGED: ["settings"],
  SUPPORT_REQUEST_ELIGIBILITY_CHANGED: ["settings"],
  // A provider's word that arrives while a refund is claimed waits for that refund to end.
  REFUND_CLAIM_CONFLICT: ["webhook_events"],
  // A parcel names its courier by a foreign key: a booking and the courier's removal meet there.
  DELIVERY_PROVIDER_IN_RECOVERY: ["delivery_shipments", "orders"],
  // A record written on the type before its change is found by the walk that builds what the change adds (objects/build.ts).
  OBJECT_TYPE_CHANGED: ["object_types"],
  APP_OBJECT_TYPE_CHANGED: ["object_types"],
  // A field, or a record it names, changed in the same moment counts as changed just after: neither asks for the values.
  CUSTOM_FIELD_GUARD_FAILED: ["custom_field_definitions", "object_types", "object_records", "products", "product_variants", "collections"],
  // An entry saved while its app goes is one more left behind, and goes with the app's data.
  PLUGIN_KV_APP_GONE: ["plugin_installations"],
  // An install takes the record of what the last removal left, which these writes change too.
  APP_DATA_INSTALLED: ["plugin_installations"],
  // The first order says that the store is set up; nothing takes that back.
  STORE_SETUP_DONE: ["orders"],
  // What was translated is the text as it stood just before the edit.
  TRANSLATION_SOURCE_CONFLICT: ["navigation_menus", "navigation_menu_publication_items", "product_option_definitions", "products", "categories", "collections", "pages", "brands"],
  // What a person may see is asked as it stands; the alert itself is only ever read or pruned.
  STAFF_ALERT_CLEAR_CONFLICT: ["user", "permissions", "user_permissions", "user_roles", "role_permissions"],
  STAFF_ALERT_NOT_FOUND: ["user", "permissions", "user_permissions", "user_roles", "role_permissions", "staff_alert_inbox"],
  // Two editors of one translation, one of its texts and one of its address: both stand.
  TRANSLATION_REVISION_CONFLICT: ["localized_slugs", "translations"],
};

/** A write that changes nothing (`holdRows`). */
const HOLD = /^update "(\w+)" set "(\w+)" = "\1"\."\2" where /i;
const GUARD = /json_extract\('\{\}', '([A-Z_][A-Z0-9_]*)'\)/;

/** The rules a batch breaks, each in one line; none for a batch that keeps them. */
export function brokenBatchRules(statements: readonly string[]): string[] {
  const broken: string[] = [];
  const waits = waitsForRows(statements);
  const has = new Set<string>();
  // On a snapshot a row counts wherever it is written: the batch fails whole when somebody else changed it.
  if (!waits) for (const sql of statements) { const table = writtenTable(sql); if (table) has.add(table); }
  for (const sql of statements) {
    const table = writtenTable(sql);
    const marker = GUARD.exec(sql)?.[1];
    if (marker) {
      const read = statementTables(sql).filter((name) => name !== table && !has.has(name) && !STANDS_BEHIND[name]?.some((row) => has.has(row))
        && !ONE_WAY[marker]?.includes(name) && !name.startsWith("json_"));
      if (read.length > 0) broken.push(`${waits ? "waiting" : "snapshot"}: ${marker} asks ${read.join(", ")}, which this batch neither wrote nor held${waits ? " before it" : ""}`);
    }
    if (!table) continue;
    if ((OF_AN_ORDER.has(table) || OPENS_ON_AN_ORDER.test(sql)) && !has.has("orders")) broken.push(`${waits ? "waiting" : "snapshot"}: ${table} is written without its order`);
    if (waits && table === "product_facet_values" && !has.has("checkout_fences")) broken.push("waiting: product_facet_values is written, and the filter counts with it, before holdNamed(db, \"facets\")");
    has.add(table);
  }
  return broken;
}

const collect = process.env.SCALIUS_BATCH_RULES_LOG;

/** Refuses a batch that breaks a rule; `sent`: as a database without holds is sent it. */
export function checkBatchRules(statements: readonly string[], sent: readonly string[] = []): void {
  const broken = brokenBatchRules(statements);
  if (sent.some((sql) => HOLD.test(sql))) broken.push("sent with its holds: send it with safeBatch");
  if (broken.length === 0) return;
  if (collect) {
    Error.stackTraceLimit = 80;
    const stack = (new Error().stack ?? "").split("\n").map((line) => /worktrees\/orders\/((?:packages|apps|plugins)\/[^:)]+:\d+)/.exec(line)?.[1]).filter((file) => file && !/packages\/database\/src|node_modules/.test(file));
    const worker = Reflect.get(globalThis, "__vitest_worker__") as { filepath?: string } | undefined;
    appendFileSync(collect, `${JSON.stringify({ broken, statements: statements.map((sql) => `${writtenTable(sql) ?? "read"}${GUARD.exec(sql) ? `[${GUARD.exec(sql)![1]}]` : ""}`), stack, test: worker?.filepath?.replace(/.*worktrees\/orders\//, "") })}\n`);
    return;
  }
  throw new Error(`This batch may be wrong beside another writer (packages/database/src/testing/batch-rules.ts):\n${broken.join("\n")}`);
}
