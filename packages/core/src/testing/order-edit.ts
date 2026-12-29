// Test-only: an edit of a placed order as staff make one, previewed and then
// confirmed as previewed.
import { eq } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { confirmOrderEdit, previewOrderEdit, type OrderEditConfirmation, type OrderEditInput, type OrderEditPreview, type OrderEditResult, type OrderEditServices } from "../modules/orders";

export type OrderChangeInput = Omit<OrderEditInput, "expectedVersion"> & { expectedVersion?: number; requestKey?: string };

/** The confirm of `change` as the order stands now, and its preview. */
export async function reviewedOrderEdit(db: Database, orderId: string, { requestKey = crypto.randomUUID(), ...change }: OrderChangeInput, services?: OrderEditServices): Promise<{ preview: OrderEditPreview; confirmation: OrderEditConfirmation }> {
  const [order] = await db.select({ version: orders.version }).from(orders).where(eq(orders.id, orderId));
  const input = { expectedVersion: order!.version, ...change };
  const preview = await previewOrderEdit(db, orderId, input, services);
  return { preview, confirmation: { ...input, requestKey, quoteFingerprint: preview.quoteFingerprint, expectedTotalMinor: preview.money.total.afterMinor } };
}

export async function editOrderItems(db: Database, orderId: string, change: OrderChangeInput, { actor = "admin_1", services }: { actor?: string; services?: OrderEditServices } = {}): Promise<{ preview: OrderEditPreview; result: OrderEditResult }> {
  const { preview, confirmation } = await reviewedOrderEdit(db, orderId, change, services);
  return { preview, result: await confirmOrderEdit(db, orderId, confirmation, actor, services) };
}
