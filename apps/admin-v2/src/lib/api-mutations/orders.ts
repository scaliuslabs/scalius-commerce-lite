import { isOrderRunRefusal } from "@scalius/shared/bulk-order-refusals";
import { orderRunRefusalText } from "~/i18n/order-run-refusals";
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
  postApiV1AdminOrdersByIdPaymentIssuesByIssueIdSettle,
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
  postApiV1AdminOrdersByIdShipmentsByShipmentIdBack,
  postApiV1AdminOrdersByIdShipmentsByShipmentIdCancel,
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
import { formatDateTime, translate } from "~/i18n";
import { classifyAdminError, readAdminApiError } from "../admin-api-error";
import { orderToastMessages, type OrderToastMessageKey } from "~/i18n/order-toasts";
import { apiData, type ApiBody, type ApiResult } from "../api";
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

type OrderRef = { orderId: string };
type OrderShipmentRef = OrderRef & { shipmentId: string };
export type UpdateOrderStatusInput = OrderRef &
  ApiBody<typeof putApiV1AdminOrdersByIdStatus>;
export type UpdateOrderDetailsInput = OrderRef &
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

interface OrderCommandOptions<TInput, TData> extends CommandOptions<TInput, TData> {
  order?: (input: NoInfer<TInput>) => string;
  /** The success toast, or none. */
  done?: OrderToastMessageKey | ((result: TData, input: TInput) => OrderToastMessageKey);
  /**
   * Whether it moved stock: `true` also after a failure, whose request may have
   * landed; a function decides (its result is undefined after a failure).
   */
  stock?: boolean | ((input: TInput, result: TData | undefined) => boolean);
  /**
   * Where a failure is said: the page's `banner`, or the `dialog`, which shows
   * the command's `error`. A refusal also reloads the order (`onOrderError`).
   */
  failure?: "banner" | "dialog";
  /** Reload the order after any failure, not only a refusal. */
  reloadOnFailure?: boolean;
  /** Keep the server's reason for a 409 in the banner. */
  explainConflict?: boolean;
}

/** `stock` for a command that moved it only if it went through. */
const onceLanded = (_input: unknown, result: unknown) => result !== undefined;

/**
 * A command on one order (`order`, default the input's `orderId`, else `id`).
 * Once it lands, every read of the order is reloaded and the command stays
 * pending until they are back: its dialog closes and its button frees only on
 * a page that shows what it changed, so the action just done is never offered
 * again on the old figures (ADM-07: a refund recorded twice).
 */
