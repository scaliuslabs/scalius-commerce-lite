/**
 * The row-mutation generator: random committed changes to any row of any
 * table, independent of the application's write sites. It proposes
 * schema-shaped values (enum members, flipped booleans, foreign keys to real
 * rows, shifted epochs, perturbed JSON documents, other rows' values) and
 * lets the database judge them: a CHECK, UNIQUE, FOREIGN KEY or trigger
 * refusal is retried with other values and counted, never ignored.
 *
 * Coverage is tracked per table and operation and per column, so a quick run
 * can assert that every registered table and column was actually changed.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Rng } from "./rng";
import { DVC_LAYOUT_IDS } from "./seed-store";
import type { ColumnModel, SchemaModel, TableModel } from "./schema-model";

export interface Mutation {
  readonly kind: "insert" | "update" | "delete";
  readonly table: string;
  readonly columns: readonly string[];
  readonly description: string;
  /**
   * Statements it ran, when more than one (a delete+insert reinsert): a
   * trigger of the first statement cannot see rows the second one writes,
   * so the trigger cross-check treats it as a batch.
   */
  readonly statements?: number;
}

export class MutationCoverage {
  readonly ops = new Map<string, number>();
  readonly columns = new Map<string, number>();
  readonly refusals = new Map<string, number>();

  record(mutation: Mutation): void {
    const op = `${mutation.table}:${mutation.kind}`;
    this.ops.set(op, (this.ops.get(op) ?? 0) + 1);
    if (mutation.kind === "update") {
      for (const column of mutation.columns) {
        const key = `${mutation.table}.${column}`;
        this.columns.set(key, (this.columns.get(key) ?? 0) + 1);
      }
    }
  }

  /** Count a committed change whatever made it (a service, a trigger, a cascade). */
  recordChange(change: { table: string; op: "insert" | "update" | "delete"; old: Readonly<Record<string, unknown>> | null; new: Readonly<Record<string, unknown>> | null }): void {
    const op = `${change.table}:${change.op}`;
    this.ops.set(op, (this.ops.get(op) ?? 0) + 1);
    if (change.op !== "update") return;
    for (const column of Object.keys(change.new!)) {
      if (String(change.new![column]) === String(change.old![column])) continue;
      const key = `${change.table}.${column}`;
      this.columns.set(key, (this.columns.get(key) ?? 0) + 1);
    }
  }

  refused(table: string, reason: string): void {
    const key = `${table}: ${reason.replace(/'[^']*'/g, "'…'").slice(0, 120)}`;
    this.refusals.set(key, (this.refusals.get(key) ?? 0) + 1);
  }

  /** Registered tables or columns never changed (the quick run requires none, bar the listed reasons). */
  gaps(model: SchemaModel): { ops: string[]; columns: string[]; noise: string[] } {
    const ops: string[] = [];
    const columns: string[] = [];
    const noise: string[] = [];
    for (const table of model.values()) {
      if (!table.registered) continue;
      for (const kind of ["insert", "update", "delete"]) {
        if (!this.ops.has(`${table.name}:${kind}`)) ops.push(`${table.name}:${kind}`);
      }
      for (const column of table.columns) {
        if (column.pk > 0) continue;
        if (this.columns.has(`${table.name}.${column.name}`)) continue;
        if (TRIGGER_OWNED_TABLES.has(table.name) || TRIGGER_OWNED_COLUMNS.has(`${table.name}.${column.name}`)) continue;
        columns.push(`${table.name}.${column.name}`);
        if (column.noise) noise.push(`${table.name}.${column.name}`);
      }
    }
    return { ops, columns, noise };
  }
}

type Row = Record<string, SQLInputValue | null>;

const ID_PREFIXES = /^(p|cat|col|brd|media|page|art|menu|nav|promo|ov|opt|v|pmed|attr|atv|atg|loc|zone|ship|tax|rate|lang|an|hero|pcode|pcond|peff|pred|prc|pcb|pbd|pav|o|oi|cus|oty|obj)_/;
const UNIQUE_HINT = /slug|sku|handle|code|barcode|name|key|path|normalized|checksum|token|value|label|title|filename|object_key/;
/** Codes of a fixed shape, shared by many rows: a changed one is refused, and none is unique alone. */
const SHARED_CODE = /^(?:country|currency)_code$/;
const MAX_ATTEMPTS = 12;
/**
 * Table operations no single-row write can perform, with the reason. Every
 * other registered table must see an insert, an update and a delete in a quick
 * run. (Columns: a non-noise column is covered by the generic "any visible
 * column" rule whatever its value; the hard requirement is that every NOISE
 * column changes at least once, since a noise column a route outputs is the
 * one way a registered table can go stale.)
 */
