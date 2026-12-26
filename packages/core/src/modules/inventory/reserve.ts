// src/lib/inventory/reserve.ts
// Optimistic-locking stock reservation.
// Reserves stock by incrementing reservedStock WITHOUT decrementing stock.
// Stock is permanently deducted only on payment confirmation.

import { catalogBuyerStateRefreshStatementsAfterReservation, channelUnlinkedOnHandSql, effectiveLowStockThresholdSql } from "../products";
import { eq, and, sql, isNull, SQL, type SQLWrapper } from "drizzle-orm";
import { inventoryMovements, products, productVariants } from "@scalius/database/schema";
import {
  buildBatchGuard,
  isBatchGuardError,
  isDatabaseError,
  safeBatch,
  type Database,
} from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import { resolveTrackedBuyerAvailabilityBand } from "@scalius/shared/buyer-availability";
import type { StockOperationResult } from "./types";
import { validatePositiveQuantity } from "./validation";
import { INVENTORY_MOVEMENT_ID_UNIQUE, readStockMovementClaims } from "./stock-movement-claims";
import {
  buildInventoryLedgerV2Edge,
  getNextReservationGeneration,
  getReservationGenerationBalances,
  type InventoryLedgerV2EdgeFields,
  type InventoryLedgerV2Event,
  ledgerVersionKeyRead,
} from "./ledger-v2";

const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 50;
const INVENTORY_RESERVATION_CONFLICT = "inventory_reservation_conflict";
type ReservationPool = "regular" | "preorder" | "backorder";
type SQLiteBatchItem = BatchItem<"sqlite">;

export type ReservationBatchItem = {
  variantId: string;
  quantity: number;
  orderId?: string;
  /**
   * Stable idempotency namespace for strict reservation movement claims.
   * Callers that omit this get random movement IDs.
   */
  reservationKey?: string;
  /**
   * Explicit movement claim ID. Prefer reservationKey for normal callers so
   * releases can advance the generated claim generation.
   */
  movementId?: string;
};

export interface ReserveStockBatchOptions {
  /**
   * Stable idempotency namespace for callers that need replay-safe reservation
   * claims. Queued checkout ingest uses this; admin/order-edit flows remain
   * non-deterministic unless they explicitly opt in.
   */
  reservationKey?: string;
  /**
   * Order identities proven to have no prior ledger edges. Checkout may set
   * this only for a new in-memory attempt whose attempt/order/inventory facts
   * will share one transaction. Retried identities must read their existing
   * generation.
   */
  freshOrderIds?: ReadonlySet<string>;
  /**
   * Counter rows already read by `selectReservationVariantStates` in the
   * caller's read batch. The guarded writes re-check them in-transaction.
   */
  variantStates?: readonly ReservationVariantState[];
  /**
   * The sales channel the order sells from (`orders.sales_channel_id`,
   * MARKETS-DESIGN D6): a regular reservation needs the units at its linked
   * locations, less every reservation (`channelUnlinkedOnHandSql`, 0 while it
   * links every location). Required: every reservation belongs to an order's
   * channel, so no caller can reserve units its channel cannot sell.
   */
  salesChannelId: string;
}

export type ReserveStockBatchResult = {
  success: boolean;
  results: StockOperationResult[];
  error?: string;
  manualReconciliationRequired?: boolean;
};

/**
 * A validated reservation plan whose statements can be composed into a larger
 * atomic checkout batch. Preparing performs reads only; callers decide when to
 * execute the guarded ledger and counter writes.
 */
export interface PreparedStockReservationBatch extends ReserveStockBatchResult {
  statements: SQLiteBatchItem[];
  resolveIdempotentReplay(error: unknown): Promise<ReserveStockBatchResult | null>;
  /**
   * Variants whose buyer availability band changed, read from the counter
   * rows this plan's own statements returned (the committed after-state).
   */
  availabilityTransitions(statementResults: readonly unknown[]): string[];
}

const NO_RESERVATION_STATEMENTS = {
  statements: [],
  resolveIdempotentReplay: async () => null,
  availabilityTransitions: () => [],
} satisfies Pick<
  PreparedStockReservationBatch,
  "statements" | "resolveIdempotentReplay" | "availabilityTransitions"
>;

function reservationAvailabilityTransitions(
  statementResults: readonly unknown[],
  entries: readonly ReservationBatchItem[],
  variants: ReadonlyMap<string, ReservationVariantState>,
): string[] {
  const quantities = new Map(entries.map((entry) => [entry.variantId, entry.quantity]));
  const transitions = new Set<string>();
  for (const result of statementResults) {
    if (!Array.isArray(result)) continue;
    for (const row of result as Array<Record<string, unknown>>) {
      const quantity = typeof row?.id === "string" ? quantities.get(row.id) : undefined;
      if (
        quantity === undefined
        || typeof row.stock !== "number"
        || typeof row.reservedStock !== "number"
      ) continue;
      const availableAfter = Math.max(0, row.stock - row.reservedStock);
      const lowStockThreshold = variants.get(row.id as string)?.lowStockThreshold ?? null;
      if (
        resolveTrackedBuyerAvailabilityBand(availableAfter + quantity, lowStockThreshold)
        !== resolveTrackedBuyerAvailabilityBand(availableAfter, lowStockThreshold)
      ) {
        transitions.add(row.id as string);
      }
    }
  }
  return [...transitions];
}

