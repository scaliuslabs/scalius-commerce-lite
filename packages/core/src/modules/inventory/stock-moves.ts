// The one way a SKU's counters move: by so much, in the database.
//
// Three statements, whatever the number of moves, in this order:
//
//  1. The counters: each SKU's by all its moves together. On a database whose
//     writers run beside each other, one statement a SKU, in the order of their
//     ids: the write waits for the row, and two orders of the same SKUs never
//     wait for each other in a circle.
//  2. The guard, which so sees each SKU as it is now, with everything that was
//     committed while the batch waited: the counters allow every move, and what
//     else the caller asks for.
//  3. The ledger: each move's row, worked out from what the counters were left
//     at. Nothing outside the database works a counter out, so nothing has to be
//     read again because a stranger's order moved it meanwhile.
//
// Put them last in their batch: until it commits, the SKU's other buyers wait.
//
// "Set the count to N" is a move by the difference to a number that was read:
// ask in `allowed` that the number is still that one.
import { inventoryMovements, products, productVariants } from "@scalius/database/schema";
import { buildBatchGuard, type Database } from "@scalius/database/client";
import { registeredSnapshotWrites } from "@scalius/database/provider";
import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { jsonRowInteger, jsonRowText } from "../../utils/json-row-set";
import type { InventoryLedgerPool } from "./ledger-v2";
import { defaultInventoryLocationIdSql } from "./locations";

export type StockMoveType =
  | "reserved" | "preorder_reserved" | "released" | "deducted" | "preorder_deducted" | "restored"
  | "adjusted" | "received" | "transfer_out" | "transfer_in" | "transfer_lost";

export interface StockMove {
  /** The movement's id: a move made twice under one id is refused by the ledger's key. */
  id: string;
  variantId: string;
  type: StockMoveType;
  /** Units as the ledger keeps them: a release and a transfer out are negative, an adjustment has its own sign. */
  quantity: number;
  pool?: InventoryLedgerPool;
  orderId?: string | null;
  reservationGeneration?: number | null;
  /** Where physical units move; the default location when a move of them names none. */
  locationId?: string | null;
  notes?: string | null;
  createdBy?: string | null;
}

/** What a move adds to each counter: the ledger's own rule (trigger `inventory_movements_ledger_v2_insert_semantics`). */
export function stockMoveDelta({ type, quantity, pool = "regular" }: Pick<StockMove, "type" | "quantity" | "pool">): { stock: number; reserved: number; preorder: number } {
  switch (type) {
    case "reserved":
    case "released":
    case "preorder_reserved":
      return { stock: 0, reserved: quantity, preorder: pool === "preorder" ? 0 - quantity : 0 };
    case "deducted":
    case "preorder_deducted":
      return { stock: pool === "regular" ? 0 - quantity : 0, reserved: 0 - quantity, preorder: 0 };
    case "transfer_lost":
      return { stock: 0, reserved: 0, preorder: 0 };
    default:
      return { stock: pool === "regular" ? quantity : 0, reserved: 0, preorder: pool === "preorder" ? quantity : 0 };
  }
}

/** The moving SKU's row and its product's, as `allowed` reads them (its counters are already moved). */
export const movedSku = {
  id: sql.raw('"product_variants"."id"'),
  productId: sql.raw('"product_variants"."product_id"'),
  stock: sql.raw('"product_variants"."stock"'),
  reservedStock: sql.raw('"product_variants"."reserved_stock"'),
  preorderStock: sql.raw('"product_variants"."preorder_stock"'),
  stockVersion: sql.raw('"product_variants"."stock_version"'),
};

/** One SKU's own value of `perSku`, inside `allowed`. */
export const movedInteger = (key: string): SQL => jsonRowInteger("moving", key);
export const movedText = (key: string): SQL => jsonRowText("moving", key);

interface StockMoveOptions {
  /** The guard's marker: the counters, or `allowed`, refuse the moves. */
  marker: string;
  /** What must hold for each SKU after its counters moved, besides counters that stay whole (`movedSku`, `movedInteger`). */
  allowed?: SQL;
  /** Values of a SKU `allowed` compares with. */
  perSku?: (variantId: string) => Record<string, string | number | null>;
}

