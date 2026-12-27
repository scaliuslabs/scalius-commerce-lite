import { normalizeDiscountCode } from "@scalius/shared/discount-code";
import { FULFILLMENT_STATUSES, PAYMENT_STATUSES as ORDER_PAYMENT_STATUSES } from "@scalius/shared/order-state";
import { ORDER_CHANNELS, type OrderChannel } from "@scalius/shared/order-channel";
import { KNOWN_ORDER_SOURCES } from "@scalius/shared/order-source";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/ids";
import {
  createListSearchValidator,
  normalizeAppFilterSearchParam,
  normalizeBooleanSearchParam,
  normalizeDateSearchParam,
  normalizeOptionalEnumSearchParam,
  normalizeOptionalSearchString,
  type ListSearchParams,
  type SearchValidatorInput,
} from "~/lib/list-helpers";
import type { OrdersQuery } from "~/lib/api-query-options/orders";

/** The orders list's search term lives in session storage (`useListSearch`), never in the URL. */
export const ORDER_SEARCH_LIST = "orders";

const ORDER_SORTS = ["createdAt", "relevance", "updatedAt", "totalAmount", "customerName"] as const;
/** Server-side tabs, in tab order after "All". */
export const ORDER_VIEWS = ["unfulfilled", "ready_for_pickup", "unpaid", "overdue", "cod_to_collect", "delivery_failed", "returned", "money_to_return", "disputes", "refunds_to_resolve"] as const;
export const PAYMENT_STATUSES = ORDER_PAYMENT_STATUSES;
/**
 * The built-in methods, an order its gift cards paid, one that cost nothing and one paid as it was
 * placed (`manual`); an app's method filters by its `<plugin id>:<provider id>`.
 */
export const PAYMENT_METHODS = ["cod", "net_terms", "manual", "gift_card", "none", "stripe"] as const;
/** How the order reaches the buyer: shipped to an address, picked up, or nothing physical (a service). */
export const DELIVERY_METHODS = ["delivery", "pickup", "none"] as const;
/** Where the order came from: online store, dashboard, POS, AI agent or app. */
export const SALES_CHANNELS = ORDER_CHANNELS;
export const PAYMENT_RECOVERY_STATES = [
  "recoverable",
  "awaiting_payment",
  "processing",
  "needs_attention",
] as const;

export type OrderSort = (typeof ORDER_SORTS)[number];
export type OrderView = (typeof ORDER_VIEWS)[number];

export type OrderListSearch = Omit<ListSearchParams<OrderSort>, "trashed"> & {
  view?: OrderView;
  archived: boolean;
  openRequest: boolean;
  status?: string;
  paymentStatus?: (typeof PAYMENT_STATUSES)[number];
  /** Cash, a built-in gateway, or an app's `<plugin id>:<provider id>`. */
  paymentMethod?: string;
  fulfillmentStatus?: (typeof FULFILLMENT_STATUSES)[number];
  deliveryMethod?: (typeof DELIVERY_METHODS)[number];
  channel?: OrderChannel;
  /** A named source (facebook, google, walk_in): where the order came in. */
  channelSource?: string;
  /** Orders that redeemed this discount code (the discount page's "Used N times" links here). */
  discountCode?: string;
  paymentRecovery?: (typeof PAYMENT_RECOVERY_STATES)[number];
  startDate?: string;
  endDate?: string;
  /** An app column and its exact value: `<app id>/<column id>:<value>`. */
  appFilter?: string;
};

/** The longest discount code the list filters by (the API's limit). */
export const DISCOUNT_CODE_FILTER_MAX = 64;

/** A discount code as the list filters by it: trimmed and upper-cased (codes match case-insensitively). */
export function normalizeDiscountCodeFilter(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = normalizeDiscountCode(value);
  return code && code.length <= DISCOUNT_CODE_FILTER_MAX ? code : undefined;
}

const baseSearchValidator = createListSearchValidator(ORDER_SORTS, { sort: "createdAt", list: "orders" });

/** Default values, kept out of the URL so tab links stay short. */
export const ORDER_SEARCH_DEFAULTS = {
  page: 1,
  limit: 50,
  sort: "createdAt",
  order: "desc",
  archived: false,
  openRequest: false,
} as const;

