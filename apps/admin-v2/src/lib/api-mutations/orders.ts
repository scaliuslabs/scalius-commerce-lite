import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminOrdersByIdTimelineByEventId,
  postApiV1AdminOrders,
  postApiV1AdminOrdersByIdAmendments,
  postApiV1AdminOrdersByIdCod,
  postApiV1AdminOrdersByIdFulfillments,
  postApiV1AdminOrdersByIdFulfillmentsByFulfillmentIdVoid,
  postApiV1AdminOrdersByIdHoldsByHoldIdRelease,
  postApiV1AdminOrdersByIdMarkDelivered,
  postApiV1AdminOrdersByIdNotificationsByOutboxIdResend,
  postApiV1AdminOrdersByIdNotificationsByOutboxIdRetry,
  deleteApiV1AdminOrdersByIdPaymentLink,
  postApiV1AdminOrdersByIdPaymentLink,
  postApiV1AdminOrdersByIdPickupReady,
  postApiV1AdminOrdersByIdRefund,
  postApiV1AdminOrdersByIdRefundAttemptsByAttemptIdReconcile,
  postApiV1AdminOrdersByIdRestore,
  postApiV1AdminOrdersByIdReturns,
  postApiV1AdminOrdersByIdReturnsByReturnIdApprove,
  postApiV1AdminOrdersByIdReturnsByReturnIdCancel,
  postApiV1AdminOrdersByIdReturnsByReturnIdReceive,
  postApiV1AdminOrdersByIdReturnsByReturnIdReconcile,
  postApiV1AdminOrdersByIdShipments,
  postApiV1AdminOrdersByIdShipmentsByShipmentIdReconcile,
  postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknown,
  postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknownLookup,
  postApiV1AdminResourcesOrdersByIdPayments,
  postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes,
  postApiV1AdminOrdersByIdDisputesByDisputeIdOutcome,
  postApiV1AdminOrdersByIdTimeline,
  putApiV1AdminOrdersByIdDetails,
  putApiV1AdminOrdersByIdFulfillmentLocation,
  putApiV1AdminOrdersByIdStatus,
  putApiV1AdminOrdersByIdSupportRequestsByRequestIdStatus,
} from "@scalius/api-client/sdk";
import { translate } from "~/i18n";
import { classifyAdminError, readAdminApiError } from "../admin-api-error";
import { orderToastMessages, type OrderToastMessageKey } from "~/i18n/order-toasts";
import { apiData, type ApiBody } from "../api";
import { subjectOf, useCommand, type CommandOptions } from "../use-command";
import { showOrderNotice } from "../order-notice";
import type {
  ApproveOrderReturnInput,
  CancelOrderReturnInput,
  CreateOrderReturnInput,
  ReceiveOrderReturnInput,
  ReconcileOrderReturnInput,
} from "../order-return-workflow";
import {
  getServerFnError,
  invalidateDashboardQueries,
  queryKeys,
} from "./shared";

type OrderShipmentRef = { orderId: string; shipmentId: string };
export type UpdateOrderStatusInput = { orderId: string } &
  ApiBody<typeof putApiV1AdminOrdersByIdStatus>;
export type UpdateOrderDetailsInput = { orderId: string } &
  ApiBody<typeof putApiV1AdminOrdersByIdDetails>;
export type ConfirmManualOrderAmendmentInput = { id: string } &
  ApiBody<typeof postApiV1AdminOrdersByIdAmendments>;
type ResolveUnknownShipmentBody =
  ApiBody<typeof postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknown>;
/** Flat dialog command; the outcome decides which contract branch it satisfies. */
export type ResolveUnknownShipmentInput = OrderShipmentRef &
  Omit<ResolveUnknownShipmentBody, "outcome" | "operationKey"> & {
    outcome: ResolveUnknownShipmentBody["outcome"];
    externalId?: string;
    trackingId?: string;
  };

const msg = (key: OrderToastMessageKey, vars?: Record<string, string | number>) =>
  translate(orderToastMessages, key, vars);