export function useOrderCommand<TInput, TData = unknown>({
  order = subjectOf, done, stock = false, failure, reloadOnFailure, explainConflict, onSuccess, onError, ...options
}: OrderCommandOptions<TInput, TData>) {
  const queryClient = useQueryClient();
  const refreshStock = (input: TInput, result?: TData) => {
    if (typeof stock === "function" ? stock(input, result) : stock) invalidateOrderInventoryQueries(queryClient);
  };
  return useCommand<TInput, TData>({
    ...options,
    onSuccess: (result, input) => {
      const reloaded = invalidateOrder(queryClient, order(input));
      refreshStock(input, result);
      if (done) toast.success(msg(typeof done === "function" ? done(result, input) : done));
      return Promise.all([reloaded, onSuccess?.(result, input)]);
    },
    onError: (error, input) => {
      const reloaded = failure && onOrderError(queryClient, order(input), error, {
        banner: failure === "banner", refresh: reloadOnFailure, explainConflict,
      });
      refreshStock(input);
      return Promise.all([reloaded, onError?.(error, input)]);
    },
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
  const details = readAdminApiError(error)?.details as { reason?: unknown; collectedBy?: unknown; quantity?: unknown; requestedAt?: unknown } | undefined;
  if (details?.reason === "courier_report_changed") return msg("error.courierReportChanged");
  if (details?.reason === "parcel_taken_in") return msg("error.parcelTakenIn");
  if (details?.reason === "open_return" && typeof details.requestedAt === "string") {
    return msg("error.openReturn", { count: Number(details.quantity), date: formatDateTime(new Date(details.requestedAt), { dateStyle: "medium" }) });
  }
  if (details?.reason === "cod_already_collected" && typeof details.collectedBy === "string") {
    return msg("error.codAlreadyCollectedBy", { name: details.collectedBy });
  }
  if (isOrderRunRefusal(details?.reason)) return orderRunRefusalText(details.reason, error instanceof Error ? error.message : null);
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
export const useConfirmManualOrderAmendment = () => useOrderCommand({
  stock: true,
  mutationFn: ({ id, ...body }: ConfirmManualOrderAmendmentInput) =>
    apiData(postApiV1AdminOrdersByIdAmendments({ path: { id }, body })),
});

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

/** A staff comment; one Idempotency-Key per draft, so a repeated Post adds it once. */
export const useAddOrderComment = () => useOrderCommand({
  mutationFn: ({ orderId, ...body }: OrderRef & ApiBody<typeof postApiV1AdminOrdersByIdTimeline>, requestKey: string) =>
    apiData(postApiV1AdminOrdersByIdTimeline({ path: { id: orderId }, body, headers: { "idempotency-key": requestKey } })),
});

/** Deletes the viewer's own comment. */
export const useDeleteOrderComment = () => useOrderCommand({
  done: "toast.commentDeleted", failure: "banner",
  mutationFn: ({ orderId, eventId }: OrderRef & { eventId: string }) =>
    apiData(deleteApiV1AdminOrdersByIdTimelineByEventId({ path: { id: orderId, eventId } })),
});

/**
 * Puts a cancelled order's held stock back (a refund's cancel its location
 * refused): the same status change to cancelled, which applies the cancel's
 * stock again and sends the customer nothing.
 */
export const usePutOrderStockBack = () => useOrderCommand({
  done: "toast.stockPutBack", failure: "banner", stock: onceLanded,
  mutationFn: ({ orderId }: OrderRef) =>
    apiData(putApiV1AdminOrdersByIdStatus({ path: { id: orderId }, body: { status: "cancelled", notifyCustomer: false } })),
});

export const useUpdateOrderStatus = () => useOrderCommand({
  done: (_result, { status }) => STATUS_TOASTS[status] ?? "toast.orderUpdated", failure: "banner", stock: onceLanded,
  mutationFn: ({ orderId, ...body }: UpdateOrderStatusInput) =>
    apiData(putApiV1AdminOrdersByIdStatus({ path: { id: orderId }, body })),
});

/** Courier booking; the Delivery card shows a failure next to the Book button. It may have reached the courier: always reload the truth. */
export const useCreateOrderShipment = () => useOrderCommand({
  done: "toast.courierBooked", failure: "dialog", reloadOnFailure: true, stock: true,
  mutationFn: ({ orderId, ...body }: OrderRef & ApiBody<typeof postApiV1AdminOrdersByIdShipments>) =>
    apiData(postApiV1AdminOrdersByIdShipments({ path: { id: orderId }, body })),
});

export type CreateFulfillmentInput = OrderRef &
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
 * The dialog shows a failure inline; cash may be recorded by someone else.
 */
export const useCreateFulfillment = () => useOrderCommand({
  name: "orders.fulfillment",
  done: (_result, { kind }) => FULFILLMENT_TOASTS[kind], failure: "dialog", explainConflict: true, stock: true,
  mutationFn: ({ orderId, ...body }: CreateFulfillmentInput, requestKey: string) =>
    apiData(postApiV1AdminOrdersByIdFulfillments({ path: { id: orderId }, body: { ...body, requestKey } })),
});

/**
 * Void a fulfilment (an own-rider parcel that came back): its units go back
 * on the unsent list, still reserved.
 */
export const useVoidFulfillment = () => useOrderCommand({
  subject: ({ fulfillmentId }) => fulfillmentId,
  done: "toast.fulfillmentVoided", failure: "dialog", reloadOnFailure: true, stock: onceLanded,
  mutationFn: ({ orderId, fulfillmentId }: OrderRef & { fulfillmentId: string }, requestKey: string) =>
    apiData(postApiV1AdminOrdersByIdFulfillmentsByFulfillmentIdVoid({
      path: { id: orderId, fulfillmentId }, body: {}, headers: { "idempotency-key": requestKey },
    })),
});

/** Where an unshipped order's stock leaves from (an active location, or null for the default). */
export const useSetOrderFulfillmentLocation = () => useOrderCommand({
  done: "toast.fulfillmentLocationChanged", failure: "banner", reloadOnFailure: true,
  mutationFn: ({ orderId, locationId, expectedVersion }: OrderRef & { locationId: string | null; expectedVersion: number }) =>
    apiData(putApiV1AdminOrdersByIdFulfillmentLocation({ path: { id: orderId }, body: { locationId, expectedVersion } })),
});

/** Tell the buyer a pickup order is ready to collect. */
export const useMarkPickupReady = () => useOrderCommand({
  done: "toast.pickupReady", failure: "banner",
  mutationFn: ({ orderId }: OrderRef, requestKey: string) =>
    apiData(postApiV1AdminOrdersByIdPickupReady({ path: { id: orderId }, body: {}, headers: { "idempotency-key": requestKey } })),
});

/** A shipped, fully sent, already-paid order reached the buyer (Delivery card and next step). */
export const useMarkOrderDelivered = () => useOrderCommand({
  done: "toast.status.delivered", failure: "banner",
  mutationFn: ({ orderId, notifyCustomer }: OrderRef & { notifyCustomer?: false }) =>
    apiData(postApiV1AdminOrdersByIdMarkDelivered({ path: { id: orderId }, body: { notifyCustomer } })),
});

/**
 * Release an app's hold after staff review (orders.change_status). The
 * confirm dialog closes on click, so a refusal goes to the page banner.
 */
export const useReleaseOrderHold = () => useOrderCommand({
  done: "toast.holdReleased", failure: "banner", reloadOnFailure: true,
  mutationFn: ({ orderId, holdId }: OrderRef & { holdId: string }) =>
    apiData(postApiV1AdminOrdersByIdHoldsByHoldIdRelease({ path: { id: orderId, holdId } })),
});

function warnOfRefundFollowUp({ sideEffectErrors }: { sideEffectErrors: number }): void {
  if (sideEffectErrors > 0) toast.warning(msg("toast.refundFollowUp"), { description: msg("toast.refundFollowUpDetail") });
}

/** Refund dialog; a failure stays inside the dialog. */
export const useRefundOrder = () => useOrderCommand({
  failure: "dialog", stock: (_input, result) => result?.isFullRefund === true,
  mutationFn: ({ orderId, ...body }: OrderRef & Omit<ApiBody<typeof postApiV1AdminOrdersByIdRefund>, "requestKey">, requestKey: string) =>
    apiData(postApiV1AdminOrdersByIdRefund({ path: { id: orderId }, body: { ...body, requestKey } })),
  onSuccess: (result) => {
    // A refund the provider is still completing is worded by the dialog, with its amount on its way.
    if (!((result.processingAmountMinor ?? 0) > 0)) {
      toast.success(msg(result.manualSettlementRecorded ? "toast.cashRefundRecorded" : "toast.refunded"));
    }
    warnOfRefundFollowUp(result);
  },
});

/** A private link for the customer to pay the order: returned to copy, or sent to the order's contact. */
export function useSendOrderPaymentLink() {
  const command = useOrderCommand({
    failure: "dialog",
    // A copied link is a secret answered once, so its call is never replayed under a key; a message is sent once per key.
    mutationFn: ({ orderId, ...body }: OrderRef & ApiBody<typeof postApiV1AdminOrdersByIdPaymentLink>, requestKey: string) =>
      apiData(postApiV1AdminOrdersByIdPaymentLink({
        path: { id: orderId }, body, ...(body.via === "copy" ? {} : { headers: { "idempotency-key": requestKey } }),
      })),
    onSuccess: (_result, { via }) => {
      if (via !== "copy") toast.success(msg("toast.paymentLinkSent"));
    },
  });
  return { ...command, copied: () => toast.success(msg("toast.paymentLinkCopied")) };
}

export const useTurnOffOrderPaymentLinks = () => useOrderCommand({
  done: "toast.paymentLinksOff", failure: "banner",
  mutationFn: ({ orderId }: OrderRef) => apiData(deleteApiV1AdminOrdersByIdPaymentLink({ path: { id: orderId } })),
});

export const useReconcileRefundAttempt = () => useOrderCommand({
  failure: "banner", stock: (_input, result) => result?.status === "finalized",
  mutationFn: ({ orderId, attemptId }: OrderRef & { attemptId: string }) =>
    apiData(postApiV1AdminOrdersByIdRefundAttemptsByAttemptIdReconcile({ path: { id: orderId, attemptId } })),
  onSuccess: (result) => {
    if (result.status === "finalized") toast.success(msg("toast.refundCheckDone"));
    else if (result.status === "failed") toast.warning(msg("toast.refundCheckFailed"));
    else toast.info(msg("toast.refundCheckPending"));
    warnOfRefundFollowUp(result);
  },
});

export const useReconcileShipment = () => useOrderCommand({
  done: "toast.shipmentRepaired", failure: "banner", stock: true,
  // `courierReport`: staff's decision on a courier's report the shipment is held for.
  // `report`: the courier's report staff saw (its state and words); a different one is refused as changed.
  mutationFn: ({ orderId, shipmentId, courierReport, report }: OrderShipmentRef & { courierReport?: "apply" | "keep" | "back"; report?: { status: string; rawStatus: string } }) =>
    apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdReconcile({
      path: { id: orderId, shipmentId },
      body: courierReport && report ? { courierReport, report } : {},
    })),
});

/** Takes a parcel back into the shop, whole and good unless `lines` say otherwise, or to send it to the same customer again. */
export const useParcelBack = () => useOrderCommand({
  subject: ({ shipmentId }) => shipmentId, failure: "banner", explainConflict: true, stock: true,
  mutationFn: ({ orderId, shipmentId, lines, sendAgain }: OrderShipmentRef & Pick<ApiBody<typeof postApiV1AdminOrdersByIdShipmentsByShipmentIdBack>, "lines" | "sendAgain">) =>
    apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdBack({ path: { id: orderId, shipmentId }, body: { ...(lines ? { lines } : {}), ...(sendAgain ? { sendAgain } : {}) } })),
  onSuccess: ({ outcome, ended, restockedQuantity }, { sendAgain, lines }) => {
    if (outcome === "taken" && sendAgain) toast.success(msg("toast.parcelAgain"));
    else if (outcome === "taken" && lines?.every((line) => line.quantity === 0)) toast.success(msg("toast.parcelNothingBack"));
    else if (outcome === "taken") toast.success(msg("toast.parcelBack", { count: restockedQuantity }));
    // Two people at once: both read the end that won.
    else if (ended) toast.info(msg(ended.by ? `toast.parcelEnded.${ended.as}` : `toast.parcelEnded.${ended.as}.nobody`, { name: ended.by ?? "", time: formatDateTime(new Date(ended.at), { dateStyle: "medium", timeStyle: "short" }) }));
    else toast.info(msg("toast.parcelBackAlready"));
  },
});

/** Asks the courier to cancel a booked parcel; the card says every answer but its yes. */
export const useCancelBooking = () => useOrderCommand({
  subject: ({ shipmentId }) => shipmentId, failure: "banner", explainConflict: true, stock: (_input, result) => result?.outcome === "cancelled",
  mutationFn: ({ orderId, shipmentId }: OrderShipmentRef) =>
    apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdCancel({ path: { id: orderId, shipmentId } })),
  onSuccess: ({ outcome, courierName }, { orderId }) => {
    if (outcome === "cancelled") toast.success(msg("toast.bookingCancelled"));
    else if (outcome === "moved") showOrderNotice(orderId, msg("toast.bookingMoved", { courier: courierName }));
  },
});