export function validateOrderSearch(search: SearchValidatorInput<OrderListSearch>): OrderListSearch {
  const { trashed: _trashed, ...base } = baseSearchValidator(search);
  return {
    ...base,
    view: normalizeOptionalEnumSearchParam(search.view, ORDER_VIEWS),
    archived: normalizeBooleanSearchParam(search.archived),
    openRequest: normalizeBooleanSearchParam(search.openRequest),
    status: normalizeOptionalSearchString(search.status),
    paymentStatus: normalizeOptionalEnumSearchParam(search.paymentStatus, PAYMENT_STATUSES),
    paymentMethod: normalizeOptionalEnumSearchParam(search.paymentMethod, PAYMENT_METHODS)
      ?? (isQualifiedProviderId(search.paymentMethod) ? search.paymentMethod : undefined),
    fulfillmentStatus: normalizeOptionalEnumSearchParam(search.fulfillmentStatus, FULFILLMENT_STATUSES),
    deliveryMethod: normalizeOptionalEnumSearchParam(search.deliveryMethod, DELIVERY_METHODS),
    channel: normalizeOptionalEnumSearchParam(search.channel, SALES_CHANNELS),
    channelSource: normalizeOptionalEnumSearchParam(search.channelSource, KNOWN_ORDER_SOURCES),
    discountCode: normalizeDiscountCodeFilter(search.discountCode),
    paymentRecovery: normalizeOptionalEnumSearchParam(search.paymentRecovery, PAYMENT_RECOVERY_STATES),
    startDate: normalizeDateSearchParam(search.startDate),
    endDate: normalizeDateSearchParam(search.endDate),
    appFilter: normalizeAppFilterSearchParam(search.appFilter),
  };
}

/** The list API filters: the tab and filters from the URL plus the session search term. */
export function orderFilterQuery(search: OrderListSearch, term: string): Omit<OrdersQuery, "page" | "limit"> {
  return {
    search: term.trim() || undefined,
    view: search.view,
    openRequest: search.openRequest ? "true" : undefined,
    status: search.status || undefined,
    paymentStatus: search.paymentStatus,
    paymentMethod: search.paymentMethod,
    fulfillmentStatus: search.fulfillmentStatus,
    deliveryMethod: search.deliveryMethod,
    channel: search.channel,
    channelSource: search.channelSource,
    discountCode: search.discountCode,
    paymentRecovery: search.paymentRecovery,
    sort: search.sort,
    order: search.order,
    archived: search.archived ? "true" : undefined,
    startDate: search.startDate || undefined,
    endDate: search.endDate || undefined,
    appFilter: search.appFilter,
  };
}

/**
 * The list request: a numbered page (links from before cursors, within the
 * API's first rows) or `after`/`before` a cursor, never both. Filters and sort
 * come from the URL, so a changed filter drops the cursor (OrdersIndexPage).
 */
export function orderListQuery(search: OrderListSearch, term: string): OrdersQuery {
  const cursor = search.after ? { after: search.after } : search.before ? { before: search.before } : null;
  return { ...(cursor ?? { page: search.page }), limit: search.limit, ...orderFilterQuery(search, term) };
}

export const CLEARED_ORDER_FILTERS: Partial<OrderListSearch> = {
  status: undefined,
  paymentStatus: undefined,
  paymentMethod: undefined,
  fulfillmentStatus: undefined,
  deliveryMethod: undefined,
  channel: undefined,
  channelSource: undefined,
  discountCode: undefined,
  paymentRecovery: undefined,
  startDate: undefined,
  endDate: undefined,
  appFilter: undefined,
  openRequest: false,
  archived: false,
  page: 1,
};

/** Each tab is a saved view: choosing one starts at page 1 without the previous tab's filters. */
export function orderViewUpdates(view: OrderView | undefined): Partial<OrderListSearch> {
  return { ...CLEARED_ORDER_FILTERS, view };
}

/**
 * Sort that follows a search change: typing a first term sorts by best match,
 * clearing it goes back to newest first; other sorts stay as chosen.
 */
export function orderSearchSortUpdates(
  next: string,
  previous: string,
  sort: OrderSort,
): Partial<OrderListSearch> {
  const searching = next.trim().length > 0;
  if (searching && previous.trim().length === 0) return { page: 1, sort: "relevance", order: "desc" };
  if (!searching && sort === "relevance") return { page: 1, sort: "createdAt", order: "desc" };
  return { page: 1 };
}

/**
 * The view shown on its own (Money to return, Disputes…): no search words and
 * no filter beside it. Empty, it has nothing to do, never "change the filters".
 */
export function soleOrderView(search: OrderListSearch, term: string): OrderView | null {
  return search.view && !term.trim() && countOrderFilters(search) === 0 ? search.view : null;
}

export function countOrderFilters(search: OrderListSearch): number {
  return [
    search.status,
    search.paymentStatus,
    search.paymentMethod,
    search.fulfillmentStatus,
    search.deliveryMethod,
    search.channel,
    search.channelSource,
    search.discountCode,
    search.paymentRecovery,
    search.startDate || search.endDate,
    search.appFilter,
    search.openRequest,
    search.archived,
  ].filter(Boolean).length;
}
