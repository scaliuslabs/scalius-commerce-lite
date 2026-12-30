/**
 * Test-only: what every batch of the store must keep, read from the batch itself as each test database is sent it.
 *
 * A database that runs writes beside each other (PostgreSQL, Turso's concurrent mode) shows a batch what was committed,
 * never what another is about to commit. What a batch decides on it has therefore written, or holds (`holdRows`), before
 * it asks. D1 runs one batch after the other and would never show a miss, so the rule is read here, on every suite:
 *
 * 1. A guard reads only tables the batch wrote or held (in a batch that waits for its rows, `waitsForRows`: before it), or
 *    rows that stand behind one (`STANDS_BEHIND`), or what may change the moment after (`ONE_WAY`).
 * 2. Whoever writes a row of an order (`OF_AN_ORDER`) writes or holds the order in the same batch: a write sent alone writes none
 *    (`checkSentAlone`).
 * 3. A waiting batch that writes a product's filter values holds the row the filter counts stand behind (`holdNamed`).
 * 4. A guard that there are at most so many (`(SELECT count(*) …) < n`) stands behind a held row (`holdNamed(db, "caps")`),
 *    or one that every such batch writes (`COUNTED_BEHIND`): neither of two writers that add a row changes what the other counted.
 * 5. In a waiting batch the order's update names it by its id. One that asks again what the guard asked may find it changed,
 *    write nothing, and leave the rest of the batch saved.
 * 6. A batch with holds is sent by `safeBatch`, which leaves them out here.
 *
 * Never import this from Worker code.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { statementTables, writtenTable } from "../read-observer";
import { waitsForRows } from "../waiting-writes";

/** Rows of one order: who holds the order has them all (packages/core/src/modules/order-kernel/order-rows.ts). */
const OF_AN_ORDER = new Set([
  "order_items", "order_payments", "payment_plans", "payment_disputes", "cod_tracking", "refund_attempts", "order_refunds", "order_refund_lines",
  "order_refund_charges", "refund_gift_card_settlements", "order_withheld_units", "order_returns", "order_return_lines", "delivery_shipments",
  "order_fulfillments", "order_fulfillment_lines", "order_holds", "order_invoices", "order_tax_snapshots", "order_discount_allocations", "order_events",
  "order_charges", "order_amendments", "order_line_messages", "order_discount_reductions",
]);
/** A payment page, a private link or a buyer's request may end by itself; a new one is the order's to allow. */
const OPENED_ON_AN_ORDER = ["payment_session_attempts", "order_receipts", "order_support_requests"];
const OPENS_ON_AN_ORDER = new RegExp(`^\\s*insert into "?(?:${OPENED_ON_AN_ORDER.join("|")})\\b`, "i");