/** Toast per status the merchant can pick: noun + past verb (ORD-35). */
const STATUS_TOASTS: Partial<Record<string, OrderToastMessageKey>> = {
  confirmed: "toast.status.confirmed",
  completed: "toast.status.completed",
  cancelled: "toast.status.cancelled",
  pending: "toast.status.pending",
};

/**
 * Stock changes are visible in three admin projections: the inventory
 * workspace, product reads (including SKU variants), and the manual-order
 * catalog. Most lifecycle commands only carry an order id, so the affected
 * product ids are not available to narrow this further.
 */
function invalidateOrderInventoryQueries(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.inventory.list() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.products.all });
  void queryClient.invalidateQueries({ queryKey: ["orders", "catalog-products"] });
}

/**
 * Everything the order page reads about one order (detail, shipments,
 * payments, cash collection, returns, messages, timeline), plus the lists and
 * dashboard that summarise it. One action can move several cards at once,
 * e.g. "Mark returned" changes the status, the balance and the Returns card.
 */
export function invalidateOrder(queryClient: QueryClient, orderId: string): Promise<unknown> {
  invalidateDashboardQueries(queryClient);
  return Promise.all([
    queryClient.invalidateQueries({
      predicate: (query) => query.queryKey[0] === "orders" && query.queryKey[2] === orderId,
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.orders.list() }),
  ]);
}

/**
 * A command on one order (`order`, default the input's `orderId`, else `id`).
 * Once it lands, every read of the order is reloaded and the command stays
 * pending until they are back: its dialog closes and its button frees only on
 * a page that shows what it changed, so the action just done is never offered
 * again on the old figures (ADM-07: a refund recorded twice).
 */
export function useOrderCommand<TInput, TData = unknown>(
  { order = subjectOf, onSuccess, ...options }: CommandOptions<TInput, TData> & { order?: (input: NoInfer<TInput>) => string },
) {
  const queryClient = useQueryClient();
  return useCommand<TInput, TData>({
    ...options,
    onSuccess: (data, input) => Promise.all([invalidateOrder(queryClient, order(input)), onSuccess?.(data, input)]),
  });
}

function errorStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

function cachedOrderVersion(queryClient: QueryClient, orderId: string): number | undefined {
  return queryClient.getQueryData<{ version?: number }>(queryKeys.orders.detail(orderId))?.version;
}

/**
 * A refused order action (400 or 409) usually means this tab is stale: the
 * order moved on elsewhere. Reload every card of the order, and when it did
 * change, say so in the page banner instead of leaving old actions on screen.
 * Actions without their own dialog also show the reason in the banner;
 * dialogs show `mutation.error` inline instead. `explainConflict` keeps the
 * server's reason for a 409 ("…already recorded as collected by Kamal.")
 * in the banner instead of the generic "This order changed".
 */
async function onOrderError(
  queryClient: QueryClient,
  orderId: string,
  error: unknown,
  { banner, refresh = false, explainConflict = false }: { banner: boolean; refresh?: boolean; explainConflict?: boolean },
): Promise<void> {
  if (banner) showOrderNotice(orderId, orderErrorMessage(error));
  const status = errorStatus(error);
  const refused = status === 400 || status === 409;
  if (!refused && !refresh) return;
  const before = cachedOrderVersion(queryClient, orderId);
  await invalidateOrder(queryClient, orderId);
  const after = cachedOrderVersion(queryClient, orderId);
  if (status === 409 && explainConflict) {
    showOrderNotice(orderId, orderErrorMessage(error));
  } else if (status === 409 ||(refused && before !== undefined && after !== undefined && after !== before)) {
    showOrderNotice(orderId, msg("error.orderChanged"));
  }
}

/** The action was already done elsewhere (another tab or staff member). */
export function isOrderConflict(error: unknown): boolean {
  return errorStatus(error) === 409;
}

/** A refusal the API names by its reason, worded from the dashboard's own catalog. */
function reasonMessage(error: unknown): string | null {
  const details = readAdminApiError(error)?.details as { reason?: unknown; collectedBy?: unknown } | undefined;
  if (details?.reason === "order_already_returned") return msg("error.alreadyReturned");
  if (details?.reason === "courier_report_changed") return msg("error.courierReportChanged");
  if (details?.reason === "cod_already_collected" && typeof details.collectedBy === "string") {
    return msg("error.codAlreadyCollectedBy", { name: details.collectedBy });
  }
  return null;
}