export const STRUCTURAL_OP_GAPS: Readonly<Record<string, string>> = {
  "category_closure:update": "trigger-owned: the category tree triggers only insert and delete closure rows",
  "gift_cards:delete": "durable records (gift_cards_delete_blocked trigger)",
};

/**
 * State the database's own triggers keep from other columns: the category
 * tree triggers derive `category_closure` and `categories.depth`/`path` from
 * `categories.parent_id`. The generator never writes them directly (a raw
 * clone or delete of a closure row is a store no write path can produce);
 * they change only through parent_id writes, category inserts and deletes.
 *
 * The same holds for the derived projections the registry exempts because
 * their sources' keys cover them: `product_facet_public_counts` (0138) and
 * `product_facet_scope_counts` (0174), kept by triggers on
 * product_facet_values and product_buyer_state and rebuilt only by
 * `rebuildCatalogProjections` (which advances `store`). A raw write to one
 * changes what a public read shows with no source change: a store no write
 * path produces, reported as a stale part of every reader (shop-all facets:
 * `/api/v1/products <- product_facet_public_counts`). Their sources are
 * written instead. `recommendation_order_products` is private: kept by
 * triggers on orders and order_items and read only by the background
 * recommendation refresh, never by a public read, so the generator leaves
 * it to those triggers as well. So is `object_totals`, what an app's records
 * add up to: only `ctx.objects.<type>.totals` reads it.
 */
export const TRIGGER_OWNED_TABLES: ReadonlySet<string> = new Set([
  "category_closure",
  "product_facet_public_counts",
  "product_facet_scope_counts",
  "recommendation_order_products",
  "object_totals",
]);
const TRIGGER_OWNED_COLUMNS: ReadonlySet<string> = new Set([
  // A facet row's SKU and product are its owner's, written together by the catalogue's own projection
  // (catalog-projections.ts); a SKU never changes its product. Moved alone, the row would name another product than
  // the one whose list shows it, and its deletion would advance the wrong key: a store no write path makes.
  "product_facet_values.product_id",
  "product_facet_values.variant_id",
  "categories.depth",
  "categories.path",
  // Identity: a trigger refuses every update (product_reviews_identity_immutable);
  // a review with another key is a new row, which inserts cover.
  "product_reviews.reviewer_key",
  // The app that wrote a review (0204): identity too, set only by an app review's insert.
  "product_reviews.app_id",
  // A gift card's identity and source: a trigger refuses every update (gift_cards_identity_immutable);
  // inserts cover them. Its balance is the ledger's projection (gift_cards_balance_projection_guard).
  ...["code_hash", "code_ciphertext", "code_last4", "currency_code", "initial_amount_minor", "source", "source_order_id",
    "source_order_item_id", "source_unit_index", "source_refund_attempt_id", "balance_minor"].map((column) => `gift_cards.${column}`),
]);

function writableByGenerator(table: string): boolean {
  return !MACHINERY_TABLES.has(table) && !TRIGGER_OWNED_TABLES.has(table);
}

/** The cache's own clock tables: never mutated (they are the instrument, not the subject). */
const MACHINERY_TABLES: ReadonlySet<string> = new Set(["cache_clock", "cache_dep"]);

