import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  postApiV1AdminOrdersArchive,
  postApiV1AdminOrdersBulkCodCollect,
  postApiV1AdminOrdersBulkConfirm,
  postApiV1AdminOrdersBulkFulfill,
  postApiV1AdminOrdersBulkShip,
  postApiV1AdminOrdersByIdRestore,
} from "@scalius/api-client/sdk";
import { apiData, type ApiBody } from "~/lib/api";
import { readAdminApiError } from "~/lib/admin-api-error";
import { getServerFnError } from "~/lib/api-helpers";
import { queryKeys } from "~/lib/query-keys";
import { useCommand } from "~/lib/use-command";
import type { BulkRun } from "~/components/admin/data-table/BulkSelection";
import { useMessages } from "~/i18n";
import { orderArchiveMessages } from "~/i18n/order-archive";
import {
  chunk,
  nextBulkRequest,
  queueAfterBulkResponse,
  summarizeBulkResults,
  unansweredBulkOrders,
  type BulkRequestResult,
  type OrderBulkOutcome,
} from "./order-bulk-actions";

/**
 * Orders, their details, the home dashboard and stock all change with these
 * actions. A command returns this, so it settles once the screen shows them.
 */
function invalidateAfterOrderChange(queryClient: QueryClient): Promise<unknown> {
  return Promise.all([queryKeys.orders.all, queryKeys.dashboard.all, queryKeys.inventory.all, queryKeys.products.all]
    .map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

/**
 * `requestKey` is made once per dialog opening, not per intent, and reused
 * when the merchant retries the orders that failed: the server reports an
 * order it already handled for that key as done instead of doing it again.
 */
type BulkCommand =
  | { action: "confirm"; requestKey: string }
  | { action: "send"; requestKey: string; courierName?: string; note?: string }
  | { action: "ship"; providerId: string };
type BulkInput = BulkCommand & { orderIds: string[] };

/** One request of a bulk action: some orders, or one slice of every order the list's filter matches. */
async function bulkRequest(
  command: BulkCommand,
  selection: { orderIds: string[] } | { matching: { filter: never; cursor?: string } },
): Promise<BulkRequestResult> {
  if (command.action === "confirm") {
    return apiData(postApiV1AdminOrdersBulkConfirm({ body: { ...selection, requestKey: command.requestKey } }));
  }
  if (command.action === "send") {
    const body = {
      ...selection,
      requestKey: command.requestKey,
      courierName: command.courierName || undefined,
      note: command.note || undefined,
    };
    return apiData(postApiV1AdminOrdersBulkFulfill({ body }));
  }
  return apiData(postApiV1AdminOrdersBulkShip({ body: { ...selection, providerId: command.providerId, options: {} } }));
}

/**
 * Confirm, "Mark as sent" and courier booking for many orders. Each request
 * sends up to 90; the server handles its share (fewer at small capacity) and
 * returns the rest as `remaining`, which go first in the next request.
 * Resolves with every order's outcome; a request that fails outright reports
 * its orders as not done, and earlier requests keep their results.
 */
export function useOrderBulkRun() {
  const queryClient = useQueryClient();
  const t = useMessages(orderArchiveMessages);
  return useCommand({
    mutationFn: async (input: BulkInput): Promise<OrderBulkOutcome> => {
      const outcome: OrderBulkOutcome = { succeeded: [], failures: [] };
      let queue = [...input.orderIds];
      while (queue.length > 0) {
        const { sent, next } = nextBulkRequest(queue);
        try {
          const response = await bulkRequest(input, { orderIds: sent });
          const part = summarizeBulkResults(response.results, t("bulkFailedGeneric"));
          outcome.succeeded.push(...part.succeeded);
          outcome.failures.push(...part.failures);
          // An order the server neither answered nor left for later is not done: say so.
          const unanswered = unansweredBulkOrders(sent, response);
          outcome.failures.push(...unanswered.map((orderId) => ({ orderId, error: t("bulkFailedGeneric") })));
          const after = queueAfterBulkResponse(sent, next, response);
          if (after) {
            queue = after;
          } else {
            // Nothing handled: report what it left for later instead of asking again (once per order).
            const reported = new Set([...response.results.map((result) => result.orderId), ...unanswered]);
            outcome.failures.push(...sent.filter((orderId) => !reported.has(orderId))
              .map((orderId) => ({ orderId, error: t("bulkRequestFailed") })));
            queue = next;
          }
        } catch (error) {
          const message = getServerFnError(error, t("bulkRequestFailed"));
          outcome.failures.push(...sent.map((orderId) => ({ orderId, error: message })));
          queue = next;
        }
      }
      return outcome;
    },
    onSettled: () => invalidateAfterOrderChange(queryClient),
  });
}

/** What an "all matching" run did. `error`: a request failed and the orders after it were not reached. */
export interface MatchingOrdersOutcome {
  processed: number;
  skipped: number;
  stopped: boolean;
  failures: OrderBulkOutcome["failures"];
  error?: string;
}

/**
 * A bulk action on every order the list's filter matches, a slice a request
 * (`run`, whose progress the bulk bar shows). The server reads the orders at
 * the action's stage itself; those it refuses come back with their reason.
 */
export function useMatchingOrdersRun(run: BulkRun["matching"]) {
  const queryClient = useQueryClient();
  const t = useMessages(orderArchiveMessages);
  return useCommand({
    mutationFn: async ({ label, filter, command }: {
      label: string;
      filter: Record<string, unknown>;
      command: BulkCommand | { action: "archive" };
    }): Promise<MatchingOrdersOutcome> => {
      const outcome: MatchingOrdersOutcome = { processed: 0, skipped: 0, stopped: false, failures: [] };
      try {
        const totals = await run(label, async (cursor) => {
          const matching = { filter: filter as never, ...(cursor ? { cursor } : {}) };
          const answer: Partial<BulkRequestResult> = command.action === "archive"
            ? await apiData(postApiV1AdminOrdersArchive({ body: { matching } }))
            : await bulkRequest(command, { matching });
          const slice = answer.matching ?? { processed: 0, skipped: 0, next: null };
          outcome.processed += slice.processed;
          outcome.skipped += slice.skipped;
          outcome.failures.push(...summarizeBulkResults(answer.results ?? [], t("bulkFailedGeneric")).failures);
          return slice;
        });
        outcome.stopped = totals.stopped;
      } catch (error) {
        outcome.error = getServerFnError(error, t("matchingCutOff"));
      }
      return outcome;
    },
    onSettled: () => invalidateAfterOrderChange(queryClient),
  });
}

export interface ArchivableOrder {
  id: string;
  version: number;
}

/**
 * Archives orders (90 per request) and toasts "Order archived" with Undo for
 * 10 s. Archiving bumps an order's version by exactly one, so Undo restores
 * each with the loaded version + 1.
 */
export function useArchiveOrdersWithUndo({ canUndo }: { canUndo: boolean }) {
  const queryClient = useQueryClient();
  const t = useMessages(orderArchiveMessages);

  const restore = async (orders: readonly ArchivableOrder[]) => {
    let failed = 0;
    for (const order of orders) {
      try {
        await apiData(postApiV1AdminOrdersByIdRestore({
          path: { id: order.id },
          body: { expectedVersion: order.version + 1 },
        }));
      } catch {
        failed += 1;
      }
    }
    void invalidateAfterOrderChange(queryClient);
    if (failed > 0) toast.error(t("undoFailed"));
    else toast.success(orders.length === 1 ? t("restoredOne") : t("restoredOther"));
  };

  return useCommand({
    mutationFn: async ({ orders }: { orders: readonly ArchivableOrder[]; skipped: number }) => {
      const archived: ArchivableOrder[] = [];
      try {
        for (const part of chunk(orders)) {
          await apiData(postApiV1AdminOrdersArchive({
            body: { orders: part.map((order) => ({ id: order.id, expectedVersion: order.version })) },
          }));
          archived.push(...part);
        }
      } catch (error) {
        if (archived.length === 0) throw error;
        toast.error(getServerFnError(error, t("archiveFailed")));
      }
      return archived;
    },
    onSuccess: (archived, { skipped }) => {
      const done = archived.length === 1 ? t("archivedOne") : t("archivedOther", { count: archived.length });
      // "2 orders archived · 1 skipped (still open)"
      toast.success(
        skipped > 0 ? `${done} · ${t("archiveSkipped", { count: skipped })}` : done,
        {
          duration: canUndo ? 10_000 : undefined,
          action: canUndo ? { label: t("undo"), onClick: () => void restore(archived) } : undefined,
        },
      );
    },
    onError: (error) => toast.error(getServerFnError(error, t("archiveFailed"))),
    onSettled: () => invalidateAfterOrderChange(queryClient),
  });
}

/** One order of a courier's cash: what the dialog showed as due, and what was paid for it. */
export type CashEntry = ApiBody<typeof postApiV1AdminOrdersBulkCodCollect>["orders"][number];
type CashAnswer = Awaited<ReturnType<typeof recordCashRequest>>["results"][number];
/**
 * What became of one order. `no_answer`: its request got none, or the server
 * failed on it, and sending it again records nothing twice. `refused`: the
 * server turned the whole request down, in the words of `error`.
 */
export type CashLine = Omit<CashAnswer, "outcome"> & { outcome: CashAnswer["outcome"] | "no_answer" | "refused" };

const recordCashRequest = (body: ApiBody<typeof postApiV1AdminOrdersBulkCodCollect>) => apiData(postApiV1AdminOrdersBulkCodCollect({ body }));

/**
 * The courier's cash for many orders. Each request sends up to 90; the server
 * handles its share and returns the rest as `remaining`, which go first in the
 * next. A request that gets no answer reports its orders as such.
 */
export function useRecordCourierCash() {
  const queryClient = useQueryClient();
  return useCommand({
    mutationFn: async ({ collectedBy, entries }: { collectedBy: string; entries: CashEntry[] }): Promise<CashLine[]> => {
      const lines: CashLine[] = [];
      const byId = new Map(entries.map((entry) => [entry.orderId, entry]));
      const unanswered = (orderId: string): CashLine => ({ orderId, orderNumber: null, outcome: "no_answer" });
      let queue = entries.map((entry) => entry.orderId);
      while (queue.length > 0) {
        const { sent, next } = nextBulkRequest(queue);
        try {
          const response = await recordCashRequest({ collectedBy, orders: sent.map((id) => byId.get(id)!) });
          lines.push(...response.results);
          lines.push(...unansweredBulkOrders(sent, response).map(unanswered));
          const after = queueAfterBulkResponse(sent, next, response);
          if (after) {
            queue = after;
          } else {
            lines.push(...sent.map(unanswered));
            queue = next;
          }
        } catch (error) {
          const status = readAdminApiError(error)?.status ?? null;
          const answered = status !== null && status >= 400 && status < 500;
          lines.push(...sent.map((orderId): CashLine => answered
            ? { orderId, orderNumber: null, outcome: "refused", error: getServerFnError(error) }
            : unanswered(orderId)));
          queue = next;
        }
      }
      return lines;
    },
    onSettled: () => invalidateAfterOrderChange(queryClient),
  });
}