/**
 * Plain words for a failed order action: the connection only when no answer
 * arrived, a reason the dashboard words itself, else what the server said.
 */
export function orderErrorMessage(error: unknown): string {
  switch (classifyAdminError(error)) {
    case "network": return msg("error.network");
    default: return reasonMessage(error) ?? getServerFnError(error);
  }
}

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

/**
 * The edit page shows a failure inside its review dialog (`mutation.error`).
 * Success is announced by the order editor's save bar, like `useCreateOrder`.
 */
export function useConfirmManualOrderAmendment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ id, ...body }: ConfirmManualOrderAmendmentInput) =>
      apiData(postApiV1AdminOrdersByIdAmendments({ path: { id }, body })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
    },
    onError: () => invalidateOrderInventoryQueries(queryClient),
  });
}

/** Customer and delivery details of an order that hasn't shipped. */
export function useUpdateOrderDetails() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, ...body }: UpdateOrderDetailsInput) =>
      apiData(putApiV1AdminOrdersByIdDetails({ path: { id: orderId }, body })),
    onSuccess: () => {
      toast.success(msg("toast.detailsSaved"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false }),
  });
}

/** A staff comment; one Idempotency-Key per draft, so a repeated Post adds it once. */
export function useAddOrderComment() {
  return useOrderCommand({
    mutationFn: ({ orderId, ...body }: { orderId: string } & ApiBody<typeof postApiV1AdminOrdersByIdTimeline>, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdTimeline({ path: { id: orderId }, body, headers: { "idempotency-key": requestKey } })),
  });
}

/** Deletes the viewer's own comment. */
export function useDeleteOrderComment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, eventId }: { orderId: string; eventId: string }) =>
      apiData(deleteApiV1AdminOrdersByIdTimelineByEventId({ path: { id: orderId, eventId } })),
    onSuccess: () => {
      toast.success(msg("toast.commentDeleted"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

/**
 * Puts a cancelled order's held stock back (a refund's cancel its location
 * refused): the same status change to cancelled, which applies the cancel's
 * stock again and sends the customer nothing.
 */
export function usePutOrderStockBack() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId }: { orderId: string }) =>
      apiData(putApiV1AdminOrdersByIdStatus({ path: { id: orderId }, body: { status: "cancelled", notifyCustomer: false } })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.stockPutBack"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

export function useUpdateOrderStatus() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, ...body }: UpdateOrderStatusInput) =>
      apiData(putApiV1AdminOrdersByIdStatus({ path: { id: orderId }, body })),
    onSuccess: (_result, variables) => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg(STATUS_TOASTS[variables.status] ?? "toast.orderUpdated"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

/** Courier booking; the Delivery card shows a failure next to the Book button. */
export function useCreateOrderShipment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, ...body }: { orderId: string } &
      ApiBody<typeof postApiV1AdminOrdersByIdShipments>) =>
      apiData(postApiV1AdminOrdersByIdShipments({ path: { id: orderId }, body })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.courierBooked"));
    },
    onError: (err, variables) => {
      // The booking may have reached the courier: always reload the truth.
      const refreshed = onOrderError(queryClient, variables.orderId, err, { banner: false, refresh: true });
      invalidateOrderInventoryQueries(queryClient);
      return refreshed;
    },
  });
}

export type CreateFulfillmentInput = { orderId: string } &
  Omit<ApiBody<typeof postApiV1AdminOrdersByIdFulfillments>, "requestKey">;

const FULFILLMENT_TOASTS: Record<CreateFulfillmentInput["kind"], OrderToastMessageKey> = {
  ship: "toast.fulfilled",
  pickup: "toast.pickedUp",
  service: "toast.serviceDone",
};

/**
 * Hand units over: sent with your own rider, picked up at the counter, or a
 * service performed. One request key per intent, so a double click or a
 * retry replays the first fulfilment instead of recording a second one.
 * The dialog shows a failure inline.
 */