export function stockMoveStatements(db: Database, moves: readonly StockMove[], { marker, allowed, perSku }: StockMoveOptions): BatchItem<"sqlite">[] {
  if (moves.length === 0) return [];
  // From the last move back: what the later ones of a SKU add is what its row stands above this one's after.
  const later = new Map<string, { s: number; r: number; p: number; n: number; sl: number; rl: number; pl: number }>();
  const rows: Record<string, unknown>[] = [];
  for (const move of [...moves].reverse()) {
    const { stock, reserved, preorder } = stockMoveDelta(move);
    const seen = later.get(move.variantId) ?? { s: 0, r: 0, p: 0, n: 0, sl: 0, rl: 0, pl: 0 };
    rows.unshift({
      m: move.id, v: move.variantId, o: move.orderId ?? null, t: move.type, q: move.quantity, l: move.locationId ?? null,
      note: move.notes ?? null, by: move.createdBy ?? null, pool: move.pool ?? "regular", g: move.reservationGeneration ?? null,
      ds: stock, dr: reserved, dp: preorder, s: seen.s, r: seen.r, p: seen.p, n: seen.n,
    });
    const next = { s: seen.s + stock, r: seen.r + reserved, p: seen.p + preorder, n: seen.n + 1 };
    // No counter was below zero before or after any move: the row stands at least this high.
    later.set(move.variantId, { ...next, sl: Math.max(seen.sl, next.s), rl: Math.max(seen.rl, next.r), pl: Math.max(seen.pl, next.p) });
  }
  const skus = [...later].sort(([left], [right]) => (left < right ? -1 : 1)).map(([v, sums]) => ({ ...perSku?.(v), v, ...sums }));
  const each = registeredSnapshotWrites(db) ? skus.map((sku) => [sku]) : [skus];
  const changes = (key: "s" | "p") => skus.some((sku) => sku[key] !== 0);
  const moved = (key: string) => sql.raw(`moving.${key}`);
  return [
    ...each.map((some) => db.update(productVariants).set({
      ...(changes("s") ? { stock: sql`${productVariants.stock} + ${moved("units")}` } : {}),
      reservedStock: sql`${productVariants.reservedStock} + ${moved("reserved_units")}`,
      ...(changes("p") ? { preorderStock: sql`${productVariants.preorderStock} + ${moved("preorder_units")}` } : {}),
      stockVersion: sql`${productVariants.stockVersion} + ${moved("moves")}`,
      updatedAt: sql`unixepoch()`,
    }).from(sql`(
      SELECT ${movedText("v")} AS variant_id, ${movedInteger("s")} AS units, ${movedInteger("r")} AS reserved_units,
        ${movedInteger("p")} AS preorder_units, ${movedInteger("n")} AS moves
      FROM json_each(${JSON.stringify(some)}) AS moving
    ) AS moving`).where(sql`${productVariants.id} = ${moved("variant_id")}`).returning({
      id: productVariants.id,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
    }) as BatchItem<"sqlite">),
    buildBatchGuard(db, sql`NOT EXISTS (
      SELECT 1 FROM json_each(${JSON.stringify(skus)}) AS moving
      WHERE NOT EXISTS (
        SELECT 1 FROM ${productVariants}
        INNER JOIN ${products} ON ${sql.raw('"products"."id"')} = ${movedSku.productId}
        WHERE ${movedSku.id} = ${movedText("v")}
          AND ${movedSku.stock} >= ${movedInteger("sl")}
          AND ${movedSku.reservedStock} >= ${movedInteger("rl")}
          AND ${movedSku.preorderStock} >= ${movedInteger("pl")}
          ${allowed ? sql`AND ${allowed}` : sql``}
      )
    )`, marker),
    stockLedgerInsert(db, rows),
  ];
}