export const useLookupUnknownShipment = () => useOrderCommand({
  subject: ({ shipmentId }) => shipmentId,
  // The courier's answer is the point of the check: "no parcel for this order" is read as it said it.
  done: "toast.courierChecked", failure: "banner", explainConflict: true, stock: onceLanded,
  mutationFn: ({ orderId, shipmentId, expectedOrderVersion }: OrderShipmentRef &
    Omit<ApiBody<typeof postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknownLookup>, "operationKey">, operationKey: string) =>
    apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknownLookup({
      path: { id: orderId, shipmentId }, body: { expectedOrderVersion, operationKey },
    })),
});

export const useResolveUnknownShipment = () => useOrderCommand({
  subject: ({ shipmentId }) => shipmentId,
  done: "toast.courierRecorded", failure: "dialog", stock: (_input, result) => result?.status === "repaired",
  mutationFn: ({ orderId, shipmentId, ...body }: ResolveUnknownShipmentInput, operationKey: string) =>
    apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdResolveUnknown({
      path: { id: orderId, shipmentId }, body: { ...body, operationKey } as ResolveUnknownShipmentBody,
    })),
});

const COD_TOASTS: Record<ApiBody<typeof postApiV1AdminOrdersByIdCod>["action"], OrderToastMessageKey> = { start: "toast.codStarted", collected: "toast.codCollected", failed: "toast.codFailed" };