export function useCreateFulfillment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    name: "orders.fulfillment",
    mutationFn: ({ orderId, ...body }: CreateFulfillmentInput, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdFulfillments({ path: { id: orderId }, body: { ...body, requestKey } })),
    onSuccess: (_data, variables) => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg(FULFILLMENT_TOASTS[variables.kind]));
    },
    // Recorded or not, the order may have moved: reload it; cash may be recorded by someone else.
    onError: (err, variables) => {
      const refreshed = onOrderError(queryClient, variables.orderId, err, { banner: false, explainConflict: true });
      invalidateOrderInventoryQueries(queryClient);
      return refreshed;
    },
  });
}

/**
 * Void a fulfilment (an own-rider parcel that came back): its units go back
 * on the unsent list, still reserved.
 */
export function useVoidFulfillment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    subject: ({ fulfillmentId }) => fulfillmentId,
    mutationFn: ({ orderId, fulfillmentId }: { orderId: string; fulfillmentId: string }, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdFulfillmentsByFulfillmentIdVoid({
        path: { id: orderId, fulfillmentId },
        body: {},
        headers: { "idempotency-key": requestKey },
      })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.fulfillmentVoided"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false, refresh: true }),
  });
}

/** Where an unshipped order's stock leaves from (an active location, or null for the default). */
export function useSetOrderFulfillmentLocation() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, locationId, expectedVersion }: { orderId: string; locationId: string | null; expectedVersion: number }) =>
      apiData(putApiV1AdminOrdersByIdFulfillmentLocation({ path: { id: orderId }, body: { locationId, expectedVersion } })),
    onSuccess: () => {
      toast.success(msg("toast.fulfillmentLocationChanged"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true, refresh: true }),
  });
}

/** Tell the buyer a pickup order is ready to collect. */
export function useMarkPickupReady() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId }: { orderId: string }, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdPickupReady({ path: { id: orderId }, body: {}, headers: { "idempotency-key": requestKey } })),
    onSuccess: () => {
      toast.success(msg("toast.pickupReady"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

/** A shipped, fully sent, already-paid order reached the buyer (Delivery card and next step). */
export function useMarkOrderDelivered() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId }: { orderId: string }) =>
      apiData(postApiV1AdminOrdersByIdMarkDelivered({ path: { id: orderId }, body: {} })),
    onSuccess: () => {
      toast.success(msg("toast.status.delivered"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

/**
 * Release an app's hold after staff review (orders.change_status). The
 * confirm dialog closes on click, so a refusal goes to the page banner.
 */
export function useReleaseOrderHold() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, holdId }: { orderId: string; holdId: string }) =>
      apiData(postApiV1AdminOrdersByIdHoldsByHoldIdRelease({ path: { id: orderId, holdId } })),
    onSuccess: () => {
      toast.success(msg("toast.holdReleased"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true, refresh: true }),
  });
}

/** Refund dialog; a failure stays inside the dialog. */
export function useRefundOrder() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    // `lines` names the order lines the refund is for (the amount stays the money);
    // the intersection keeps this compiling before and after the SDK carries the field.
    mutationFn: ({ orderId, ...body }: { orderId: string; lines?: Array<{ orderItemId: string; quantity: number }> } &
      Omit<ApiBody<typeof postApiV1AdminOrdersByIdRefund>, "requestKey">, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdRefund({ path: { id: orderId }, body: { ...body, requestKey } })),
    onSuccess: (result) => {
      if (result.isFullRefund) invalidateOrderInventoryQueries(queryClient);
      // A refund the provider is still completing is worded by the dialog, with its amount on its way.
      if (!((result.processingAmountMinor ?? 0) > 0)) {
        toast.success(msg(result.manualSettlementRecorded ? "toast.cashRefundRecorded" : "toast.refunded"));
      }
      if (result.sideEffectErrors > 0) {
        toast.warning(msg("toast.refundFollowUp"), { description: msg("toast.refundFollowUpDetail") });
      }
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false }),
  });
}

