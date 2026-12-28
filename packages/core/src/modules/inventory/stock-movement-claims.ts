import { inventoryMovements } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { inArray } from "drizzle-orm";

/**
 * A movement's id is its claim's identity: a duplicate is a claim another
 * writer recorded first (its primary key, as PostgreSQL and the SQLite engines name it).
 */
export const INVENTORY_MOVEMENT_ID_UNIQUE = ["inventory_movements_pkey", "inventory_movements.id"] as const;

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