/** Rows never written without one of the rows named: who holds that one has them. */
const STANDS_BEHIND: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries([...OF_AN_ORDER, ...OPENED_ON_AN_ORDER].map((table) => [table, ["orders"]])),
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
  // An agent's key ends with its grant; one renewed in the same moment was used just before.
  agent_credentials: ["agent_grants"],
  // Every change of who may do what moves one number (auth/rbac/access-step.ts).
  ...Object.fromEntries(["user_roles", "user_permissions", "role_permissions", "roles"].map((table) => [table, ["system_kv"]])),
  // How many there are: whoever adds one holds the row of the caps.
  ...Object.fromEntries(["markets", "store_languages", "price_lists", "delivery_zones", "buyer_uploads"].map((table) => [table, ["checkout_fences"]])),
  plugin_customer_roles: ["customers"],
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
  // An order holds units at a counter with their SKU written, which this batch has by the time it asks.
  POS_LOCATION_STOCK_SHORT: ["orders"],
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
  // One that must be new is inserted under its key, which takes one of two.
  APP_OBJECT_TYPE_CHANGED: ["object_types", "object_records"],
  // A field, or a record it names, changed in the same moment counts as changed just after: neither asks for the values.
  CUSTOM_FIELD_GUARD_FAILED: ["custom_field_definitions", "object_types", "object_records", "products", "product_variants", "collections"],
  // An entry saved while its app goes is one more left behind, and goes with the app's data.
  PLUGIN_KV_APP_GONE: ["plugin_installations"],
  // An install takes the record of what the last removal left, which these writes change too.
  APP_DATA_INSTALLED: ["plugin_installations"],
  // A row under an event's old key is from before the exact ones: none is made any more.
  WEBHOOK_EVENT_LEGACY_KEY_HELD: ["webhook_events"],
  // The first order says that the store is set up; nothing takes that back.
  STORE_SETUP_DONE: ["orders"],
  // What was translated is the text as it stood just before the edit.
  TRANSLATION_SOURCE_CONFLICT: ["navigation_menus", "navigation_menu_publication_items", "product_option_definitions", "products", "categories", "collections", "pages", "brands"],
  // What a person may see is asked as it stands; the alert itself is only ever read or pruned.
  STAFF_ALERT_CLEAR_CONFLICT: ["user", "permissions", "user_permissions", "user_roles", "role_permissions"],
  STAFF_ALERT_NOT_FOUND: ["user", "permissions", "user_permissions", "user_roles", "role_permissions", "staff_alert_inbox"],
  // Somebody invited is so from before they could sign in.
  TWO_FACTOR_DISABLE_CONFLICT: ["admin_invitations"],
  // What an agent is given while it is cut off is of no use: whoever answers or fetches it asks for the live grant again.
  AGENT_APPROVAL_AUTHORITY_INACTIVE: ["agent_grants", "agent_credentials"],
  AGENT_BROWSER_HANDOFF_AUTHORITY_INACTIVE: ["agent_grants", "agent_credentials"],
  AGENT_ARTIFACT_AUTHORITY_INACTIVE: ["agent_grants", "agent_credentials"],
  // Two editors of one translation, one of its texts and one of its address: both stand.
  TRANSLATION_REVISION_CONFLICT: ["localized_slugs", "translations"],
};

/**
 * What a guard asks of the one row its own batch adds, or changes, by its key: the second of two such writers waits there,
 * and on a snapshot runs again. A batch that waits writes it before it asks, or it would write over the first.
 */
const OWN_KEY: Readonly<Record<string, readonly string[]>> = {
  SETTINGS_REVISION_CONFLICT: ["settings"],
  THEME_REVISION_CONFLICT: ["theme_settings_drafts", "theme_settings"],
  STAFF_ACCESS_MOVED: ["system_kv"],
  APP_GIFT_CARD_DAILY_LIMIT: ["system_kv"],
  CHECKOUT_ATTEMPT_ATOMIC_COMMIT_CONFLICT: ["checkout_attempts"],
  OBJECT_CONFLICT: ["object_records"],
};

/** Limits whose every batch writes one row, which so stands for the count: the table counted, and that row's. */
const COUNTED_BEHIND: Readonly<Record<string, { counted: string; row: string }>> = {
  // The app's own count of its open jobs (apps/api/src/plugins/jobs.ts).
  APP_JOBS_RUNNING_LIMIT: { counted: "bulk_runs", row: "system_kv" },
};

/** A write that changes nothing (`holdRows`). */
const HOLD = /^update "(\w+)" set "(\w+)" = "\1"\."\2" where /i;
const NAMED_HOLD = /^\s*insert into "checkout_fences"/i;
const CAP = /\(\s*SELECT\s+count\(\*\)[\s\S]*\)\s*<=?\s/i;
const INSERT = /^\s*(?:insert|replace)\b/i;
const GUARD = /json_extract\('\{\}', '([A-Z_][A-Z0-9_]*)'\)/;

/** The update of an order that asks more than its revision: rows beside it, which its guard asked about at an earlier moment. */
const ASKS_AGAIN = /^\s*update "orders" set[\s\S]* where [\s\S]*"orders"\."version" = (?:\?|\$\d+)[\s\S]*\bselect\b/i;
const GUARDS_ORDER = /"orders"\."version" = (?:\?|\$\d+)/;

