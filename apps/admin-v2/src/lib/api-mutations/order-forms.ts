// The saves of the order forms (a new order, an edit of a placed one's items, its contact and address): with those forms, so the order list and the order page don't download them.
import { useQueryClient } from "@tanstack/react-query";
import { postApiV1AdminOrders, postApiV1AdminResourcesOrdersByIdEdits, putApiV1AdminOrdersByIdDetails } from "@scalius/api-client/sdk";
import { apiData, type ApiBody, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";
import { useCommand } from "../use-command";
import { invalidateOrderInventoryQueries, useOrderCommand } from "./orders";
import { invalidateDashboardQueries } from "./shared";

type UpdateOrderDetailsInput = { orderId: string } & ApiBody<typeof putApiV1AdminOrdersByIdDetails>;
export type EditOrderItemsInput = { orderId: string } & ApiBody<typeof postApiV1AdminResourcesOrdersByIdEdits>;

/**
 * Saves the edit staff reviewed, items and money in one write. Its review
 * dialog shows a failure; a lost answer keeps the request's key, so trying
 * again never edits twice, not even from the page opened anew.
 */
export const useEditOrderItems = () => useOrderCommand({
  name: "order-items-edit", stock: true, failure: "dialog",
  mutationFn: ({ orderId, ...body }: EditOrderItemsInput, requestKey) =>
    apiData(postApiV1AdminResourcesOrdersByIdEdits({ path: { id: orderId }, headers: { "idempotency-key": requestKey }, body })),
});

export function useCreateOrder() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: (body: ApiBody<typeof postApiV1AdminOrders>) =>
      apiData(postApiV1AdminOrders({ body })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.orders.list() });
      invalidateDashboardQueries(queryClient);
      invalidateOrderInventoryQueries(queryClient);
    },
  });
}

/** Customer and delivery details of an order that hasn't shipped. */
export const useUpdateOrderDetails = () => useOrderCommand({
  done: "toast.detailsSaved", failure: "dialog",
  mutationFn: ({ orderId, ...body }: UpdateOrderDetailsInput) =>
    apiData(putApiV1AdminOrdersByIdDetails({ path: { id: orderId }, body })),
});

/** Checks a details edit and says what delivery to its address costs; saves nothing. */
export const useCheckOrderDetails = () => useCommand({
  mutationFn: ({ orderId, ...body }: UpdateOrderDetailsInput & { dryRun: true }) =>
    apiData(putApiV1AdminOrdersByIdDetails({ path: { id: orderId }, body })),
});
export type OrderDeliveryChange = NonNullable<ApiResult<typeof putApiV1AdminOrdersByIdDetails>["deliveryChange"]>;
