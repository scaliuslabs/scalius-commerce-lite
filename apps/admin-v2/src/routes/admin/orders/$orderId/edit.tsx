import { createFileRoute } from "@tanstack/react-router";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { OrderItemsEditor } from "~/components/admin/order-edit/OrderItemsEditor";
import { editQuoteOptions } from "~/components/admin/order-edit/edit-quote";
import { orderQueryOptions } from "~/lib/api-query-options/orders";
import { formatOrderNumber } from "~/lib/order-number";
import { pageHead } from "~/i18n/page-titles";
import { loadEditorRecord, viewerHolds } from "~/lib/route-query-warming";
import { OrderFormRouteError } from "../-OrderFormRouteError";

export const Route = createFileRoute("/admin/orders/$orderId/edit")({
  loader: async ({ context, params }) => {
    const order = await loadEditorRecord(context.queryClient, orderQueryOptions(params.orderId));
    // What may change; a refusal is the page's to say.
    if (order.editReadiness.items.allowed && viewerHolds(context, PERMISSIONS.ORDERS_EDIT)) {
      await context.queryClient.prefetchQuery(editQuoteOptions(order.id, order.version, {}));
    }
    return { orderNumber: order.orderNumber };
  },
  head: ({ loaderData, params }) => pageHead("editOrder", {
    number: formatOrderNumber(loaderData?.orderNumber ?? null, params.orderId),
  }),
  errorComponent: OrderFormRouteError,
  component: EditOrderPage,
});

function EditOrderPage() {
  return <OrderItemsEditor orderId={Route.useParams().orderId} />;
}
