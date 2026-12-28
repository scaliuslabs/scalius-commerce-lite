import { createFileRoute } from "@tanstack/react-router";
import { PurchaseOrderDetail } from "~/components/admin/purchasing/PurchaseOrderDetail";
import { PurchaseOrderEditor } from "~/components/admin/purchasing/PurchaseOrderEditor";
import { useDocumentSession } from "~/components/admin/purchasing/stock-document";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { purchaseOrderQueryOptions } from "~/lib/api-query-options/purchasing";
import { loadEditorRecord } from "~/lib/route-query-warming";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/admin/inventory/purchase-orders/$purchaseOrderId/")({
  loader: ({ context: { queryClient }, params }) =>
    loadEditorRecord(queryClient, purchaseOrderQueryOptions(params.purchaseOrderId)),
  head: () => pageHead("purchaseOrder"),
  errorComponent: RouteErrorComponent,
  component: PurchaseOrderPage,
});

/** A draft opens in the editor (for staff who can edit); anything else in the detail view. */
function PurchaseOrderPage() {
  const { purchaseOrderId } = Route.useParams();
  const { data: order, key, reload } = useDocumentSession(purchaseOrderQueryOptions(purchaseOrderId));
  const { inventory: { canDraftPurchaseOrders: canEdit } } = useCatalogActionPermissions();
  return order.status === "draft" && canEdit
    ? <PurchaseOrderEditor key={key} order={order} />
    : <PurchaseOrderDetail key={key} order={order} onReload={reload} />;
}
