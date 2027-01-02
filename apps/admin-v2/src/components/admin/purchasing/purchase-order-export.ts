import { downloadExport } from "~/lib/download-export";
import { printPaper } from "~/lib/print-page";

const exportPath = (id: string) => `/api/v1/admin/inventory/purchase-orders/${encodeURIComponent(id)}/export`;

/** The purchase order's CSV; the API names the file, the PO number is the fallback. */
export async function downloadPurchaseOrderCsv(order: { id: string; displayNumber: string }): Promise<void> {
  await downloadExport(exportPath(order.id), `${order.displayNumber}.csv`);
}

/** Prints the letter to the supplier, as the API writes it. */
export const printPurchaseOrder = (order: { id: string }): Promise<void> => printPaper(`${exportPath(order.id)}?format=html`);
