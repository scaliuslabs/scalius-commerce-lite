import { inventoryMovements, productVariants } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { inArray, sql } from "drizzle-orm";
import {
  buildInventoryLedgerV2Edge,
  type InventoryCounterState,
  type InventoryLedgerPool,
  ledgerVersionKeyRead,
} from "./ledger-v2";
import { defaultInventoryLocationIdSql } from "./locations";

/**
 * A movement's id is its claim's identity: a duplicate is a claim another
 * writer recorded first (its primary key, as PostgreSQL and the SQLite engines name it).
 */
export const INVENTORY_MOVEMENT_ID_UNIQUE = ["inventory_movements_pkey", "inventory_movements.id"] as const;

/** Ledger-v2 movement types written outside the order transition engine. */
export type StockMovementClaimType = "adjusted" | "received" | "transfer_out" | "transfer_in" | "transfer_lost";

/**
 * One guarded ledger-v2 movement (`adjusted` unless another physical type is
 * named: purchase order receipts and transfers, migration 0109). A movement
 * that changes physical stock books it at `locationId`, or at the default
 * location when none is named (product-editor edits, licence-key pools); one
 * that does not leaves the location null. It inserts only while the SKU is
 * still at `before.stockVersion` and live, unless `allowRetired` (units of a
 * transfer already on the road still arrive for a SKU retired meanwhile).
 */
export function buildStockMovementClaim(
  db: Database,
  params: {
    movementId: string;
    variantId: string;
    pool: InventoryLedgerPool;
    quantity: number;
    before: InventoryCounterState;
    after: InventoryCounterState;
    notes: string;
    adminUserId?: string;
    locationId?: string;
    type?: StockMovementClaimType;
    allowRetired?: boolean;
  },
) {
  const edge = buildInventoryLedgerV2Edge({
    pool: params.pool,
    before: params.before,
    after: params.after,
  });
  const location = edge.stockDelta === 0
    ? sql`NULL`
    : params.locationId
      ? sql`${params.locationId}`
      : defaultInventoryLocationIdSql();
  return db
    .insert(inventoryMovements)
    .select(sql`
      SELECT
        ${params.movementId},
        ${params.variantId},
        NULL,
        ${params.type ?? "adjusted"},
        ${params.quantity},
        ${edge.previousStock},
        ${edge.newStock},
        ${params.notes},
        ${params.adminUserId ?? null},
        ${edge.ledgerVersion},
        ${edge.pool},
        ${edge.reservationGeneration},
        ${edge.stockVersionBefore},
        ${edge.stockVersionAfter},
        ${edge.stockDelta},
        ${edge.previousReservedStock},
        ${edge.newReservedStock},
        ${edge.reservedStockDelta},
        ${edge.previousPreorderStock},
        ${edge.newPreorderStock},
        ${edge.preorderStockDelta},
        unixepoch(),
        ${location}
      FROM ${productVariants}
      WHERE ${productVariants.id} = ${params.variantId}
        AND ${productVariants.stockVersion} = ${edge.stockVersionBefore}
        ${params.allowRetired ? sql`` : sql`AND ${productVariants.deletedAt} IS NULL`}
        ${ledgerVersionKeyRead(edge.stockVersionAfter)}
    `)
    .returning({ id: inventoryMovements.id });
}

/** Read replay identities and their original result in sequential D1-safe waves. */
export async function readStockMovementClaims(db: Database, ids: readonly string[]) {
  const fields = {
    id: inventoryMovements.id,
    variantId: inventoryMovements.variantId,
    orderId: inventoryMovements.orderId,
    type: inventoryMovements.type,
    quantity: inventoryMovements.quantity,
    pool: inventoryMovements.pool,
    locationId: inventoryMovements.locationId,
    previousStock: inventoryMovements.previousStock,
    newStock: inventoryMovements.newStock,
    previousPreorderStock: inventoryMovements.previousPreorderStock,
    newPreorderStock: inventoryMovements.newPreorderStock,
  };
  const read = (batch: readonly string[]) => db.select(fields).from(inventoryMovements)
    .where(inArray(inventoryMovements.id, [...batch])).all();
  const rows: Awaited<ReturnType<typeof read>> = [];
  for (let index = 0; index < ids.length; index += 90) {
    rows.push(...await read(ids.slice(index, index + 90)));
  }
  return rows;
}
