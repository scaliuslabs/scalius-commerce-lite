// Purchasing (migration 0109): suppliers, purchase orders and transfers
// between locations. One key tree (`purchasingKeys`) holds every list and
// document; a write refreshes it, and a write that moves or promises stock
// (ordering, receiving, shipping, cancelling) also refreshes the inventory
// lists and the per-location numbers it changes.
import { queryOptions, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCommand } from "../use-command";
import {
  deleteApiV1AdminInventoryPurchaseOrdersById,
  deleteApiV1AdminInventoryTransfersById,
  getApiV1AdminInventoryPurchaseOrders,
  getApiV1AdminInventorySuppliers,
  getApiV1AdminInventoryTransfers,
  getApiV1AdminResourcesInventoryTransfersById,
  getApiV1AdminResourcesPurchaseOrdersById,
  getApiV1AdminResourcesSuppliersById,
  patchApiV1AdminResourcesInventoryTransfersById,
  patchApiV1AdminResourcesPurchaseOrdersById,
  patchApiV1AdminResourcesSuppliersById,
  postApiV1AdminInventorySuppliersByIdArchive,
  postApiV1AdminInventorySuppliersByIdUnarchive,
  postApiV1AdminResourcesInventoryTransfers,
  postApiV1AdminResourcesInventoryTransfersByIdCancel,
  postApiV1AdminResourcesInventoryTransfersByIdReceive,
  postApiV1AdminResourcesInventoryTransfersByIdShip,
  postApiV1AdminResourcesPurchaseOrders,
  postApiV1AdminResourcesPurchaseOrdersByIdCancel,
  postApiV1AdminResourcesPurchaseOrdersByIdMarkOrdered,
  postApiV1AdminResourcesPurchaseOrdersByIdReceive,
  postApiV1AdminResourcesSuppliers,
} from "@scalius/api-client/sdk";
import { apiData, type ApiBody, type ApiQuery, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";
import { inventoryLocationKeys } from "./inventory-locations";
import { announceSave, presenceKey } from "../realtime/store";

/** A purchase order or transfer holds at most this many SKUs (the API's limit). */
export const PURCHASING_MAX_LINES = 100;
/** The largest quantity one line takes (the API's limit). */
export const PURCHASING_MAX_QUANTITY = 1_000_000;

export type SupplierListQuery = ApiQuery<typeof getApiV1AdminInventorySuppliers>;
export type Supplier = ApiResult<typeof getApiV1AdminInventorySuppliers>["suppliers"][number];
/** A new record whole, or the changed fields of one with the revision they were edited on. */
export type SaveInput<Body> = { id: null; revision?: null; body: Body } | { id: string; revision: number; body: Partial<Body> };
export type SupplierBody = ApiBody<typeof postApiV1AdminResourcesSuppliers>;

export type PurchaseOrderListQuery = ApiQuery<typeof getApiV1AdminInventoryPurchaseOrders>;
export type PurchaseOrderSummary = ApiResult<typeof getApiV1AdminInventoryPurchaseOrders>["purchaseOrders"][number];
export type PurchaseOrder = ApiResult<typeof getApiV1AdminResourcesPurchaseOrdersById>["purchaseOrder"];
export type PurchaseOrderStatus = PurchaseOrder["status"];
export type PurchaseOrderBody = ApiBody<typeof postApiV1AdminResourcesPurchaseOrders>;
export type PurchaseOrderReceiveBody = ApiBody<typeof postApiV1AdminResourcesPurchaseOrdersByIdReceive>;

export type TransferListQuery = ApiQuery<typeof getApiV1AdminInventoryTransfers>;
export type TransferSummary = ApiResult<typeof getApiV1AdminInventoryTransfers>["transfers"][number];
export type Transfer = ApiResult<typeof getApiV1AdminResourcesInventoryTransfersById>["transfer"];
export type TransferStatus = Transfer["status"];
export type TransferBody = ApiBody<typeof postApiV1AdminResourcesInventoryTransfers>;

export const purchasingKeys = {
  all: ["purchasing"] as const,
  suppliers: () => [...purchasingKeys.all, "suppliers"] as const,
  supplierList: (query: SupplierListQuery) => [...purchasingKeys.suppliers(), "list", query] as const,
  supplier: (id: string) => [...purchasingKeys.suppliers(), "detail", id] as const,
  purchaseOrders: () => [...purchasingKeys.all, "purchase-orders"] as const,
  purchaseOrderList: (query: PurchaseOrderListQuery) => [...purchasingKeys.purchaseOrders(), "list", query] as const,
  purchaseOrder: (id: string) => [...purchasingKeys.purchaseOrders(), "detail", id] as const,
  transfers: () => [...purchasingKeys.all, "transfers"] as const,
  transferList: (query: TransferListQuery) => [...purchasingKeys.transfers(), "list", query] as const,
  transfer: (id: string) => [...purchasingKeys.transfers(), "detail", id] as const,
};

const LIST_STALE_MS = 30_000;
/** A write answers its document, so the page it leads to does not ask for it again. */
const JUST_ANSWERED_MS = 5_000;

export const suppliersQueryOptions = (query: SupplierListQuery) =>
  queryOptions({
    queryKey: purchasingKeys.supplierList(query),
    queryFn: () => apiData(getApiV1AdminInventorySuppliers({ query })),
    staleTime: LIST_STALE_MS,
  });

export const supplierQueryOptions = (id: string) =>
  queryOptions({
    queryKey: purchasingKeys.supplier(id),
    queryFn: async () => (await apiData(getApiV1AdminResourcesSuppliersById({ path: { id } }))).supplier,
    staleTime: LIST_STALE_MS,
  });

export const purchaseOrdersQueryOptions = (query: PurchaseOrderListQuery) =>
  queryOptions({
    queryKey: purchasingKeys.purchaseOrderList(query),
    queryFn: () => apiData(getApiV1AdminInventoryPurchaseOrders({ query })),
    staleTime: LIST_STALE_MS,
  });

/** One purchase order: read again whenever its page opens, since receiving changes it from any device. */
export const purchaseOrderQueryOptions = (id: string) =>
  queryOptions({
    queryKey: purchasingKeys.purchaseOrder(id),
    queryFn: async () => (await apiData(getApiV1AdminResourcesPurchaseOrdersById({ path: { id } }))).purchaseOrder,
    staleTime: JUST_ANSWERED_MS,
  });

export const transfersQueryOptions = (query: TransferListQuery) =>
  queryOptions({
    queryKey: purchasingKeys.transferList(query),
    queryFn: () => apiData(getApiV1AdminInventoryTransfers({ query })),
    staleTime: LIST_STALE_MS,
  });

export const transferQueryOptions = (id: string) =>
  queryOptions({
    queryKey: purchasingKeys.transfer(id),
    queryFn: async () => (await apiData(getApiV1AdminResourcesInventoryTransfersById({ path: { id } }))).transfer,
    staleTime: JUST_ANSWERED_MS,
  });

/** Stock moved or was promised: the inventory lists and per-location numbers change too. */
function refreshStock(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.inventory.all }),
    queryClient.invalidateQueries({ queryKey: inventoryLocationKeys.all }),
  ]);
}

