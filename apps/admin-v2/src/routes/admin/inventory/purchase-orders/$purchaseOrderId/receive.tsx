import { createFileRoute } from "@tanstack/react-router";
import { PurchaseOrderReceive } from "~/components/admin/purchasing/PurchaseOrderReceive";
import { useDocumentSession } from "~/components/admin/purchasing/stock-document";
import { purchaseOrderQueryOptions } from "~/lib/api-query-options/purchasing";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/inventory/purchase-orders/$purchaseOrderId/receive")({
  loader: ({ context: { queryClient }, params }) =>
    loadEditorRecord(queryClient, purchaseOrderQueryOptions(params.purchaseOrderId)),
  head: () => pageHead("receiveItems"),
  errorComponent: RouteErrorComponent,
  component: ReceivePurchaseOrderPage,
});

function ReceivePurchaseOrderPage() {
  const { purchaseOrderId } = Route.useParams();
  const { data: order, key, reload } = useDocumentSession(purchaseOrderQueryOptions(purchaseOrderId));
  return <PurchaseOrderReceive key={key} order={order} onReload={reload} />;
}