export class RowMutator {
  private counter = 0;
  /** Review inserts so far: they alternate between a buyer's line review and an app's import. */
  private reviewInserts = 0;
  private idPool: Map<string, string[]> | null = null;
  /**
   * Each table's rows as seeded: the clone source of an insert into a table
   * a cascade has emptied (a product delete takes its translations with it),
   * which would otherwise never see an insert or an update again.
   */
  private readonly seeded = new Map<string, Row[]>();

  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly model: SchemaModel,
    private readonly rng: Rng,
    readonly coverage: MutationCoverage = new MutationCoverage(),
  ) {
    for (const table of model.values()) {
      if (table.columns.length > 0 && writableByGenerator(table.name)) this.seeded.set(table.name, this.rows(table.name, 20));
    }
  }

  /** Tables the generator may write, with a weight. */
  tableWeights(): Array<readonly [number, TableModel]> {
    const weights: Array<readonly [number, TableModel]> = [];
    for (const table of this.model.values()) {
      if (table.columns.length === 0 || !writableByGenerator(table.name)) continue;
      const weight = table.registered
        ? 10
        : table.exemptReason !== null
          ? 1
          : 0.5;
      weights.push([weight, table]);
    }
    return weights;
  }

  /** One random committed change, or null when every attempt was refused. */
  random(): Mutation | null {
    const table = this.rng.weighted(this.tableWeights());
    const kind = this.rng.weighted<Mutation["kind"]>([[6, "update"], [2, "insert"], [1, "delete"]]);
    if (kind === "update") return this.update(table.name);
    if (kind === "insert") return this.insert(table.name);
    return this.delete(table.name);
  }

  private rows(table: string, limit = 200): Row[] {
    const order = this.model.get(table)!.withoutRowid
      ? this.model.get(table)!.pkColumns.map((column) => `"${column}"`).join(", ")
      : "rowid";
    // The search index's fill boundaries (settings, category maintenance) are its triggers' machinery,
    // written only by 0219 and the fill (a random value would desynchronise the FTS5 index).
    const where = table === "settings" ? " WHERE category <> 'maintenance'" : "";
    return this.sqlite.prepare(`SELECT * FROM "${table}"${where} ORDER BY ${order} LIMIT ${limit}`).all() as Row[];
  }

  private pkWhere(table: TableModel, row: Row): { sql: string; values: SQLInputValue[] } {
    const columns = table.pkColumns.length > 0 ? table.pkColumns : table.columns.map((column) => column.name);
    return {
      sql: columns.map((column) => (row[column] === null ? `"${column}" IS NULL` : `"${column}" = ?`)).join(" AND "),
      values: columns.filter((column) => row[column] !== null).map((column) => row[column] as SQLInputValue),
    };
  }

  private run(sql: string, values: readonly SQLInputValue[]): number {
    return Number(this.sqlite.prepare(sql).run(...values).changes);
  }

  /** Update one row: one to three columns (or `column` alone when given). */
  update(tableName: string, column?: string, targetRow?: Row): Mutation | null {
    const table = this.model.get(tableName);
    if (!table || !writableByGenerator(tableName)) return null;
    if (tableName === "product_variant_option_values") return this.updateVariantOptionValue();
    const rows = targetRow ? [targetRow] : this.rows(tableName);
    if (rows.length === 0) return this.insert(tableName);
    const writable = table.columns.filter((each) => (each.pk === 0 || table.pkColumns.length > 1)
      && !TRIGGER_OWNED_COLUMNS.has(`${tableName}.${each.name}`));
    if (writable.length === 0) return null;
    let lastError = "";
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const row = this.rng.pick(rows);
      // A targeted column that the database refuses alone (a CHECK couples it
      // to another column) is retried with one or two companions.
      const targets = column
        ? [
          ...writable.filter((each) => each.name === column),
          ...(attempt >= 3 ? this.rng.sample(writable.filter((each) => each.name !== column), this.rng.int(1, 2)) : []),
        ]
        : this.rng.sample(writable, this.rng.weighted([[6, 1], [2, 2], [1, 3]]));
      if (targets.length === 0) return null;
      const assignments: string[] = [];
      const values: SQLInputValue[] = [];
      const changed: string[] = [];
      for (const target of targets) {
        const value = this.proposeValue(table, target, row[target.name] ?? null, rows);
        if (value === undefined) continue;
        assignments.push(`"${target.name}" = ?`);
        values.push(value);
        changed.push(target.name);
      }
      for (const target of [...changed]) {
        const companion = table.columns.find((each) => each.name === `normalized_${target}`);
        if (!companion || changed.includes(companion.name) || attempt % 2 === 1) continue;
        const value = values[changed.indexOf(target)];
        if (typeof value !== "string") continue;
        assignments.push(`"${companion.name}" = ?`);
        values.push(normalizeFor(companion.name, value));
        changed.push(companion.name);
      }
      if (tableName === "object_types" && changed.some((name) => name === "namespace" || name === "type")) {
        const next = { ...row, ...Object.fromEntries(changed.map((name, index) => [name, values[index]])) };
        assignments.push('"id" = ?');
        values.push(`oty_${next.namespace}.${next.type}`);
        changed.push("id");
      }
      if (assignments.length === 0) continue;
      const where = this.pkWhere(table, row);
      try {
        const changes = this.run(`UPDATE "${tableName}" SET ${assignments.join(", ")} WHERE ${where.sql}`, [...values, ...where.values]);
        if (changes === 0) continue;
        const mutation: Mutation = {
          kind: "update",
          table: tableName,
          columns: changed,
          description: `UPDATE ${tableName} SET ${changed.map((name, index) => `${name}=${preview(values[index])}`).join(", ")} WHERE ${describeRow(table, row)}`,
        };
        this.coverage.record(mutation);
        return mutation;
      } catch (error) {
        lastError = errorText(error);
        this.coverage.refused(tableName, lastError);
      }
    }
    void lastError;
    return null;
  }

  /**
   * A SKU's option assignment can only move to another value of the same axis
   * (the update guard refuses any other value, so a random foreign key almost
   * never lands). Re-point one assignment at a sibling value of its own axis,
   * so every seed can update this table.
   */
  private updateVariantOptionValue(): Mutation | null {
    const table = this.model.get("product_variant_option_values")!;
    const rows = this.rng.sample(this.rows("product_variant_option_values"), 12);
    // Earlier writes may have moved every axis with a sibling to another product, and then no assignment is
    // valid: the second round puts the axis back under the SKU's own product first, in one transaction.
    for (const restore of [false, true]) for (const row of rows) {
      const siblings = this.sqlite.prepare(
        "SELECT id FROM product_option_values WHERE option_definition_id = ? AND id != ? ORDER BY id",
      ).all(row.option_definition_id as string, row.option_value_id as string) as Array<{ id: string }>;
      for (const sibling of this.rng.sample(siblings, siblings.length)) {
        const where = this.pkWhere(table, row);
        this.sqlite.exec("SAVEPOINT dvc_assign");
        try {
          if (restore) {
            this.run("UPDATE product_option_definitions SET product_id = (SELECT product_id FROM product_variants WHERE id = ?) WHERE id = ?", [row.variant_id, row.option_definition_id] as SQLInputValue[]);
          }
          const changes = this.run(`UPDATE "product_variant_option_values" SET "option_value_id" = ? WHERE ${where.sql}`, [sibling.id, ...where.values]);
          if (changes === 0) throw new Error("row vanished");
          this.sqlite.exec("RELEASE dvc_assign");
          const mutation: Mutation = {
            kind: "update",
            table: "product_variant_option_values",
            columns: ["option_value_id"],
            description: `UPDATE product_variant_option_values SET option_value_id=${preview(sibling.id)} WHERE ${describeRow(table, row)}${restore ? ", its axis put back under its product" : ""}`,
            ...(restore ? { statements: 2 } : {}),
          };
          this.coverage.record(mutation);
          return mutation;
        } catch (error) {
          this.sqlite.exec("ROLLBACK TO dvc_assign; RELEASE dvc_assign");
          this.coverage.refused("product_variant_option_values", errorText(error));
        }
      }
    }
    return null;
  }

  /** Insert a clone of an existing row with fresh identity. */
  insert(tableName: string): Mutation | null {
    const table = this.model.get(tableName);
    if (!table || !writableByGenerator(tableName)) return null;
    if (tableName === "product_reviews") return this.insertReview();
    if (tableName === "store_languages") return this.insertStoreLanguage();
    if (tableName === "variant_components") return this.insertKitComponent();
    const current = this.rows(tableName);
    const rows = current.length > 0 ? current : this.seeded.get(tableName) ?? [];
    if (rows.length === 0) return null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const picked = this.rng.pick(rows);
      const source = { ...picked };
      this.counter += 1;
      const suffix = `x${this.counter}`;
      for (const column of table.columns) {
        const value = source[column.name];
        if (column.pk > 0) {
          if (table.pkColumns.length === 1 && column.shape === "integer" && !column.references) {
            source[column.name] = null; // rowid alias: let SQLite assign it
          } else if (column.references) {
            const alternative = this.foreignValue(column);
            if (alternative !== undefined) source[column.name] = alternative;
          } else if (typeof value === "string") {
            source[column.name] = `${value}${suffix}`;
          } else if (typeof value === "number") {
            source[column.name] = value + 1000 + this.counter;
          }
        } else if (attempt >= 2 && column.references && this.rng.chance(0.5)) {
          // Composite uniqueness (one primary image per product, one bundle per
          // quantity): re-point the clone to another parent.
          const alternative = this.foreignValue(column);
          if (alternative !== undefined) source[column.name] = alternative;
        } else if (attempt >= 4 && typeof value === "number" && column.shape === "integer" && column.enumValues === null) {
          source[column.name] = value + attempt;
        } else if (attempt > 0 && typeof value === "string" && UNIQUE_HINT.test(column.name) && !SHARED_CODE.test(column.name) && !column.references
          && column.enumValues === null && column.shape !== "json" && !looksLikeJson(value)) {
          source[column.name] = uniqueVariant(value, suffix);
        }
      }
      if (tableName === "object_types") {
        source.type = `${String(source.type).slice(0, 40)}_${suffix}`;
        source.id = `oty_${source.namespace}.${source.type}`;
      }
      if (tableName === "places" && attempt >= 4) {
        // The walk may have moved every parent a clone fits below (PLACE_PARENT_INVALID): a top-level place needs none.
        Object.assign(source, { level: 1, parent_id: null });
      }
      normalizeCompanions(table, source);
      if (tableName === "gift_cards") {
        // A card is born empty with its own code; its last four and currency keep their fixed shapes.
        Object.assign(source, { balance_minor: 0, code_hash: `${String(picked.code_hash)}_${suffix}`, code_last4: picked.code_last4, currency_code: picked.currency_code });
      }
      const columns = table.columns.map((column) => column.name).filter((name) => source[name] !== null || !table.columns.find((each) => each.name === name)!.pk);
      const values = columns.map((name) => source[name] ?? null) as SQLInputValue[];
      try {
        this.run(`INSERT INTO "${tableName}" (${columns.map((name) => `"${name}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, values);
        const mutation: Mutation = { kind: "insert", table: tableName, columns, description: `INSERT INTO ${tableName} clone ${describeRow(table, source)}` };
        this.coverage.record(mutation);
        this.idPool = null;
        return mutation;
      } catch (error) {
        this.coverage.refused(tableName, errorText(error));
      }
    }
    return this.reinsert(table, rows);
  }

  /**
   * Reviews require a matching fulfilled line; earlier parent mutations may
   * have removed every eligible one. Every other insert is an app's import
   * instead (`author_type = 'app'`, `app_id`, no line), the other shape a
   * published review takes onto a product page.
   */
  // Parent mutations can leave no eligible line; independent FK clones cannot
  // satisfy the review trigger's delivered-order/fulfilled-line relationship.
  private insertReview(): Mutation | null {
    const product = this.sqlite.prepare("SELECT id FROM products ORDER BY id LIMIT 1").get() as { id: string } | undefined;
    if (!product) return null;
    const suffix = `review_${++this.counter}`;
    const orderId = `o_${suffix}`;
    const lineId = `oi_${suffix}`;
    const id = `rev_generated_${this.counter}`;
    if (++this.reviewInserts % 2 === 0) {
      try {
        this.run(`INSERT INTO product_reviews (id, product_id, reviewer_key, author_type, app_id, author_display_name, rating, status, published_at)
          VALUES (?, ?, ?, 'app', 'acme.reviews', 'Imported buyer', 4, 'published', unixepoch())`, [id, product.id, `review:${id}`]);
        const mutation: Mutation = { kind: "insert", table: "product_reviews", columns: [], description: `INSERT INTO product_reviews ${id} imported by an app` };
        this.coverage.record(mutation);
        this.idPool = null;
        return mutation;
      } catch (error) {
        this.coverage.refused("product_reviews", errorText(error));
        return null;
      }
    }
    this.sqlite.exec("SAVEPOINT dvc_review");
    try {
      this.run(`INSERT INTO orders (id, customer_name, customer_phone, shipping_address, city, zone, status)
        VALUES (?, 'Harness buyer', '01700000999', 'Test road', 'city', 'zone', 'delivered')`, [orderId]);
      this.run(`INSERT INTO order_items (id, order_id, product_id, quantity, fulfilled_quantity)
        VALUES (?, ?, ?, 1, 1)`, [lineId, orderId, product.id]);
      this.run(`INSERT INTO product_reviews (id, product_id, order_id, order_item_id, reviewer_key,
        author_type, author_display_name, rating, status, published_at)
        VALUES (?, ?, ?, ?, ?, 'guest_receipt', 'Harness buyer', 5, 'published', unixepoch())`,
      [id, product.id, orderId, lineId, `rk_${suffix}`]);
      this.sqlite.exec("RELEASE dvc_review");
      const mutation: Mutation = { kind: "insert", table: "product_reviews", columns: [], description: `INSERT INTO product_reviews ${id} with fulfilled line` };
      this.coverage.record(mutation);
      this.idPool = null;
      return mutation;
    } catch (error) {
      this.sqlite.exec("ROLLBACK TO dvc_review; RELEASE dvc_review");
      this.coverage.refused("product_reviews", errorText(error));
      return null;
    }
  }

  /**
   * A kit component the database accepts (0224): the kit SKU holds no stock
   * and is no kit's component; the component is a live SKU that is no kit
   * itself; neither is a gift card; the kit has fewer than 20 items and not
   * this one yet. A clone of an existing row repeats its key, and a re-pointed
   * one lands on a SKU with stock, so the generic insert can never write one.
   */
  private insertKitComponent(): Mutation | null {
    const notGiftCard = (alias: string) => `NOT EXISTS (SELECT 1 FROM products AS gift WHERE gift.id = ${alias}.product_id AND gift.is_gift_card = 1)`;
    const kits = this.sqlite.prepare(`SELECT kit.id FROM product_variants AS kit
      WHERE kit.deleted_at IS NULL AND kit.stock = 0 AND kit.reserved_stock = 0 AND kit.preorder_stock = 0 AND ${notGiftCard("kit")}
        AND NOT EXISTS (SELECT 1 FROM variant_components AS part WHERE part.component_variant_id = kit.id)
        AND (SELECT count(*) FROM variant_components AS item WHERE item.kit_variant_id = kit.id) < 20
      ORDER BY kit.id`).all() as Array<{ id: string }>;
    if (kits.length === 0) return null;
    const kit = this.rng.pick(kits).id;
    const components = this.sqlite.prepare(`SELECT sku.id FROM product_variants AS sku
      WHERE sku.deleted_at IS NULL AND sku.id <> ? AND ${notGiftCard("sku")}
        AND NOT EXISTS (SELECT 1 FROM variant_components AS nested WHERE nested.kit_variant_id = sku.id)
        AND NOT EXISTS (SELECT 1 FROM variant_components AS taken WHERE taken.kit_variant_id = ? AND taken.component_variant_id = sku.id)
      ORDER BY sku.id`).all(kit, kit) as Array<{ id: string }>;
    if (components.length === 0) return null;
    const component = this.rng.pick(components).id;
    const position = (this.sqlite.prepare("SELECT count(*) AS n FROM variant_components WHERE kit_variant_id = ?").get(kit) as { n: number }).n;
    const quantity = this.rng.int(1, 5);
    try {
      this.run("INSERT INTO variant_components (kit_variant_id, component_variant_id, quantity, position) VALUES (?, ?, ?, ?)", [kit, component, quantity, position]);
      const mutation: Mutation = {
        kind: "insert", table: "variant_components", columns: ["kit_variant_id", "component_variant_id", "quantity", "position"],
        description: `INSERT INTO variant_components kit_variant_id="${kit}" component_variant_id="${component}" quantity=${quantity}`,
      };
      this.coverage.record(mutation);
      this.idPool = null;
      return mutation;
    } catch (error) {
      this.coverage.refused("variant_components", errorText(error));
      return null;
    }
  }

  /** A store language's key is a two-letter code: a clone's suffixed code never passes its CHECK. */
  private insertStoreLanguage(): Mutation | null {
    const taken = new Set((this.sqlite.prepare("SELECT locale FROM store_languages").all() as Array<{ locale: string }>).map((row) => row.locale));
    const free = ["de", "es", "fr", "hi", "ja", "ne", "ur", "zh"].filter((code) => !taken.has(code));
    if (free.length === 0) return null;
    const locale = this.rng.pick(free);
    const published = this.rng.chance(0.5) ? 1 : 0;
    try {
      this.run("INSERT INTO store_languages (locale, published) VALUES (?, ?)", [locale, published]);
      const mutation: Mutation = { kind: "insert", table: "store_languages", columns: ["locale", "published"], description: `INSERT INTO store_languages ${locale}` };
      this.coverage.record(mutation);
      this.idPool = null;
      return mutation;
    } catch (error) {
      this.coverage.refused("store_languages", errorText(error));
      return null;
    }
  }

  /**
   * When no clone is valid (a row whose identity a trigger or a composite key
   * ties to other rows), delete an existing row and insert it back in one
   * transaction: the insert (and delete) triggers fire on a real row.
   */
  private reinsert(table: TableModel, rows: readonly Row[]): Mutation | null {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const row = this.rng.pick(rows);
      const where = this.pkWhere(table, row);
      const columns = table.columns.map((column) => column.name);
      this.sqlite.exec("SAVEPOINT dvc_reinsert");
      try {
        if (this.run(`DELETE FROM "${table.name}" WHERE ${where.sql}`, where.values) === 0) throw new Error("row vanished");
        this.run(`INSERT INTO "${table.name}" (${columns.map((name) => `"${name}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          columns.map((name) => row[name] ?? null) as SQLInputValue[]);
        this.sqlite.exec("RELEASE dvc_reinsert");
        const mutation: Mutation = { kind: "insert", table: table.name, columns, description: `DELETE+INSERT ${table.name} ${describeRow(table, row)}`, statements: 2 };
        this.coverage.record(mutation);
        return mutation;
      } catch (error) {
        this.sqlite.exec("ROLLBACK TO dvc_reinsert; RELEASE dvc_reinsert");
        this.coverage.refused(table.name, `reinsert: ${errorText(error)}`);
      }
    }
    return null;
  }

  delete(tableName: string): Mutation | null {
    const table = this.model.get(tableName);
    if (!table || !writableByGenerator(tableName)) return null;
    const rows = this.rows(tableName);
    // Keep at least one row of each table so later updates have a target.
    if (rows.length <= 1) return this.insert(tableName);
    // Distinct rows in random order: a table whose rows are mostly still
    // referenced (media, restricted by foreign keys) still finds the
    // deletable one instead of retrying the same refused rows.
    for (const row of this.rng.sample(rows, Math.min(rows.length, 3 * MAX_ATTEMPTS))) {
      if (this.isLiveKitItem(tableName, row)) continue;
      const where = this.pkWhere(table, row);
      try {
        const changes = this.run(`DELETE FROM "${tableName}" WHERE ${where.sql}`, where.values);
        if (changes === 0) continue;
        const mutation: Mutation = { kind: "delete", table: tableName, columns: [], description: `DELETE FROM ${tableName} WHERE ${describeRow(table, row)}` };
        this.coverage.record(mutation);
        this.idPool = null;
        return mutation;
      } catch (error) {
        this.coverage.refused(tableName, errorText(error));
      }
    }
    return null;
  }

  /**
   * A SKU a kit holds, or its product, while that product is not in the trash. A SKU's row is deleted only with its
   * product (`buildPermanentProductDeleteBatch`), which must be in the trash (its revision guard), and the trash
   * already stopped the kit and queued its refresh. Deleted from a live product, the row would stop the kit with
   * nothing noted: a store no write path makes.
   */
  private isLiveKitItem(tableName: string, row: Row): boolean {
    if (tableName !== "product_variants" && tableName !== "products") return false;
    return this.sqlite.prepare(`SELECT 1 FROM product_variants AS sku
      INNER JOIN products AS product ON product.id = sku.product_id AND product.deleted_at IS NULL
      INNER JOIN variant_components AS part ON part.component_variant_id = sku.id
      WHERE sku.${tableName === "products" ? "product_id" : "id"} = ? LIMIT 1`).get(row.id as string) !== undefined;
  }

  // -------------------------------------------------------------------------
  // Values

  private ids(): Map<string, string[]> {
    if (this.idPool) return this.idPool;
    const pool = new Map<string, string[]>();
    for (const table of this.model.values()) {
      if (!table.registered || table.pkColumns.length !== 1) continue;
      const pk = table.columns.find((column) => column.name === table.pkColumns[0])!;
      if (pk.shape !== "text") continue;
      const ids = (this.sqlite.prepare(`SELECT "${pk.name}" AS id FROM "${table.name}" LIMIT 200`).all() as Array<{ id: string }>).map((row) => row.id);
      for (const id of ids) {
        const prefix = /^([a-z]+)_/.exec(id)?.[1] ?? "";
        const list = pool.get(prefix) ?? [];
        list.push(id);
        pool.set(prefix, list);
      }
    }
    this.idPool = pool;
    return pool;
  }

  private foreignValue(column: ColumnModel): SQLInputValue | undefined {
    const reference = column.references!;
    const rows = this.sqlite.prepare(`SELECT "${reference.column}" AS v FROM "${reference.table}" LIMIT 200`).all() as Array<{ v: SQLInputValue }>;
    if (rows.length === 0) return column.notNull ? undefined : null;
    if (!column.notNull && this.rng.chance(0.1)) return null;
    return this.rng.pick(rows).v;
  }

  /** A new value for one column of one row, or undefined when none is sensible. */
  proposeValue(table: TableModel, column: ColumnModel, current: SQLInputValue | null, rows: readonly Row[]): SQLInputValue | undefined {
    if (column.references) return this.foreignValue(column);
    if (!column.notNull && current !== null && this.rng.chance(0.08)) return null;
    if (column.enumValues) {
      const others = column.enumValues.filter((value) => value !== current);
      return others.length > 0 ? this.rng.pick(others) : undefined;
    }
    // A swatch colour its CHECK holds to #rrggbb: any other text is refused, so the column would go untested.
    if (column.hexColour) {
      const colour = () => `#${Array.from({ length: 6 }, () => "0123456789abcdef"[this.rng.int(0, 15)]).join("")}`;
      let next = colour();
      while (next === current) next = colour();
      return next;
    }
    // A thing's layout: one the theme holds, its default, or one it lost.
    if (column.layoutId) return this.rng.pick(DVC_LAYOUT_IDS.filter((id) => id !== current));
    // What a record adds to its type's totals: the triggers read it, so any other text is refused and the column would go untested.
    if (table.name === "object_records" && column.name === "totals_json") {
      return JSON.stringify([{ t: "kind:amount", k: `05${this.rng.pick(["61", "62"])}0001`, by: ["a"], s1: this.rng.int(1, 99_999), s2: 0, s3: 0, s4: 0 }]);
    }
    const peers = rows.map((row) => row[column.name]).filter((value) => value !== null && value !== current) as SQLInputValue[];
    if (column.shape === "boolean") return current === null ? 1 : Number(current) === 0 ? 1 : 0;
    if (current === null) {
      if (peers.length > 0) return this.rng.pick(peers);
      if (column.shape === "json") return "[]";
      if (column.shape === "timestamp") return 1_790_000_000 + this.rng.int(-10, 10) * 86_400;
      if (column.shape === "integer") return this.rng.int(0, 5);
      if (column.shape === "real") return this.rng.int(0, 500) / 10;
      return `seeded ${this.rng.int(1, 999)}`;
    }
    if (typeof current === "number" || typeof current === "bigint") {
      const value = Number(current);
      if (column.shape === "timestamp" || (value > 1_000_000_000 && value < 10_000_000_000)) {
        return value + this.rng.pick([-1, 1]) * this.rng.int(1, 12) * 43_200;
      }
      if (column.shape === "real") return Math.round(value * this.rng.pick([0.5, 0.9, 1.1, 2]) * 100) / 100;
      return this.rng.weighted<number>([
        [3, value + 1],
        [3, Math.max(0, value - 1)],
        [2, value + 10],
        [2, Math.round(value * 1.1) + 1],
        [1, 0],
        [1, this.rng.int(0, 12)],
        [peers.length > 0 ? 2 : 0, Number(this.rng.pick(peers.length > 0 ? peers : [0]))],
      ]);
    }
    if (typeof current === "string") {
      if (column.shape === "json" || looksLikeJson(current)) return this.perturbJson(current);
      if (ID_PREFIXES.test(current)) {
        const prefix = /^([a-z]+)_/.exec(current)![1]!;
        const alternatives = (this.ids().get(prefix) ?? []).filter((id) => id !== current);
        if (alternatives.length > 0 && this.rng.chance(0.7)) return this.rng.pick(alternatives);
      }
      return this.rng.weighted<string>([
        [peers.length > 0 ? 3 : 0, String(this.rng.pick(peers.length > 0 ? peers : [""]))],
        [3, uniqueVariant(current, `${this.rng.int(1, 99)}`)],
        [1, current.toUpperCase() === current ? current.toLowerCase() : current.toUpperCase()],
        [1, `${current} edited`],
        [1, current.slice(0, Math.max(1, Math.floor(current.length / 2)))],
      ]);
    }
    return undefined;
  }

  /** Change one leaf (or the shape) of a JSON document. */
  perturbJson(text: string): string {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      return `${text} `;
    }
    const leaves: Array<{ path: Array<string | number>; value: unknown }> = [];
    const walk = (value: unknown, path: Array<string | number>) => {
      leaves.push({ path, value });
      if (Array.isArray(value)) value.forEach((item, index) => walk(item, [...path, index]));
      else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
    };
    walk(document, []);
    const target = this.rng.pick(leaves.length > 1 ? leaves.slice(1) : leaves);
    const next = this.perturbLeaf(target.value);
    if (target.path.length === 0) return JSON.stringify(next);
    let parent = document as Record<string | number, unknown>;
    for (const key of target.path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
    const key = target.path[target.path.length - 1]!;
    if (next === REMOVE) {
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
    } else {
      parent[key] = next;
    }
    return JSON.stringify(document);
  }

  private perturbLeaf(value: unknown): unknown {
    if (typeof value === "boolean") return !value;
    if (typeof value === "number") return this.rng.pick([value + 1, Math.max(0, value - 1), value * 2, 0]);
    if (typeof value === "string") {
      if (ID_PREFIXES.test(value)) {
        const prefix = /^([a-z]+)_/.exec(value)![1]!;
        const alternatives = (this.ids().get(prefix) ?? []).filter((id) => id !== value);
        if (alternatives.length > 0) return this.rng.pick(alternatives);
      }
      return this.rng.weighted<unknown>([[4, `${value}x`], [1, ""], [1, REMOVE]]);
    }
    if (Array.isArray(value)) {
      if (value.length === 0) return value;
      return this.rng.weighted<unknown>([
        [2, value.slice(1)],
        [2, [...value].reverse()],
        [1, [...value, value[0]]],
        [1, REMOVE],
      ]);
    }
    if (value && typeof value === "object") return this.rng.chance(0.3) ? REMOVE : value;
    if (value === null) return this.rng.pick(["x", 1, true]);
    return value;
  }
}