/** After a document write: its lists and the suppliers' open counts are read again. The document's page shows the copy the write answered. */
function refreshLists(queryClient: QueryClient, kind: "purchaseOrders" | "transfers", stock: boolean) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: [...purchasingKeys[kind](), "list"] }),
    ...(kind === "purchaseOrders" ? [queryClient.invalidateQueries({ queryKey: purchasingKeys.suppliers() })] : []),
    ...(stock ? [refreshStock(queryClient)] : []),
  ]);
}

/** The write's answer on its page, and told to the others who have it open (none do of a new one). */
function showPurchaseOrder(queryClient: QueryClient, order: PurchaseOrder, created = false) {
  queryClient.setQueryData(purchasingKeys.purchaseOrder(order.id), order);
  if (!created) announceSave(presenceKey("purchase-order", order.id), order.revision);
}

function showTransfer(queryClient: QueryClient, transfer: Transfer, created = false) {
  queryClient.setQueryData(purchasingKeys.transfer(transfer.id), transfer);
  if (!created) announceSave(presenceKey("transfer", transfer.id), transfer.revision);
}

// ─── Suppliers ──────────────────────────────────────────────────────────

export function useSaveSupplier() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async (input: SaveInput<SupplierBody>) => (await (input.id !== null
      ? apiData(patchApiV1AdminResourcesSuppliersById({ path: { id: input.id }, body: { ...input.body, expectedRevision: input.revision } }))
      : apiData(postApiV1AdminResourcesSuppliers({ body: input.body })))).supplier,
    onSuccess: (supplier, input) => {
      if (input.id) announceSave(presenceKey("supplier", input.id), supplier.revision);
    },
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: purchasingKeys.suppliers() }),
      // Purchase orders show their supplier's name.
      queryClient.invalidateQueries({ queryKey: purchasingKeys.purchaseOrders() }),
    ]),
  });
}

export function useSupplierAction() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: (input: { id: string; action: "archive" | "unarchive" }) => {
      const options = { path: { id: input.id } };
      return apiData(input.action === "archive"
        ? postApiV1AdminInventorySuppliersByIdArchive(options)
        : postApiV1AdminInventorySuppliersByIdUnarchive(options));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: purchasingKeys.suppliers() }),
  });
}

// ─── Purchase orders ────────────────────────────────────────────────────