/**
 * Cash collected or a failed delivery; dialogs show failures inline.
 * Already recorded in another tab: the dialog closes and the banner says by whom (R3-ORD-10).
 */
export const useUpdateOrderCod = () => useOrderCommand({
  done: (_result, { action }) => COD_TOASTS[action],
  failure: "dialog", explainConflict: true, stock: ({ action }) => action === "collected",
  mutationFn: ({ orderId, ...body }: OrderRef & ApiBody<typeof postApiV1AdminOrdersByIdCod>) =>
    apiData(postApiV1AdminOrdersByIdCod({ path: { id: orderId }, body })),
});

/**
 * Money received against an invoice (net terms): a retry after a lost
 * answer records nothing twice.
 */
export const useRecordOrderPayment = () => useOrderCommand({
  done: "toast.paymentRecorded", failure: "dialog", explainConflict: true,
  mutationFn: ({ orderId, ...body }: OrderRef & ApiBody<typeof postApiV1AdminResourcesOrdersByIdPayments>, requestKey: string) =>
    apiData(postApiV1AdminResourcesOrdersByIdPayments({ path: { id: orderId }, headers: { "idempotency-key": requestKey }, body })),
});

function useReloadHomeDisputes() {
  const queryClient = useQueryClient();
  return () => void queryClient.invalidateQueries({ queryKey: [...queryKeys.dashboard.all, "home", "orders"] });
}