/** Each move's row: after it, a counter stood where the SKU's row stands less what its later moves add; before it, by its own units less. */
function stockLedgerInsert(db: Database, rows: readonly Record<string, unknown>[]): BatchItem<"sqlite"> {
  const integer = (key: string) => jsonRowInteger("stock_move", key);
  const text = (key: string) => jsonRowText("stock_move", key);
  const before = (column: SQL, later: string, delta: string) => sql`${column} - ${integer(later)} - ${integer(delta)}`;
  const after = (column: SQL, later: string) => sql`${column} - ${integer(later)}`;
  // `CROSS JOIN` keeps the moves the outer loop: SQLite, without statistics, would otherwise walk every SKU of the store.
  // In the order given: a location's units come before another move takes them.
  return db.insert(inventoryMovements).select(sql`
    SELECT
      ${text("m")},
      ${movedSku.id},
      ${text("o")},
      ${text("t")},
      ${integer("q")},
      ${before(movedSku.stock, "s", "ds")},
      ${after(movedSku.stock, "s")},
      ${text("note")},
      ${text("by")},
      2,
      ${text("pool")},
      ${integer("g")},
      ${movedSku.stockVersion} - ${integer("n")} - 1,
      ${movedSku.stockVersion} - ${integer("n")},
      ${integer("ds")},
      ${before(movedSku.reservedStock, "r", "dr")},
      ${after(movedSku.reservedStock, "r")},
      ${integer("dr")},
      ${before(movedSku.preorderStock, "p", "dp")},
      ${after(movedSku.preorderStock, "p")},
      ${integer("dp")},
      unixepoch(),
      COALESCE(${text("l")}, CASE WHEN ${integer("ds")} <> 0 THEN ${defaultInventoryLocationIdSql()} END)
    FROM json_each(${JSON.stringify(rows)}) AS stock_move
    CROSS JOIN ${productVariants}
    WHERE ${movedSku.id} = ${text("v")}
    ORDER BY CAST(stock_move.key AS INTEGER)
  `).returning({
    id: inventoryMovements.id,
    variantId: inventoryMovements.variantId,
    previousStock: inventoryMovements.previousStock,
    newStock: inventoryMovements.newStock,
  }) as unknown as BatchItem<"sqlite">;
}

/** One move of an order's stock. Deducts and restores name where units moved; reserves and releases move none. */
export type OrderStockMove = StockMove & Required<Pick<StockMove, "locationId" | "pool">> & {
  orderId: string;
  type: "reserved" | "preorder_reserved" | "deducted" | "preorder_deducted" | "released" | "restored";
  /** A hold of units that must be free: no other order's. */
  free?: true;
};

/**
 * The moves of one order's stock, all together: whatever it holds, sends, puts
 * back and lets go in one change is one write of each SKU. The order's own
 * ledger covers what it sends or lets go (never another order's hold), and what
 * it holds anew was free.
 */
export function orderStockMoveStatements(db: Database, orderId: string, moves: readonly OrderStockMove[], marker: string): BatchItem<"sqlite">[] {
  if (moves.length === 0) return [];
  const { pool } = moves[0]!;
  const asks = new Map<string, { held: number; free: number | null }>();
  const holds = new Map<string, number>();
  for (const move of moves) {
    const after = (holds.get(move.variantId) ?? 0) + stockMoveDelta(move).reserved;
    holds.set(move.variantId, after);
    asks.set(move.variantId, { held: Math.max(asks.get(move.variantId)?.held ?? 0, 0 - after), free: null });
  }
  // What the SKU's later moves add to its free units: a hold asks for them as they were right after it.
  const later = new Map<string, number>();
  for (const move of [...moves].reverse()) {
    const added = later.get(move.variantId) ?? 0;
    const ask = asks.get(move.variantId)!;
    if (move.free && pool === "regular") ask.free = Math.max(ask.free ?? added, added);
    const { stock, reserved } = stockMoveDelta(move);
    later.set(move.variantId, added + stock - reserved);
  }
  return stockMoveStatements(db, moves, {
    marker,
    perSku: (variantId) => asks.get(variantId)!,
    allowed: sql`(${movedInteger("free")} IS NULL OR ${movedSku.stock} - ${movedSku.reservedStock} >= ${movedInteger("free")})
      AND (${movedInteger("held")} = 0 OR (
        SELECT COALESCE(SUM(order_hold.reserved_stock_delta), 0) FROM inventory_movements AS order_hold
        WHERE order_hold.order_id = ${orderId}
          AND order_hold.variant_id = ${movedSku.id}
          AND order_hold.pool = ${pool}
          AND order_hold.ledger_version = 2
          AND order_hold.reservation_generation IS NOT NULL
      ) >= ${movedInteger("held")})`,
  });
}