/** Creates a draft (no id) or saves what changed (`lines` only while it is a draft). */
export function useSavePurchaseOrder() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async (input: SaveInput<PurchaseOrderBody>) => (await (input.id !== null
      ? apiData(patchApiV1AdminResourcesPurchaseOrdersById({ path: { id: input.id }, body: { ...input.body, expectedRevision: input.revision } }))
      : apiData(postApiV1AdminResourcesPurchaseOrders({ body: input.body })))).purchaseOrder,
    onSuccess: (order, input) => showPurchaseOrder(queryClient, order, !input.id),
    onSettled: () => refreshLists(queryClient, "purchaseOrders", false),
  });
}

/** Mark as ordered or cancel: a status change at the revision the merchant saw. */
export function usePurchaseOrderStatus() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async (input: { id: string; revision: number; action: "order" | "cancel" }) => {
      const options = { path: { id: input.id }, body: { expectedRevision: input.revision } };
      return (await apiData(input.action === "order"
        ? postApiV1AdminResourcesPurchaseOrdersByIdMarkOrdered(options)
        : postApiV1AdminResourcesPurchaseOrdersByIdCancel(options))).purchaseOrder;
    },
    onSuccess: (order) => showPurchaseOrder(queryClient, order),
    // Ordered lines are incoming stock; cancelling stops them.
    onSettled: () => refreshLists(queryClient, "purchaseOrders", true),
  });
}

export function useDeletePurchaseOrder() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: (input: { id: string; revision: number }) =>
      apiData(deleteApiV1AdminInventoryPurchaseOrdersById({
        path: { id: input.id },
        query: { expectedRevision: input.revision },
      })),
    onSuccess: (_result, input) => queryClient.removeQueries({ queryKey: purchasingKeys.purchaseOrder(input.id), exact: true }),
    onSettled: () => refreshLists(queryClient, "purchaseOrders", false),
  });
}

/** Books received units under the receipt's operation key; the same key replays a retry. */
export function useReceivePurchaseOrder() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async ({ id, ...body }: { id: string; expectedRevision: number } & PurchaseOrderReceiveBody, operationKey: string) =>
      (await apiData(postApiV1AdminResourcesPurchaseOrdersByIdReceive({ path: { id }, headers: { "idempotency-key": operationKey }, body }))).purchaseOrder,
    // After a failure the page keeps what it showed, so a retry sends the same intent (and key);
    // a receipt that did land then replays instead of counting twice.
    onSuccess: (order) => showPurchaseOrder(queryClient, order),
    onSettled: () => refreshLists(queryClient, "purchaseOrders", true),
  });
}

// ─── Transfers ──────────────────────────────────────────────────────────

export function useSaveTransfer() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async (input: SaveInput<TransferBody>) => (await (input.id !== null
      ? apiData(patchApiV1AdminResourcesInventoryTransfersById({ path: { id: input.id }, body: { ...input.body, expectedRevision: input.revision } }))
      : apiData(postApiV1AdminResourcesInventoryTransfers({ body: input.body })))).transfer,
    onSuccess: (transfer, input) => showTransfer(queryClient, transfer, !input.id),
    onSettled: () => refreshLists(queryClient, "transfers", false),
  });
}

export function useDeleteTransfer() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: (input: { id: string; revision: number }) =>
      apiData(deleteApiV1AdminInventoryTransfersById({
        path: { id: input.id },
        query: { expectedRevision: input.revision },
      })),
    onSuccess: (_result, input) => queryClient.removeQueries({ queryKey: purchasingKeys.transfer(input.id), exact: true }),
    onSettled: () => refreshLists(queryClient, "transfers", false),
  });
}

/** Ship, cancel (the rest goes back to the origin) or write off (the rest was lost): a stock command at the revision the merchant saw, under its operation key. */
export function useTransferCommand() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async (input: { id: string; revision: number; action: "ship" | "cancel" | "writeOff" }, operationKey: string) => {
      const options = { path: { id: input.id }, headers: { "idempotency-key": operationKey }, body: { expectedRevision: input.revision } };
      return (await apiData(input.action === "ship"
        ? postApiV1AdminResourcesInventoryTransfersByIdShip(options)
        : postApiV1AdminResourcesInventoryTransfersByIdCancel(input.action === "writeOff" ? { ...options, body: { ...options.body, lost: true } } : options))).transfer;
    },
    onSuccess: (transfer) => showTransfer(queryClient, transfer),
    onSettled: () => refreshLists(queryClient, "transfers", true),
  });
}

export function useReceiveTransfer() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async ({ id, ...body }: { id: string; expectedRevision: number; lines: Array<{ lineId: string; quantity: number }> }, operationKey: string) =>
      (await apiData(postApiV1AdminResourcesInventoryTransfersByIdReceive({ path: { id }, headers: { "idempotency-key": operationKey }, body }))).transfer,
    onSuccess: (transfer) => showTransfer(queryClient, transfer),
    onSettled: () => refreshLists(queryClient, "transfers", true),
  });
}
