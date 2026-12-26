import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import {
  getApiV1AdminOrders,
  getApiV1AdminOrdersById,
  getApiV1AdminOrdersByIdCod,
  getApiV1AdminOrdersByIdFormData,
  getApiV1AdminOrdersByIdFulfillmentLocation,
  getApiV1AdminOrdersByIdItems,
  getApiV1AdminOrdersByIdNotifications,
  getApiV1AdminOrdersByIdPaymentLink,
  getApiV1AdminOrdersByIdPayments,
  getApiV1AdminOrdersByIdDisputes,
  getApiV1AdminOrdersByIdReturns,
  getApiV1AdminOrdersByIdShipments,
  getApiV1AdminOrdersByIdUploads,
  getApiV1AdminOrdersByIdTimeline,
  getApiV1AdminOrdersCatalogProducts,
  type postApiV1AdminOrdersQuote,
} from "@scalius/api-client/sdk";
import { apiData, type ApiQuery, type ApiResult, type WithTimestamps } from "../api";
import { translate } from "~/i18n";
import { shipmentPaperMessages } from "~/i18n/shipment-papers";
import { withDashboardBasePath } from "../dashboard-base-path";
import { queryKeys } from "../query-keys";

const FAST_STALE_TIME_MS = 1000 * 30;
const ORDER_CATALOG_STALE_TIME_MS = 1000 * 60 * 2;

export type OrdersQuery = ApiQuery<typeof getApiV1AdminOrders>;
export type OrdersListPayload = ApiResult<typeof getApiV1AdminOrders>;
export type OrderDetailDto = ApiResult<typeof getApiV1AdminOrdersById>;
export type OrderShipmentDto = ApiResult<typeof getApiV1AdminOrdersByIdShipments>[number];
export type OrderPaymentsPayload = ApiResult<typeof getApiV1AdminOrdersByIdPayments>;
export type OrderDisputesPayload = ApiResult<typeof getApiV1AdminOrdersByIdDisputes>;
export type OrderTimelineEvent = ApiResult<typeof getApiV1AdminOrdersByIdTimeline>["events"][number];
export type ManualOrderQuotePayload = ApiResult<typeof postApiV1AdminOrdersQuote>;

type ApiNotification =
  ApiResult<typeof getApiV1AdminOrdersByIdNotifications>["notifications"][number];
export type OrderNotificationReceiptDto = WithTimestamps<
  ApiNotification["receipts"][number],
  "nextAttemptAt" | "lastAttemptAt" | "acceptedAt" | "deliveredAt" | "failedAt" | "skippedAt"
>;
export type OrderNotificationOutboxDto = WithTimestamps<
  Omit<ApiNotification, "receipts">,
  "sentAt"
> & { receipts: OrderNotificationReceiptDto[] };

export const getOrderItems = (orderId: string) =>
  apiData(getApiV1AdminOrdersByIdItems({ path: { id: orderId } }));

export const ordersQueryOptions = (query: OrdersQuery) =>
  queryOptions({
    queryKey: queryKeys.orders.list(query),
    queryFn: () => apiData(getApiV1AdminOrders({ query })),
    staleTime: FAST_STALE_TIME_MS,
  });

export const orderQueryOptions = (id: string) =>
  queryOptions({
    queryKey: queryKeys.orders.detail(id),
    queryFn: () => apiData(getApiV1AdminOrdersById({ path: { id } })),
    staleTime: 0,
  });

export const orderCatalogProductsQueryOptions = (input: {
  search?: string;
  limit?: number;
  /** The staff member's language: the apps' input labels speak it. */
  language?: "en" | "bn";
}) => {
  const search = input.search?.trim() ?? "";
  const limit = input.limit ?? 10;
  const language = input.language;
  return infiniteQueryOptions({
    queryKey: queryKeys.orders.catalogProducts({ search, limit, language }),
    queryFn: ({ pageParam }) =>
      apiData(getApiV1AdminOrdersCatalogProducts({
        query: { page: pageParam, limit, search: search || undefined, ...(language ? { language } : {}) },
      })),
    initialPageParam: 1,
    getNextPageParam: (lastPage) =>
      lastPage.pagination.page < lastPage.pagination.totalPages
        ? lastPage.pagination.page + 1
        : undefined,
    staleTime: ORDER_CATALOG_STALE_TIME_MS,
  });
};