/** The rules a batch breaks, each in one line; none for a batch that keeps them. */
export function brokenBatchRules(statements: readonly string[]): string[] {
  const broken: string[] = [];
  const waits = waitsForRows(statements);
  const has = new Set<string>();
  // What a guard may ask itself: rows changed or held. A row that is only added keeps nobody from adding another, so it
  // answers no count and no "there is none".
  const settled = new Set<string>();
  const holds = statements.some((sql) => HOLD.test(sql) || NAMED_HOLD.test(sql));
  const written = (sql: string, table: string) => { has.add(table); if (!INSERT.test(sql)) settled.add(table); };
  let guarded = false;
  // On a snapshot a row counts wherever it is written: the batch fails whole when somebody else changed it.
  if (!waits) for (const sql of statements) { const table = writtenTable(sql); if (table) written(sql, table); }
  for (const sql of statements) {
    const table = writtenTable(sql);
    const marker = GUARD.exec(sql)?.[1]?.replace(/_\d+$/, "");
    const behind = marker ? COUNTED_BEHIND[marker] : undefined;
    const counts = behind !== undefined && settled.has(behind.row);
    if (marker) {
      const read = statementTables(sql).filter((name) => name !== table && !settled.has(name) && !STANDS_BEHIND[name]?.some((row) => has.has(row))
        && !ONE_WAY[marker]?.includes(name) && !(counts && name === behind?.counted) && !(has.has(name) && OWN_KEY[marker]?.includes(name)) && !name.startsWith("json_"));
      if (read.length > 0) broken.push(`${waits ? "waiting" : "snapshot"}: ${marker} asks ${read.join(", ")}, which this batch neither wrote nor held${waits ? " before it" : ""}`);
    }
    if (waits && marker) guarded ||= GUARDS_ORDER.test(sql);
    if (guarded && ASKS_AGAIN.test(sql)) broken.push("waiting: the order's update asks again what its guard asked: name the order by its id");
    if (marker && !holds && !counts && CAP.test(sql)) broken.push(`${waits ? "waiting" : "snapshot"}: ${marker} counts rows for a limit, and no row is held for it`);
    if (!table) continue;
    if ((OF_AN_ORDER.has(table) || OPENS_ON_AN_ORDER.test(sql)) && !has.has("orders")) broken.push(`${waits ? "waiting" : "snapshot"}: ${table} is written without its order`);
    if (waits && table === "product_facet_values" && !has.has("checkout_fences")) broken.push("waiting: product_facet_values is written, and the filter counts with it, before holdNamed(db, \"facets\")");
    written(sql, table);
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

/** The files of tests and what they are built from, whose own rows nobody else writes meanwhile. */
const seeds = new Map<string, string>();
const camel = (table: string) => table.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
/** Whether the running test's own file writes the table: its seeds are no write of the store. */
function ownSeed(table: string): boolean {
  const { filepath } = (Reflect.get(globalThis, "__vitest_worker__") ?? {}) as { filepath?: string };
  if (!filepath) return true;
  if (!seeds.has(filepath)) seeds.set(filepath, readFileSync(filepath, "utf8"));
  return new RegExp(`\\((?:schema\\.)?${camel(table)}\\)|(?:insert into|update|delete from) "?${table}\\b`, "i").test(seeds.get(filepath)!);
}

/** When the store last asked a courier about a parcel, stamped on many at once: no command of an order asks for it. */
const STAMP = /^update "delivery_shipments" set "last_checked" = (?:\?|CASE [^,]+ END) where /i;

/**
 * Refuses a write sent alone that breaks a rule. It can hold nothing, so it writes no row of an order: a payment row
 * slipped in beside a cancel made that cancel save half of what it does.
 */
export function checkSentAlone(sql: string): void {
  const table = writtenTable(sql);
  if (table === null || STAMP.test(sql) || / where 0$/i.test(sql)) return;
  const broken = brokenBatchRules([sql]);
  if (broken.length > 0 && !ownSeed(table)) throw new Error(`This write may be wrong beside another writer (packages/database/src/testing/batch-rules.ts): send it with writeOrderRow.\n${broken.join("\n")}\n${sql.slice(0, 200)}`);
}