/**
 * A chargeback recorded by hand on a payment whose gateway reports none: a
 * retry records nothing twice.
 */
export const useRecordOrderDispute = () => useOrderCommand({
  subject: ({ paymentId }) => paymentId,
  done: "toast.disputeRecorded", failure: "dialog", explainConflict: true, onSuccess: useReloadHomeDisputes(),
  mutationFn: ({ orderId, paymentId, ...body }: OrderRef & { paymentId: string } &
    ApiBody<typeof postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes>, requestKey: string) =>
    apiData(postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes({ path: { id: orderId, paymentId }, headers: { "idempotency-key": requestKey }, body })),
});

/** The outcome of a chargeback recorded by hand: won gives the money back to the order, lost keeps it taken. */
export const useResolveOrderDispute = () => useOrderCommand({
  done: (_result, { outcome }) => (outcome === "won" ? "toast.disputeWon" : "toast.disputeLost"),
  failure: "banner", onSuccess: useReloadHomeDisputes(),
  mutationFn: ({ orderId, disputeId, outcome }: OrderRef & { disputeId: string; outcome: "won" | "lost" }) =>
    apiData(postApiV1AdminOrdersByIdDisputesByDisputeIdOutcome({ path: { id: orderId, disputeId }, body: { outcome } })),
});

/** Staff checked a payment update the store could not apply with its provider: it stops asking for them. */
export const useSettlePaymentIssue = () => useOrderCommand({
  subject: ({ issueId }) => issueId, done: "toast.paymentIssueSettled", failure: "dialog",
  mutationFn: ({ orderId, issueId, reason }: OrderRef & { issueId: string; reason: string }) =>
    apiData(postApiV1AdminOrdersByIdPaymentIssuesByIssueIdSettle({ path: { id: orderId, issueId }, body: { reason } })),
});

type OrderMessageRef = OrderRef & { outboxId: string };
const messageToast = ({ enqueued }: { enqueued: boolean }) => (enqueued ? "toast.messageQueued" : "toast.messageLater");

export const useRetryOrderNotification = () => useOrderCommand({
  subject: ({ outboxId }) => outboxId, done: messageToast, failure: "banner",
  mutationFn: ({ orderId, outboxId }: OrderMessageRef) =>
    apiData(postApiV1AdminOrdersByIdNotificationsByOutboxIdRetry({ path: { id: orderId, outboxId } })),
});