/** A private link for the customer to pay the order: returned to copy, or sent to the order's contact. */
export function useSendOrderPaymentLink() {
  const queryClient = useQueryClient();
  const command = useOrderCommand({
    // A copied link is a secret answered once, so its call is never replayed under a key; a message is sent once per key.
    mutationFn: ({ orderId, ...body }: { orderId: string } & ApiBody<typeof postApiV1AdminOrdersByIdPaymentLink>, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdPaymentLink({
        path: { id: orderId }, body, ...(body.via === "copy" ? {} : { headers: { "idempotency-key": requestKey } }),
      })),
    onSuccess: (_result, variables) => {
      if (variables.via !== "copy") toast.success(msg("toast.paymentLinkSent"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false }),
  });
  return { ...command, copied: () => toast.success(msg("toast.paymentLinkCopied")) };
}

export function useTurnOffOrderPaymentLinks() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId }: { orderId: string }) => apiData(deleteApiV1AdminOrdersByIdPaymentLink({ path: { id: orderId } })),
    onSuccess: () => { toast.success(msg("toast.paymentLinksOff")); },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

export function useReconcileRefundAttempt() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, attemptId }: { orderId: string; attemptId: string }) =>
      apiData(postApiV1AdminOrdersByIdRefundAttemptsByAttemptIdReconcile({
        path: { id: orderId, attemptId },
      })),
    onSuccess: (result) => {
      if (result.status === "finalized") {
        invalidateOrderInventoryQueries(queryClient);
        toast.success(msg("toast.refundCheckDone"));
      } else if (result.status === "failed") {
        toast.warning(msg("toast.refundCheckFailed"));
      } else {
        toast.info(msg("toast.refundCheckPending"));
      }
      if (result.sideEffectErrors > 0) {
        toast.warning(msg("toast.refundFollowUp"), { description: msg("toast.refundFollowUpDetail") });
      }
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

export function useReconcileShipment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    // `courierReport`: staff's decision on a courier's report the shipment is held for.
    // `report`: the courier's report staff saw (its state and words); a different one is refused as changed.
    mutationFn: ({ orderId, shipmentId, courierReport, report }: OrderShipmentRef & { courierReport?: "apply" | "keep"; report?: { status: string; rawStatus: string } }) =>
      apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdReconcile({
        path: { id: orderId, shipmentId },
        body: courierReport && report ? { courierReport, report } : {},
      })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.shipmentRepaired"));
    },
    onError: (err, variables) => {
      const refreshed = onOrderError(queryClient, variables.orderId, err, { banner: true });
      invalidateOrderInventoryQueries(queryClient);
      return refreshed;
    },
  });
}

export function useLookupUnknownShipment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    subject: ({ shipmentId }) => shipmentId,
    mutationFn: ({ orderId, shipmentId, expectedOrderVersion }: OrderShipmentRef &
      Omit<ApiBody<typeof postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknownLookup>, "operationKey">, operationKey: string) =>
      apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknownLookup({
        path: { id: orderId, shipmentId },
        body: { expectedOrderVersion, operationKey },
      })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.courierChecked"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

export function useResolveUnknownShipment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    subject: ({ shipmentId }) => shipmentId,
    mutationFn: ({ orderId, shipmentId, ...body }: ResolveUnknownShipmentInput, operationKey: string) =>
      apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknown({
        path: { id: orderId, shipmentId },
        body: { ...body, operationKey } as ResolveUnknownShipmentBody,
      })),
    onSuccess: (result) => {
      if (result.status === "repaired") invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.courierRecorded"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false }),
  });
}

/** Cash collected, failed delivery or returned by the courier; dialogs show failures inline. */
export function useUpdateOrderCod() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, ...body }: { orderId: string } &
      ApiBody<typeof postApiV1AdminOrdersByIdCod>) =>
      apiData(postApiV1AdminOrdersByIdCod({ path: { id: orderId }, body })),
    onSuccess: (_data, variables) => {
      if (variables.action === "collected") invalidateOrderInventoryQueries(queryClient);
      toast.success(msg(
        variables.action === "collected" ? "toast.codCollected"
          : variables.action === "failed" ? "toast.codFailed" : "toast.codReturned",
      ));
    },
    // Already recorded in another tab: the dialog closes and the banner says by whom (R3-ORD-10).
    onError: (err, variables) => {
      const refreshed = onOrderError(queryClient, variables.orderId, err, { banner: false, explainConflict: true });
      if (variables.action === "collected") invalidateOrderInventoryQueries(queryClient);
      return refreshed;
    },
  });
}

