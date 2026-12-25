import { downloadExport } from "~/lib/download-export";

/** The purchase order's CSV; the API names the file, the PO number is the fallback. */
export async function downloadPurchaseOrderCsv(order: { id: string; displayNumber: string }): Promise<void> {
  await downloadExport(`/api/v1/admin/inventory/purchase-orders/${encodeURIComponent(order.id)}/export`, `${order.displayNumber}.csv`);
}