type ReservationMovementClaim = {
  id: string;
  deterministic: boolean;
  variantId: string;
  orderId?: string;
  type: "reserved" | "preorder_reserved";
  quantity: number;
  previousStock: number;
  newStock: number;
} & InventoryLedgerV2EdgeFields;

type ReservationMovementIdentity = Pick<ReservationMovementClaim,
  "id" | "deterministic" | "variantId" | "orderId" | "type" | "quantity" | "reservationGeneration">;

/**
 * Prepare guarded ledger-v2 reservation statements without executing them.
 * This is the checkout composition seam: inventory, order, promotion, outbox,
 * and idempotency writes can all share one database transaction.
 */
export async function prepareStockReservationBatch(
  db: Database,
  items: ReservationBatchItem[],
  pool: ReservationPool = "regular",
  options: ReserveStockBatchOptions,
): Promise<PreparedStockReservationBatch> {
  for (const item of items) validatePositiveQuantity(item.quantity);

  if (items.length === 0) {
    return {
      success: true,
      results: [],
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  // Deduplicate stock counter updates by variant. Audit movements are grouped
  // separately by variant + order so every order keeps its own reservation trail.
  const entries = mergeReservationItemsByVariant(items);
  const movementEntries = groupReservationMovementsForAudit(items);
  const multiOrderVariant = findVariantWithMultipleReservationOrders(movementEntries);
  if (multiOrderVariant) {
    return {
      success: false,
      results: entries.map((entry) => ({
        success: false,
        variantId: entry.variantId,
        previousStock: 0,
        newStock: 0,
        error: `Variant ${multiOrderVariant} cannot be reserved for multiple orders in one counter mutation`,
      })),
      error: `Variant ${multiOrderVariant} cannot be reserved for multiple orders in one counter mutation`,
      manualReconciliationRequired: true,
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  const variantLoad = resolveReservationVariantStates(entries, await reservationVariantStates(db, entries, options.variantStates));
  if (!variantLoad.success) {
    return {
      ...variantLoad,
      ...NO_RESERVATION_STATEMENTS,
    };
  }
  const variants = variantLoad.variants;

  const trackedEntries = entries.filter((entry) => variants.get(entry.variantId)?.trackInventory !== false);
  const trackedMovementEntries = movementEntries.filter((entry) => variants.get(entry.variantId)?.trackInventory !== false);
  const useCurrentTransactionState = Boolean(options.freshOrderIds) &&
    trackedMovementEntries.every((entry) =>
      entry.orderId !== undefined && options.freshOrderIds!.has(entry.orderId)
    );
  const identities = await buildReservationMovementIdentities(db, trackedMovementEntries, pool, options);
  // A retry may have consumed the last unit itself. Fresh checkout attempts
  // already prove no prior claim; all other deterministic reservations check
  // replay before current policy/capacity and before constructing a new edge.
  if (!useCurrentTransactionState) {
    const replay = await resolveCommittedReservationBatch(db, identities, entries, variants, pool);
    if (replay) return { ...replay, ...NO_RESERVATION_STATEMENTS };
  }
  const validationErrors = getStockAvailabilityErrors(entries, variants, pool);
  if (validationErrors.length > 0) {
    return {
      success: false,
      results: validationErrors,
      error: validationErrors[0]?.error,
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  const results = buildReservationSuccessResults(entries, variants, pool);
  if (trackedEntries.length === 0) {
    return {
      success: true,
      results,
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  const movementClaims = buildReservationMovementClaims(identities, variants, pool);
  const resolveIdempotentReplay = (error: unknown) => isDuplicateReservationMovementClaimError(error)
    ? resolveCommittedReservationBatch(db, identities, entries, variants, pool)
    : Promise.resolve(null);

  // Three statements whatever the line count, each over one bound JSON row
  // set (one parameter on D1, whose limit is 100 a statement): a variant
  // carries one claim (multi-order variants were refused above), so the
  // counter update joins each SKU row to exactly one claim row.
  const claimRows = reservationClaimRows(movementClaims, variants);
  const writes = useCurrentTransactionState
    ? [
        buildFreshReservationMovementInsert(db, claimRows, pool, options.salesChannelId),
        buildReservationCounterUpdate(db, claimRows, pool, false),
        buildFreshReservationFinalGuard(db, claimRows, pool),
      ]
    : [
        buildReservationBatchGuard(db, claimRows, pool, options.salesChannelId),
        buildReservationMovementInsert(db, claimRows, pool),
        buildReservationCounterUpdate(db, claimRows, pool, true),
      ];

  return {
    success: true,
    results,
    statements: [
      ...writes,
      // Buyer state reads the counters this batch just wrote.
      ...catalogBuyerStateRefreshStatementsAfterReservation(db, trackedEntries.map((entry) => entry.variantId)),
    ] as SQLiteBatchItem[],
    resolveIdempotentReplay,
    availabilityTransitions: (statementResults) =>
      reservationAvailabilityTransitions(statementResults, entries, variants),
  };
}

/**
 * Reserve stock as a standalone atomic operation. Checkout uses the preparation
 * API above and composes these statements with its own durable writes.
 */
export async function reserveStockBatch(
  db: Database,
  items: ReservationBatchItem[],
  pool: ReservationPool = "regular",
  options: ReserveStockBatchOptions,
): Promise<ReserveStockBatchResult> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const plan = await prepareStockReservationBatch(db, items, pool, options);
    if (!plan.success) return plan;
    if (plan.statements.length === 0) return { success: true, results: plan.results };

    try {
      await safeBatch(db, plan.statements);
      return { success: true, results: plan.results };
    } catch (error: unknown) {
      const idempotentResult = await plan.resolveIdempotentReplay(error);
      if (idempotentResult) return idempotentResult;

      if (isInventoryReservationConflictError(error) && attempt < MAX_RETRIES - 1) {
        const backoff = BASE_BACKOFF_MS * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, backoff));
        continue;
      }

      if (!isInventoryReservationConflictError(error)) {
        console.error("[inventory/reserve] Batch execution failed:", error);
        return {
          success: false,
          results: plan.results.map((result) => ({
            ...result,
            success: false,
            error: "Batch execution failed",
          })),
          error: "Batch execution failed",
        };
      }

      return {
        success: false,
        results: plan.results.map((result) => ({
          ...result,
          success: false,
          error: `Concurrent inventory change for variant ${result.variantId}`,
        })),
        error: `Failed to reserve stock batch after ${MAX_RETRIES} retries due to concurrent modifications`,
      };
    }
  }

  return {
    success: false,
    results: [],
    error: `Failed to reserve stock batch after ${MAX_RETRIES} retries`,
  };
}

export type ReservationVariantState = {
  id: string;
  stock: number;
  reservedStock: number;
  preorderStock: number;
  allowPreorder: boolean;
  allowBackorder: boolean;
  backorderLimit: number;
  trackInventory: boolean;
  stockVersion: number;
  lowStockThreshold?: number | null;
  /** A key-delivered SKU's key-backed units ({@link licenceKeyStockSql}); null or absent for every other SKU. */
  keyStock?: number | null;
};

/**
 * The units a key-delivered SKU's licence keys stand behind, or NULL when it
 * has no ready key pool: its unused keys, plus the keys already handed to
 * stock-tracked lines of orders that still hold their reservation. Those
 * units stay in reserved stock until the order is sent, so counting their
 * keys here keeps a sold key from being counted twice (once as reserved, once
 * as gone from the pool). Compared with reserved stock, it is what checkout
 * may still sell, even where an old typed-in quantity outgrew the keys.
 *
 * The held keys are read from the store's open orders (the statuses that can
 * hold a reservation, by `orders_status_idx`; `CROSS JOIN` keeps SQLite from
 * starting at the SKU's lifetime of lines), then each order's lines of this
 * product (`order_items_order_product_idx`) and their keys
 * (`digital_licence_keys_order_item_idx`): the read grows with open orders,
 * never with past sales. A reserved order in any other status would only
 * count fewer held keys, refusing a sale, never overselling.
 */
export function licenceKeyStockSql(variantId: SQLWrapper): SQL {
  return sql`(CASE WHEN EXISTS (
      SELECT 1 FROM digital_assets rka
      WHERE rka.variant_id = ${variantId} AND rka.kind = 'licence_keys' AND rka.status = 'ready'
    ) THEN (
      SELECT count(*) FROM digital_licence_keys rkk
      JOIN digital_assets rka ON rka.id = rkk.asset_id
      WHERE rka.variant_id = ${variantId} AND rka.kind = 'licence_keys' AND rkk.status = 'available'
    ) + (
      SELECT count(*) FROM orders rko
      CROSS JOIN order_items rki
      JOIN digital_licence_keys rkh ON rkh.order_item_id = rki.id
      WHERE rko.status IN ('incomplete', 'pending', 'processing', 'confirmed')
        AND rko.inventory_action = 'reserved'
        AND rki.order_id = rko.id
        AND rki.product_id = (SELECT rkv.product_id FROM product_variants rkv WHERE rkv.id = ${variantId})
        AND rki.variant_id = ${variantId} AND rki.inventory_tracked = 1
        AND rkh.status = 'assigned'
    ) ELSE NULL END)`;
}

/**
 * A regular reservation of a key-delivered SKU leaves no more units reserved
 * than its keys stand behind ({@link licenceKeyStockSql}); every other SKU
 * passes. Part of the reservation's own availability check: no extra statement.
 */
function licenceKeysCoverSql(variantId: SQL, fulfillmentKind: SQL, reservedStock: SQL, quantity: SQL): SQL {
  return sql`(${fulfillmentKind} <> 'digital'
    OR ${reservedStock} + ${quantity} <= COALESCE(${licenceKeyStockSql(variantId)}, ${reservedStock} + ${quantity}))`;
}

/** Units a regular reservation may not take: the SKU's on-hand at locations its channel does not sell. */
function channelGapSql(variantId: SQL, salesChannelId: string): SQL {
  return sql` - ${channelUnlinkedOnHandSql(variantId, salesChannelId)}`;
}

/** The reserving SKU's row and its product's, as the reservation statements join them. */
const reservingVariant = {
  id: sql.raw('"product_variants"."id"'),
  productId: sql.raw('"product_variants"."product_id"'),
  stock: sql.raw('"product_variants"."stock"'),
  reservedStock: sql.raw('"product_variants"."reserved_stock"'),
  preorderStock: sql.raw('"product_variants"."preorder_stock"'),
  stockVersion: sql.raw('"product_variants"."stock_version"'),
  fulfillmentKind: sql.raw('"product_variants"."fulfillment_kind"'),
};

/**
 * A reservation claim's field in its JSON row set (`json_each(...) AS
 * reservation_claim`), cast so SQLite and PostgreSQL (whose `json_extract`
 * is text) read it alike.
 */
const claimInteger = (key: string): SQL => sql.raw(`CAST(json_extract(reservation_claim.value, '$.${key}') AS INTEGER)`);
const claimText = (key: string): SQL => sql.raw(`CAST(json_extract(reservation_claim.value, '$.${key}') AS TEXT)`);

/**
 * The claims of one reservation as one bound JSON value: every statement of
 * the reservation reads the same rows, so its statement count and its bound
 * parameters stay the same whatever the number of SKUs. `ver` and the edge
 * fields are the counter state the plan read (the compare-and-set path).
 */
function reservationClaimRows(
  claims: readonly ReservationMovementClaim[],
  variants: ReadonlyMap<string, ReservationVariantState>,
): string {
  return JSON.stringify(claims.map((claim) => ({
    m: claim.id,
    v: claim.variantId,
    o: claim.orderId ?? null,
    q: claim.quantity,
    g: claim.reservationGeneration,
    ver: variants.get(claim.variantId)!.stockVersion,
    ps: claim.previousStock,
    ns: claim.newStock,
    svb: claim.stockVersionBefore,
    sva: claim.stockVersionAfter,
    sd: claim.stockDelta,
    prs: claim.previousReservedStock,
    nrs: claim.newReservedStock,
    rsd: claim.reservedStockDelta,
    pps: claim.previousPreorderStock,
    nps: claim.newPreorderStock,
    psd: claim.preorderStockDelta,
  })));
}

/** The SKU may hold a reservation at all: tracked, live, its product active and live. */
const reservableVariantSql = sql`${sql.raw('"product_variants"."track_inventory"')} = 1
  AND ${sql.raw('"product_variants"."deleted_at"')} IS NULL
  AND ${sql.raw('"products"."is_active"')} = 1
  AND ${sql.raw('"products"."deleted_at"')} IS NULL`;

/** The pool can take `quantity` more units of the joined SKU row now. */
function reservationAvailabilitySql(pool: ReservationPool, quantity: SQL, salesChannelId: string): SQL {
  const variant = reservingVariant;
  return pool === "preorder"
    ? sql`${sql.raw('"product_variants"."allow_preorder"')} = 1
        AND ${variant.preorderStock} >= ${quantity}`
    : pool === "backorder"
      ? sql`${sql.raw('"product_variants"."allow_backorder"')} = 1
          AND (
            ${sql.raw('"product_variants"."backorder_limit"')} = 0
            OR ${variant.reservedStock} + ${quantity} <= ${sql.raw('"product_variants"."backorder_limit"')}
          )`
      : sql`${variant.stock} - ${variant.reservedStock}${channelGapSql(variant.id, salesChannelId)} >= ${quantity}
          AND ${licenceKeysCoverSql(variant.id, variant.fulfillmentKind, variant.reservedStock, quantity)}`;
}

/** Every claim's SKU is still at the version the plan read and can take its units. */
function buildReservationBatchGuard(
  db: Database,
  claimRows: string,
  pool: ReservationPool,
  salesChannelId: string,
): SQLiteBatchItem {
  return buildBatchGuard(db, sql`NOT EXISTS (
    SELECT 1 FROM json_each(${claimRows}) AS reservation_claim
    WHERE NOT EXISTS (
      SELECT 1
      FROM ${productVariants}
      INNER JOIN ${products}
        ON ${sql.raw('"products"."id"')} = ${reservingVariant.productId}
      WHERE ${reservingVariant.id} = ${claimText("v")}
        AND ${reservingVariant.stockVersion} = ${claimInteger("ver")}
        AND ${reservableVariantSql}
        AND ${reservationAvailabilitySql(pool, claimInteger("q"), salesChannelId)}
    )
  )`, INVENTORY_RESERVATION_CONFLICT);
}

/** The reservation's guard refused, or the write lost a race the adapter's own retries did not outlast. */
export function isInventoryReservationConflictError(error: unknown): boolean {
  return isDatabaseError(error, "write_conflict")
    || isBatchGuardError(error, INVENTORY_RESERVATION_CONFLICT);
}

function reservationMovementType(pool: ReservationPool): "reserved" | "preorder_reserved" {
  return pool === "preorder" ? "preorder_reserved" : "reserved";
}

async function createReservationMovementId(input: {
  reservationKey: string;
  orderId: string;
  variantId: string;
  pool: ReservationPool;
  generation: number;
}): Promise<string> {
  const payload = [
    input.reservationKey,
    input.orderId,
    input.variantId,
    input.pool,
    String(input.generation),
  ].join("\0");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payload),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `reservation:${hex}`;
}

async function loadReservationLedgerGeneration(
  db: Database,
  orderId: string,
  variantId: string,
  pool: ReservationPool,
): Promise<number> {
  const rows = await db
    .select({
      id: inventoryMovements.id,
      variantId: inventoryMovements.variantId,
      orderId: inventoryMovements.orderId,
      type: inventoryMovements.type,
      ledgerVersion: inventoryMovements.ledgerVersion,
      pool: inventoryMovements.pool,
      reservationGeneration: inventoryMovements.reservationGeneration,
      stockVersionBefore: inventoryMovements.stockVersionBefore,
      stockVersionAfter: inventoryMovements.stockVersionAfter,
      previousStock: inventoryMovements.previousStock,
      newStock: inventoryMovements.newStock,
      stockDelta: inventoryMovements.stockDelta,
      previousReservedStock: inventoryMovements.previousReservedStock,
      newReservedStock: inventoryMovements.newReservedStock,
      reservedStockDelta: inventoryMovements.reservedStockDelta,
      previousPreorderStock: inventoryMovements.previousPreorderStock,
      newPreorderStock: inventoryMovements.newPreorderStock,
      preorderStockDelta: inventoryMovements.preorderStockDelta,
    })
    .from(inventoryMovements)
    .where(and(
      eq(inventoryMovements.orderId, orderId),
      eq(inventoryMovements.variantId, variantId),
      eq(inventoryMovements.ledgerVersion, 2),
      eq(inventoryMovements.pool, pool),
    ))
    .all();

  const v2Rows = rows.filter((row) => row.ledgerVersion === 2);
  if (v2Rows.length > 0) {
    const balances = getReservationGenerationBalances(
      v2Rows as InventoryLedgerV2Event[],
      { orderId, variantId, pool },
    );
    return getNextReservationGeneration(balances);
  }

  return 1;
}

async function buildReservationMovementIdentities(
  db: Database,
  movementEntries: ReservationBatchItem[],
  pool: ReservationPool,
  options: ReserveStockBatchOptions,
): Promise<ReservationMovementIdentity[]> {
  const claims: ReservationMovementIdentity[] = [];
  const type = reservationMovementType(pool);

  for (const entry of movementEntries) {
    const reservationKey = entry.reservationKey ?? options.reservationKey;
    const deterministic = Boolean(entry.movementId || (reservationKey && entry.orderId));
    const reservationGeneration = entry.orderId
      ? options.freshOrderIds?.has(entry.orderId)
        ? 1
        : await loadReservationLedgerGeneration(db, entry.orderId, entry.variantId, pool)
      : null;
    // The movement id hashes the zero-based generation.
    const hashGeneration = reservationGeneration == null
      ? 0
      : reservationGeneration - 1;
    const id = entry.movementId
      ?? (reservationKey && entry.orderId
        ? await createReservationMovementId({
            reservationKey,
            orderId: entry.orderId,
            variantId: entry.variantId,
            pool,
            generation: hashGeneration,
          })
        : crypto.randomUUID());

    claims.push({ id, deterministic, variantId: entry.variantId, orderId: entry.orderId, type, quantity: entry.quantity, reservationGeneration });
  }
  return claims;
}

function buildReservationMovementClaims(
  identities: readonly ReservationMovementIdentity[],
  variants: Map<string, ReservationVariantState>,
  pool: ReservationPool,
): ReservationMovementClaim[] {
  return identities.map((entry) => {
    const variant = variants.get(entry.variantId)!;
    const edge = buildInventoryLedgerV2Edge({
      pool,
      reservationGeneration: entry.reservationGeneration,
      before: {
        stock: variant.stock,
        reservedStock: variant.reservedStock,
        preorderStock: variant.preorderStock,
        stockVersion: variant.stockVersion,
      },
      after: {
        stock: variant.stock,
        reservedStock: variant.reservedStock + entry.quantity,
        preorderStock: pool === "preorder"
          ? variant.preorderStock - entry.quantity
          : variant.preorderStock,
        stockVersion: variant.stockVersion + 1,
      },
    });

    return {
      ...entry,
      ...edge,
    };
  });
}

/**
 * The plan's ledger edges, each inserted while its SKU is at the version the
 * plan read. Here and in the fresh insert `CROSS JOIN` keeps the claims the
 * outer loop: SQLite, without statistics, would otherwise walk every tracked
 * SKU of the store once per order.
 */
function buildReservationMovementInsert(
  db: Database,
  claimRows: string,
  pool: ReservationPool,
) {
  return db
    .insert(inventoryMovements)
    .select(sql`
      SELECT
        ${claimText("m")},
        ${reservingVariant.id},
        ${claimText("o")},
        ${reservationMovementType(pool)},
        ${claimInteger("q")},
        ${claimInteger("ps")},
        ${claimInteger("ns")},
        NULL,
        NULL,
        2,
        ${pool},
        ${claimInteger("g")},
        ${claimInteger("svb")},
        ${claimInteger("sva")},
        ${claimInteger("sd")},
        ${claimInteger("prs")},
        ${claimInteger("nrs")},
        ${claimInteger("rsd")},
        ${claimInteger("pps")},
        ${claimInteger("nps")},
        ${claimInteger("psd")},
        unixepoch(),
        NULL
      FROM json_each(${claimRows}) AS reservation_claim
      CROSS JOIN ${productVariants}
      WHERE ${reservingVariant.id} = ${claimText("v")}
        AND ${reservingVariant.stockVersion} = ${claimInteger("ver")}
        ${ledgerVersionKeyRead(claimInteger("sva"))}
    `)
    .returning({ id: inventoryMovements.id });
}

/**
 * Brand-new checkout orders do not need a stale application-side CAS value.
 * Derive the complete ledger edge from the row visible inside the transaction
 * so a provider-level BEGIN CONCURRENT retry can safely re-evaluate it after a
 * competing checkout commits. A claim whose SKU cannot take its units inserts
 * nothing, and the final guard refuses the batch.
 */
function buildFreshReservationMovementInsert(
  db: Database,
  claimRows: string,
  pool: ReservationPool,
  salesChannelId: string,
) {
  const variant = reservingVariant;
  const quantity = claimInteger("q");
  const nextPreorderStock = pool === "preorder"
    ? sql`${variant.preorderStock} - ${quantity}`
    : sql`${variant.preorderStock}`;
  const preorderDelta = pool === "preorder" ? sql`0 - ${quantity}` : sql`0`;

  return db
    .insert(inventoryMovements)
    .select(sql`
      SELECT
        ${claimText("m")},
        ${variant.id},
        ${claimText("o")},
        ${reservationMovementType(pool)},
        ${quantity},
        ${variant.stock},
        ${variant.stock},
        NULL,
        NULL,
        2,
        ${pool},
        ${claimInteger("g")},
        ${variant.stockVersion},
        ${variant.stockVersion} + 1,
        0,
        ${variant.reservedStock},
        ${variant.reservedStock} + ${quantity},
        ${quantity},
        ${variant.preorderStock},
        ${nextPreorderStock},
        ${preorderDelta},
        unixepoch(),
        NULL
      FROM json_each(${claimRows}) AS reservation_claim
      CROSS JOIN ${productVariants}
      INNER JOIN ${products}
        ON ${sql.raw('"products"."id"')} = ${variant.productId}
      WHERE ${variant.id} = ${claimText("v")}
        AND ${reservableVariantSql}
        AND ${reservationAvailabilitySql(pool, quantity, salesChannelId)}
        ${ledgerVersionKeyRead(sql`${variant.stockVersion} + 1`)}
    `)
    .returning({ id: inventoryMovements.id });
}

/**
 * Every claimed SKU's counters, in one `UPDATE … FROM` over the claim rows
 * (each SKU joins exactly one claim). The compare-and-set path updates a SKU
 * still at the version the plan read; a fresh checkout updates the SKU whose
 * movement this batch just inserted from its current version.
 */
function buildReservationCounterUpdate(
  db: Database,
  claimRows: string,
  pool: ReservationPool,
  compareAndSet: boolean,
) {
  const claimed = sql`${productVariants.id} = reservation_counter.claim_variant_id
    AND ${productVariants.deletedAt} IS NULL`;
  const current = compareAndSet
    ? sql`${productVariants.stockVersion} = reservation_counter.claim_stock_version`
    : sql`EXISTS (
        SELECT 1
        FROM ${inventoryMovements}
        WHERE ${sql.raw('"inventory_movements"."id"')} = reservation_counter.claim_movement_id
          AND ${sql.raw('"inventory_movements"."variant_id"')} = ${reservingVariant.id}
          AND ${sql.raw('"inventory_movements"."stock_version_before"')} = ${reservingVariant.stockVersion}
      )`;
  return db
    .update(productVariants)
    .set({
      reservedStock: sql`${productVariants.reservedStock} + reservation_counter.claim_quantity`,
      ...(pool === "preorder"
        ? { preorderStock: sql`${productVariants.preorderStock} - reservation_counter.claim_quantity` }
        : {}),
      stockVersion: sql`${productVariants.stockVersion} + 1`,
      updatedAt: sql`unixepoch()`,
    })
    .from(sql`(
      SELECT
        ${claimText("v")} AS claim_variant_id,
        ${claimInteger("q")} AS claim_quantity,
        ${claimInteger("ver")} AS claim_stock_version,
        ${claimText("m")} AS claim_movement_id
      FROM json_each(${claimRows}) AS reservation_claim
    ) AS reservation_counter`)
    .where(sql`${claimed} AND ${current}`)
    .returning({
      id: productVariants.id,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
    });
}

/** Every claim's movement landed and its SKU's counters are that movement's after-state. */
function buildFreshReservationFinalGuard(
  db: Database,
  claimRows: string,
  pool: ReservationPool,
): SQLiteBatchItem {
  const variant = reservingVariant;
  const movement = {
    id: sql.raw('"inventory_movements"."id"'),
    variantId: sql.raw('"inventory_movements"."variant_id"'),
    orderId: sql.raw('"inventory_movements"."order_id"'),
    type: sql.raw('"inventory_movements"."type"'),
    quantity: sql.raw('"inventory_movements"."quantity"'),
    pool: sql.raw('"inventory_movements"."pool"'),
    reservationGeneration: sql.raw('"inventory_movements"."reservation_generation"'),
    stockVersionAfter: sql.raw('"inventory_movements"."stock_version_after"'),
    newStock: sql.raw('"inventory_movements"."new_stock"'),
    newReservedStock: sql.raw('"inventory_movements"."new_reserved_stock"'),
    newPreorderStock: sql.raw('"inventory_movements"."new_preorder_stock"'),
  };
  return buildBatchGuard(db, sql`NOT EXISTS (
    SELECT 1 FROM json_each(${claimRows}) AS reservation_claim
    WHERE NOT EXISTS (
      SELECT 1
      FROM ${productVariants}
      INNER JOIN ${inventoryMovements}
        ON ${movement.variantId} = ${variant.id}
      WHERE ${variant.id} = ${claimText("v")}
        AND ${movement.id} = ${claimText("m")}
        AND ${movement.orderId} = ${claimText("o")}
        AND ${movement.type} = ${reservationMovementType(pool)}
        AND ${movement.quantity} = ${claimInteger("q")}
        AND ${movement.pool} = ${pool}
        AND ${movement.reservationGeneration} = ${claimInteger("g")}
        AND ${variant.stockVersion} = ${movement.stockVersionAfter}
        AND ${variant.stock} = ${movement.newStock}
        AND ${variant.reservedStock} = ${movement.newReservedStock}
        AND ${variant.preorderStock} = ${movement.newPreorderStock}
    )
  )`, INVENTORY_RESERVATION_CONFLICT);
}

function findVariantWithMultipleReservationOrders(
  entries: ReservationBatchItem[],
): string | null {
  const ordersByVariant = new Map<string, Set<string>>();
  for (const entry of entries) {
    const orderKey = entry.orderId ?? "__no_order__";
    const orders = ordersByVariant.get(entry.variantId) ?? new Set<string>();
    orders.add(orderKey);
    ordersByVariant.set(entry.variantId, orders);
    if (orders.size > 1) return entry.variantId;
  }
  return null;
}

function isDuplicateReservationMovementClaimError(err: unknown): boolean {
  return isDatabaseError(err, "unique", INVENTORY_MOVEMENT_ID_UNIQUE);
}

async function resolveCommittedReservationBatch(
  db: Database,
  movementClaims: readonly ReservationMovementIdentity[],
  entries: ReservationBatchItem[],
  variants: Map<string, ReservationVariantState>,
  pool: ReservationPool,
): Promise<ReserveStockBatchResult | null> {
  const deterministicClaims = movementClaims.filter((claim) => claim.deterministic);
  if (deterministicClaims.length === 0 || deterministicClaims.length !== movementClaims.length) return null;
  const existingRows = await readStockMovementClaims(db, deterministicClaims.map((claim) => claim.id));
  if (existingRows.length === 0) return null;
  const existingById = new Map(existingRows.map((row) => [row.id, row]));
  const mismatched = deterministicClaims.find((claim) => {
    const row = existingById.get(claim.id);
    return !row ||
      row.variantId !== claim.variantId ||
      row.orderId !== (claim.orderId ?? null) ||
      row.type !== claim.type ||
      row.quantity !== claim.quantity ||
      row.pool !== pool;
  });

  if (mismatched) {
    return {
      success: false,
      results: entries.map((entry) => ({
        success: false,
        variantId: entry.variantId,
        previousStock: 0,
        newStock: 0,
        error: "Reservation claim mismatch requires manual inventory reconciliation",
      })),
      error: "Reservation claim mismatch requires manual inventory reconciliation",
      manualReconciliationRequired: true,
    };
  }

  const existingByVariant = new Map(existingRows.map((row) => [row.variantId, row]));
  return {
    success: true,
    results: entries.map((entry) => {
      const row = existingByVariant.get(entry.variantId);
      const variant = variants.get(entry.variantId)!;
      return {
        success: true,
        variantId: entry.variantId,
        previousStock: pool === "preorder" ? row?.previousPreorderStock ?? variant.preorderStock : row?.previousStock ?? variant.stock,
        newStock: pool === "preorder" ? row?.newPreorderStock ?? variant.preorderStock : row?.newStock ?? variant.stock,
      };
    }),
  };
}

function buildReservationSuccessResults(
  entries: ReservationBatchItem[],
  variants: Map<string, ReservationVariantState>,
  pool: ReservationPool,
): StockOperationResult[] {
  return entries.map((entry) => {
    const variant = variants.get(entry.variantId)!;
    return {
      success: true,
      variantId: entry.variantId,
      previousStock: pool === "preorder" ? variant.preorderStock : variant.stock,
      newStock:
        pool === "preorder" && variant.trackInventory
          ? variant.preorderStock - entry.quantity
          : variant.stock,
    };
  });
}

function mergeReservationItemsByVariant(items: ReservationBatchItem[]): ReservationBatchItem[] {
  const merged = new Map<string, ReservationBatchItem>();
  for (const item of items) {
    const existing = merged.get(item.variantId);
    if (existing) {
      existing.quantity += item.quantity;
    } else {
      merged.set(item.variantId, { ...item });
    }
  }
  return inLockOrder([...merged.values()]);
}

/**
 * Every write of several SKUs' stock names them in this one order: two orders
 * of the same two SKUs then wait for each other instead of locking each other
 * out (PostgreSQL ended one of them after a second, and both began again).
 */
export function inLockOrder<T extends { variantId: string }>(entries: T[]): T[] {
  return entries.sort((left, right) => (left.variantId < right.variantId ? -1 : left.variantId > right.variantId ? 1 : 0));
}

/**
 * The counter rows of the SKUs a reservation holds: the caller's prefetched
 * rows, and a read of any it did not prefetch. A prefetch keyed by other ids
 * (a cart's lines, where the order reserves a kit's items) costs a round trip,
 * never a refusal of a live SKU as not found.
 */
async function reservationVariantStates(
  db: Database,
  entries: readonly ReservationBatchItem[],
  prefetched: readonly ReservationVariantState[] | undefined,
): Promise<readonly ReservationVariantState[]> {
  const have = new Set(prefetched?.map((row) => row.id));
  const missing = entries.map((entry) => entry.variantId).filter((variantId) => !have.has(variantId));
  if (missing.length === 0) return prefetched!;
  const read = await selectReservationVariantStates(db, missing).all();
  return prefetched ? [...prefetched, ...read] : read;
}

/**
 * Buyer-sellable counter rows; composable into a caller's read batch. The ids
 * are a list or a `SELECT <id>` (a cart's SKUs with its kits' items), the
 * list riding one bound `json_each` set, never one parameter each: D1 allows
 * 100 bound parameters per statement and a cart can hold more lines than that.
 */
export function selectReservationVariantStates(
  db: Database,
  variantIds: readonly string[] | SQL,
) {
  return db
    .select({
      id: productVariants.id,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      preorderStock: productVariants.preorderStock,
      allowPreorder: productVariants.allowPreorder,
      allowBackorder: productVariants.allowBackorder,
      backorderLimit: productVariants.backorderLimit,
      trackInventory: productVariants.trackInventory,
      stockVersion: productVariants.stockVersion,
      lowStockThreshold: effectiveLowStockThresholdSql(),
      keyStock: sql<number | null>`CASE WHEN ${productVariants.fulfillmentKind} = 'digital' THEN ${licenceKeyStockSql(productVariants.id)} ELSE NULL END`,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(
      and(
        sql`${productVariants.id} IN (${variantIds instanceof SQL
          ? variantIds
          : sql`SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...new Set(variantIds)])})`})`,
        isNull(productVariants.deletedAt),
        // Filters, not indexes: the id set drives (no D1 statistics; an
        // is_active/deleted_at index walk reads every live product's SKUs).
        sql`+${products.isActive} = 1`,
        sql`+${products.deletedAt} IS NULL`,
      ),
    );
}

function resolveReservationVariantStates(
  entries: ReservationBatchItem[],
  rows: readonly ReservationVariantState[],
):
  | { success: true; variants: Map<string, ReservationVariantState> }
  | { success: false; results: StockOperationResult[]; error: string } {
  const variants = new Map<string, ReservationVariantState>(
    rows.map((variant) => [variant.id, variant]),
  );
  const missingEntries = entries.filter((entry) => !variants.has(entry.variantId));

  if (missingEntries.length > 0) {
    return {
      success: false,
      results: missingEntries.map((entry) => ({
        success: false,
        variantId: entry.variantId,
        previousStock: 0,
        newStock: 0,
        error: `Variant ${entry.variantId} not found`,
      })),
      error: `Variant ${missingEntries[0]!.variantId} not found`,
    };
  }

  return { success: true, variants };
}

function getStockAvailabilityErrors(
  entries: ReservationBatchItem[],
  variants: Map<string, ReservationVariantState>,
  pool: "regular" | "preorder" | "backorder",
): StockOperationResult[] {
  const validationErrors: StockOperationResult[] = [];
  for (const entry of entries) {
    const variant = variants.get(entry.variantId)!;
    const error = validateStockAvailability(variant, entry.quantity, pool);
    if (error) {
      validationErrors.push({
        success: false,
        variantId: entry.variantId,
        previousStock: pool === "preorder" ? variant.preorderStock : variant.stock,
        newStock: pool === "preorder" ? variant.preorderStock : variant.stock,
        error,
      });
    }
  }
  return validationErrors;
}

export function groupReservationMovementsForAudit(
  items: ReservationBatchItem[],
): ReservationBatchItem[] {
  const grouped = new Map<string, ReservationBatchItem>();

  for (const item of items) {
    const orderKey = item.orderId ?? "";
    const key = `${item.variantId}\0${orderKey}`;
    const existing = grouped.get(key);

    if (existing) {
      existing.quantity += item.quantity;
    } else {
      grouped.set(key, { ...item });
    }
  }

  return inLockOrder([...grouped.values()]);
}

/**
 * Validate stock availability for a single variant.
 * Returns an error string if insufficient, or null if OK.
 */
function validateStockAvailability(
  variant: {
    id: string;
    stock: number;
    reservedStock: number;
    preorderStock: number;
    allowPreorder: boolean;
    allowBackorder: boolean;
    backorderLimit: number;
    trackInventory: boolean;
    keyStock?: number | null;
  },
  quantity: number,
  pool: "regular" | "preorder" | "backorder"
): string | null {
  if (!variant.trackInventory) {
    return null;
  }

  if (pool === "preorder") {
    if (!variant.allowPreorder) {
      return `Pre-order not allowed for variant ${variant.id}`;
    }
    if (variant.preorderStock < quantity) {
      return `Insufficient pre-order stock for variant ${variant.id}. Available: ${variant.preorderStock}, Requested: ${quantity}`;
    }
  } else if (pool === "backorder") {
    if (!variant.allowBackorder) {
      return `Backorder not allowed for variant ${variant.id}`;
    }
    if (variant.backorderLimit > 0 && variant.reservedStock + quantity > variant.backorderLimit) {
      return `Backorder limit exceeded for variant ${variant.id}`;
    }
  } else {
    // A key-delivered SKU sells no more than its keys stand behind.
    const onHand = typeof variant.keyStock === "number" ? Math.min(variant.stock, variant.keyStock) : variant.stock;
    const available = onHand - variant.reservedStock;
    if (available < quantity) {
      return `Insufficient stock for variant ${variant.id}. Available: ${available}, Requested: ${quantity}`;
    }
  }
  return null;
}