/**
 * Money received against an invoice (net terms): a retry after a lost
 * answer records nothing twice.
 */
export function useRecordOrderPayment() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, ...body }: { orderId: string } &
      ApiBody<typeof postApiV1AdminResourcesOrdersByIdPayments>, requestKey: string) =>
      apiData(postApiV1AdminResourcesOrdersByIdPayments({ path: { id: orderId }, headers: { "idempotency-key": requestKey }, body })),
    onSuccess: () => {
      toast.success(msg("toast.paymentRecorded"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false, explainConflict: true }),
  });
}

/**
 * A chargeback recorded by hand on a payment whose gateway reports none: a
 * retry records nothing twice.
 */
export function useRecordOrderDispute() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    subject: ({ paymentId }) => paymentId,
    mutationFn: ({ orderId, paymentId, ...body }: { orderId: string; paymentId: string } &
      ApiBody<typeof postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes>, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes({ path: { id: orderId, paymentId }, headers: { "idempotency-key": requestKey }, body })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [...queryKeys.dashboard.all, "home", "disputes"] });
      toast.success(msg("toast.disputeRecorded"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false, explainConflict: true }),
  });
}

/** The outcome of a chargeback recorded by hand: won gives the money back to the order, lost keeps it taken. */
export function useResolveOrderDispute() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, disputeId, outcome }: { orderId: string; disputeId: string; outcome: "won" | "lost" }) =>
      apiData(postApiV1AdminOrdersByIdDisputesByDisputeIdOutcome({ path: { id: orderId, disputeId }, body: { outcome } })),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: [...queryKeys.dashboard.all, "home", "disputes"] });
      toast.success(msg(variables.outcome === "won" ? "toast.disputeWon" : "toast.disputeLost"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

export function useRetryOrderNotification() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    subject: ({ outboxId }) => outboxId,
    mutationFn: ({ orderId, outboxId }: { orderId: string; outboxId: string }) =>
      apiData(postApiV1AdminOrdersByIdNotificationsByOutboxIdRetry({
        path: { id: orderId, outboxId },
      })),
    onSuccess: (result) => {
      toast.success(msg(result.enqueued ? "toast.messageQueued" : "toast.messageLater"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

export function useResendOrderNotification() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    subject: ({ outboxId }) => outboxId,
    mutationFn: ({ orderId, outboxId }: { orderId: string; outboxId: string }, resendRequestId: string) =>
      apiData(postApiV1AdminOrdersByIdNotificationsByOutboxIdResend({
        path: { id: orderId, outboxId },
        body: { resendRequestId },
      })),
    onSuccess: (result) => {
      toast.success(msg(result.enqueued ? "toast.messageQueued" : "toast.messageLater"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: true }),
  });
}

/** Customer request review; accepting a cancellation cancels the order on the server. */
export function useResolveOrderSupportRequest() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    subject: ({ requestId }) => requestId,
    createKey: () => returnCommandKey("support-request"),
    mutationFn: ({ orderId, requestId, status, note, returnRequest }: {
      orderId: string;
      requestId: string;
      returnRequest?: Omit<SupportReturnRequest, "commandKey">;
    } & Omit<ApiBody<typeof putApiV1AdminOrdersByIdSupportRequestsByRequestIdStatus>, "returnRequest">, commandKey: string) =>
      apiData(putApiV1AdminOrdersByIdSupportRequestsByRequestIdStatus({
        path: { id: orderId, requestId },
        body: { status, note: note ?? null, returnRequest: returnRequest && { ...returnRequest, commandKey } },
      })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.requestUpdated"));
    },
    onError: (err, variables) => onOrderError(queryClient, variables.orderId, err, { banner: false, refresh: true }),
  });
}