export const orderFormDataQueryOptions = (id: string) =>
  queryOptions({
    queryKey: queryKeys.orders.formData(id),
    queryFn: () => apiData(getApiV1AdminOrdersByIdFormData({ path: { id } })),
    staleTime: 0,
  });

export const orderPaymentsQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.payments(orderId),
    queryFn: () => apiData(getApiV1AdminOrdersByIdPayments({ path: { id: orderId } })),
    staleTime: 0,
  });

/** Whether the order can be paid online now, and where a payment link can be sent. */
export const orderPaymentLinkQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.paymentLink(orderId),
    queryFn: () => apiData(getApiV1AdminOrdersByIdPaymentLink({ path: { id: orderId } })),
    staleTime: 0,
  });

/** The order's disputes (chargebacks), what the store lost to them, and the payments a chargeback may be recorded on by hand. */
export const orderDisputesQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.disputes(orderId),
    queryFn: () => apiData(getApiV1AdminOrdersByIdDisputes({ path: { id: orderId } })),
    staleTime: 0,
  });

export const orderNotificationsQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.notifications(orderId),
    queryFn: async () =>
      (await apiData(getApiV1AdminOrdersByIdNotifications({ path: { id: orderId } }))) as {
        notifications: OrderNotificationOutboxDto[];
      },
    staleTime: 0,
  });

/** Which locations hold what the order still has to send, the one with most first. */
export const orderLocationCoverQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.locationCover(orderId),
    queryFn: () => apiData(getApiV1AdminOrdersByIdFulfillmentLocation({ path: { id: orderId } })),
    staleTime: 0,
  });

export const orderUploadsQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.uploads(orderId),
    queryFn: async () => (await apiData(getApiV1AdminOrdersByIdUploads({ path: { id: orderId } }))).uploads,
    // The signed links expire: never serve a cached list as fresh.
    staleTime: 0,
  });

export const orderReturnsQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.returns(orderId),
    queryFn: () => apiData(getApiV1AdminOrdersByIdReturns({ path: { id: orderId } })),
    staleTime: 0,
  });

export const orderCodQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.cod(orderId),
    queryFn: () => apiData(getApiV1AdminOrdersByIdCod({ path: { id: orderId } })),
    staleTime: 0,
  });

/** A label the store keeps is a path of this dashboard's API; one it could not keep is said beside the parcel's note. */
function withPapers(shipment: OrderShipmentDto): OrderShipmentDto {
  const missing = shipment.documents.some((paper) => paper.missing)
    ? translate(shipmentPaperMessages, "labelMissing", { courier: shipment.courierName ?? shipment.providerName ?? translate(shipmentPaperMessages, "courier") })
    : null;
  return {
    ...shipment,
    labelUrl: shipment.labelUrl?.startsWith("/") ? withDashboardBasePath(shipment.labelUrl) : shipment.labelUrl,
    note: [missing, shipment.note].filter(Boolean).join("\n") || null,
  };
}

export const orderShipmentsQueryOptions = (orderId: string) =>
  queryOptions({
    queryKey: queryKeys.orders.shipments(orderId),
    queryFn: async () => (await apiData(getApiV1AdminOrdersByIdShipments({ path: { id: orderId } }))).map(withPapers),
    staleTime: 0,
  });

/** Staff comments and what happened to the order, newest first. */
export const orderTimelineWindowOptions = (orderId: string, cursor: string | null = null) =>
  infiniteQueryOptions({
    queryKey: ["orders", "timeline", orderId, "window", cursor] as const,
    initialPageParam: cursor,
    queryFn: ({ pageParam, signal }) => apiData(getApiV1AdminOrdersByIdTimeline({
      path: { id: orderId }, query: { cursor: pageParam ?? undefined }, signal,
    })),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // The UI appends once, then moves to another explicit window. Never evict
    // rows above the reader implicitly when they ask to see older events.
    maxPages: 2,
    staleTime: 0,
  });