export const useResendOrderNotification = () => useOrderCommand({
  subject: ({ outboxId }) => outboxId, done: messageToast, failure: "banner",
  mutationFn: ({ orderId, outboxId }: OrderMessageRef, resendRequestId: string) =>
    apiData(postApiV1AdminOrdersByIdNotificationsByOutboxIdResend({ path: { id: orderId, outboxId }, body: { resendRequestId } })),
});

type SupportRequestBody = ApiBody<typeof putApiV1AdminOrdersByIdSupportRequestsByRequestIdStatus>;

/** Customer request review; accepting a cancellation cancels the order on the server. */
export const useResolveOrderSupportRequest = () => useOrderCommand({
  subject: ({ requestId }) => requestId,
  createKey: () => returnCommandKey("support-request"),
  done: "toast.requestUpdated", failure: "dialog", reloadOnFailure: true, stock: onceLanded,
  mutationFn: ({ orderId, requestId, status, note, returnRequest }: OrderRef & Omit<SupportRequestBody, "returnRequest"> & {
    requestId: string;
    returnRequest?: Omit<NonNullable<SupportRequestBody["returnRequest"]>, "commandKey">;
  }, commandKey: string) =>
    apiData(putApiV1AdminOrdersByIdSupportRequestsByRequestIdStatus({
      path: { id: orderId, requestId },
      body: { status, note: note ?? null, returnRequest: returnRequest && { ...returnRequest, commandKey } },
    })),
});

function returnCommandKey(action: string): string {
  return `return:${action}:${crypto.randomUUID()}`;
}

/** A command on one return; it may have changed elsewhere, so a failure always reloads it. */
const returnCommand = (action: string) => ({
  // A new return belongs to its order; a command on one acts on that return.
  subject: (input: OrderRef & { returnId?: string }) => input.returnId ?? input.orderId,
  createKey: () => returnCommandKey(action),
  failure: "dialog",
  reloadOnFailure: true,
}) as const;

export const useCreateOrderReturn = () => useOrderCommand({
  ...returnCommand("create"), done: "toast.returnRequested",
  mutationFn: ({ orderId, ...body }: CreateOrderReturnInput, commandKey: string) =>
    apiData(postApiV1AdminOrdersByIdReturns({ path: { id: orderId }, body: { ...body, commandKey } })),
});

export const useApproveOrderReturn = () => useOrderCommand({
  ...returnCommand("approve"), done: ({ status }) => (status === "rejected" ? "toast.returnRejected" : "toast.returnApproved"),
  mutationFn: ({ orderId, returnId, ...body }: ApproveOrderReturnInput, commandKey: string) =>
    apiData(postApiV1AdminOrdersByIdReturnsByReturnIdApprove({ path: { id: orderId, returnId }, body: { ...body, commandKey } })),
});

export const useReceiveOrderReturn = () => useOrderCommand({
  ...returnCommand("receive"), done: ({ status }) => (status === "completed" ? "toast.returnReceived" : "toast.receiptRecorded"),
  stock: ({ lines }, result) => result !== undefined && lines.some((line) => line.restockQuantity > 0),
  mutationFn: ({ orderId, returnId, ...body }: ReceiveOrderReturnInput, commandKey: string) =>
    apiData(postApiV1AdminOrdersByIdReturnsByReturnIdReceive({ path: { id: orderId, returnId }, body: { ...body, commandKey } })),
});

export const useCancelOrderReturn = () => useOrderCommand({
  ...returnCommand("cancel"), done: "toast.returnCancelled",
  mutationFn: ({ orderId, returnId, ...body }: CancelOrderReturnInput, commandKey: string) =>
    apiData(postApiV1AdminOrdersByIdReturnsByReturnIdCancel({ path: { id: orderId, returnId }, body: { ...body, commandKey } })),
});

export const useReconcileOrderReturn = () => useOrderCommand({
  done: "toast.receiptRecorded", failure: "banner", stock: true,
  mutationFn: ({ orderId, returnId }: ReconcileOrderReturnInput) =>
    apiData(postApiV1AdminOrdersByIdReturnsByReturnIdReconcile({ path: { id: orderId, returnId } })),
});

export const useRestoreOrder = () => useOrderCommand({
  done: "toast.orderRestored", failure: "banner",
  mutationFn: ({ id, expectedVersion }: { id: string; expectedVersion: number }) =>
    apiData(postApiV1AdminOrdersByIdRestore({ path: { id }, body: { expectedVersion } })),
});