type SupportReturnRequest = NonNullable<ApiBody<typeof putApiV1AdminOrdersByIdSupportRequestsByRequestIdStatus>["returnRequest"]>;

function returnCommandKey(action: string): string {
  return `return:${action}:${crypto.randomUUID()}`;
}

function useOrderReturnMutation<Input extends { orderId: string }, Result>(
  action: string,
  mutationFn: (input: Input, commandKey: string) => Promise<Result>,
  onDone: (queryClient: QueryClient, result: Result, input: Input) => void,
) {
  const queryClient = useQueryClient();
  return useOrderCommand({
    // A new return belongs to its order; a command on one acts on that return.
    subject: (input) => (input as { returnId?: string }).returnId ?? input.orderId,
    createKey: () => returnCommandKey(action),
    mutationFn,
    onSuccess: (result: Result, input: Input) => {
      onDone(queryClient, result, input);
    },
    // The return may have changed elsewhere: always reload it.
    onError: (err: unknown, input: Input) => onOrderError(queryClient, input.orderId, err, { banner: false, refresh: true }),
  });
}

export function useCreateOrderReturn() {
  return useOrderReturnMutation(
    "create",
    ({ orderId, ...body }: CreateOrderReturnInput, commandKey: string) =>
      apiData(postApiV1AdminOrdersByIdReturns({ path: { id: orderId }, body: { ...body, commandKey } })),
    () => toast.success(msg("toast.returnRequested")),
  );
}

export function useApproveOrderReturn() {
  return useOrderReturnMutation(
    "approve",
    ({ orderId, returnId, ...body }: ApproveOrderReturnInput, commandKey: string) =>
      apiData(postApiV1AdminOrdersByIdReturnsByReturnIdApprove({ path: { id: orderId, returnId }, body: { ...body, commandKey } })),
    (_client, result) => toast.success(msg(result.status === "rejected" ? "toast.returnRejected" : "toast.returnApproved")),
  );
}

export function useReceiveOrderReturn() {
  return useOrderReturnMutation(
    "receive",
    ({ orderId, returnId, ...body }: ReceiveOrderReturnInput, commandKey: string) =>
      apiData(postApiV1AdminOrdersByIdReturnsByReturnIdReceive({ path: { id: orderId, returnId }, body: { ...body, commandKey } })),
    (queryClient, result, input) => {
      if (input.lines.some((line) => line.restockQuantity > 0)) invalidateOrderInventoryQueries(queryClient);
      toast.success(msg(result.status === "completed" ? "toast.returnReceived" : "toast.receiptRecorded"));
    },
  );
}

export function useCancelOrderReturn() {
  return useOrderReturnMutation(
    "cancel",
    ({ orderId, returnId, ...body }: CancelOrderReturnInput, commandKey: string) =>
      apiData(postApiV1AdminOrdersByIdReturnsByReturnIdCancel({ path: { id: orderId, returnId }, body: { ...body, commandKey } })),
    () => toast.success(msg("toast.returnCancelled")),
  );
}

export function useReconcileOrderReturn() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ orderId, returnId }: ReconcileOrderReturnInput) =>
      apiData(postApiV1AdminOrdersByIdReturnsByReturnIdReconcile({ path: { id: orderId, returnId } })),
    onSuccess: () => {
      invalidateOrderInventoryQueries(queryClient);
      toast.success(msg("toast.receiptRecorded"));
    },
    onError: (err, variables) => {
      const refreshed = onOrderError(queryClient, variables.orderId, err, { banner: true });
      invalidateOrderInventoryQueries(queryClient);
      return refreshed;
    },
  });
}

export function useRestoreOrder() {
  const queryClient = useQueryClient();
  return useOrderCommand({
    mutationFn: ({ id, expectedVersion }: { id: string; expectedVersion: number }) =>
      apiData(postApiV1AdminOrdersByIdRestore({ path: { id }, body: { expectedVersion } })),
    onSuccess: () => {
      toast.success(msg("toast.orderRestored"));
    },
    onError: (err, input) => onOrderError(queryClient, input.id, err, { banner: true }),
  });
}