const REMOVE = Symbol("remove");

/** The normalised twin of a text column (`normalized_code` is upper-case, the rest lower-case). */
function normalizeFor(column: string, value: string): string {
  const trimmed = value.trim().replace(/\s+/g, " ");
  return column === "normalized_code" ? trimmed.toUpperCase() : trimmed.toLowerCase();
}

function normalizeCompanions(table: TableModel, row: Row): void {
  for (const column of table.columns) {
    if (!column.name.startsWith("normalized_")) continue;
    const base = row[column.name.slice("normalized_".length)];
    if (typeof base === "string") row[column.name] = normalizeFor(column.name, base);
  }
}

function looksLikeJson(value: string): boolean {
  const first = value.trimStart()[0];
  if (first !== "{" && first !== "[") return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function uniqueVariant(value: string, suffix: string): string {
  if (/^[a-z0-9-]+$/.test(value)) return `${value}-${suffix}`.slice(0, 100);
  // snake_case identities (custom field keys) stay snake_case.
  if (/^[a-z][a-z0-9_]*$/.test(value)) return `${value}_${suffix}`.slice(0, 64);
  if (/^[A-Z0-9_-]+$/.test(value)) return `${value}${suffix}`.toUpperCase().slice(0, 50);
  return `${value} ${suffix}`;
}

function preview(value: unknown): string {
  const text = typeof value === "string" ? JSON.stringify(value) : String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function describeRow(table: TableModel, row: Row): string {
  const columns = table.pkColumns.length > 0 ? table.pkColumns : table.columns.slice(0, 2).map((column) => column.name);
  return columns.map((column) => `${column}=${preview(row[column])}`).join(" AND ");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
