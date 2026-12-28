import { isOrderArchiveStatusEligible } from "@scalius/core/modules/orders/browser";
import type { OrderActionBlock, OrderAdminActions } from "@scalius/shared/order-admin-actions";
import type { MatchingSlice } from "~/lib/bulk-selection";
import { isOrderRunRefusal, type OrderRunRefusal } from "@scalius/shared/bulk-order-refusals";
import { orderRunRefusalText } from "~/i18n/order-run-refusals";
import { listedActions } from "~/components/admin/orderview/order-actions";

/** confirm: bulk Confirm · send: own courier "Mark as sent" · ship: book a courier · archive. */
export type OrderBulkAction = "confirm" | "send" | "ship" | "archive";
type OrderBlockReason = Extract<OrderRunRefusal, OrderActionBlock | "cancel_requested">;

/** A list row or the order page's order: the work-in-progress facts may be missing. */
interface PlannableOrder {
  status: string;
  actions?: OrderAdminActions | null;
  activeRefundOperation?: { active: boolean; locksOrder?: boolean } | null;
  paymentRecovery?: { state: string; activeProcessing?: boolean } | null;
  shipmentRecovery?: { activeLock?: boolean } | null;
  openRequestType?: string | null;
}

/** The buyer waits for a cancellation: only the order's own page confirms or sends it, after a second yes. */
export const cancelRequested = (order: Pick<PlannableOrder, "openRequestType">) => order.openRequestType === "cancel_pre_shipment";

/** The server's block reasons that are work in progress on the order; any other is its status. */
const IN_PROGRESS: ReadonlySet<OrderActionBlock> = new Set(["refund_in_progress", "courier_check", "payment_in_progress", "on_hold"]);

/** Why one order is left out: its status (e.g. "cancelled") or work in progress on it. */
export type OrderSkip = { kind: "status"; status: string } | { kind: "block"; reason: OrderBlockReason };

function skipFor(order: PlannableOrder, reason: OrderActionBlock | null): OrderSkip {
  return reason && IN_PROGRESS.has(reason) && isOrderRunRefusal(reason) ? { kind: "block", reason } : { kind: "status", status: order.status };
}

/** Archiving is not an order action the server lists: finished orders, with nothing running on them. */
const ARCHIVE_BLOCKS: Array<[OrderBlockReason, (order: PlannableOrder) => boolean]> = [
  // Archiving waits for a refund that locks the order, not one its provider is completing.
  ["refund_in_progress", (order) => order.activeRefundOperation?.active === true && order.activeRefundOperation.locksOrder !== false],
  ["courier_check", (order) => order.shipmentRecovery?.activeLock === true],
  ["payment_in_progress", (order) => order.paymentRecovery?.activeProcessing === true],
];

/**
 * Whether the bulk action runs on the order, by the actions the server listed
 * with it: Confirm by its Confirmed move, sending and booking by its Send (for
 * confirmed orders, as the bulk commands take only those).
 */
export function orderSkipReason(order: PlannableOrder, action: OrderBulkAction): OrderSkip | null {
  if (action === "archive") {
    if (!isOrderArchiveStatusEligible(order.status)) return { kind: "status", status: order.status };
    const blocked = ARCHIVE_BLOCKS.find(([, isBlocked]) => isBlocked(order));
    return blocked ? { kind: "block", reason: blocked[0] } : null;
  }
  const actions = listedActions(order);
  if (action === "confirm") {
    const move = actions.moves.find((candidate) => candidate.status === "confirmed");
    if (!move) return { kind: "status", status: order.status };
    if (!move.available) return skipFor(order, move.reason);
  } else {
    if (order.status.toLowerCase() !== "confirmed") return { kind: "status", status: order.status };
    if (!actions.send.available) return skipFor(order, actions.send.reason);
  }
  return cancelRequested(order) ? { kind: "block", reason: "cancel_requested" } : null;
}

export interface OrderBulkPlan<T> {
  eligible: T[];
  /** Skipped orders grouped by reason, largest group first. */
  skipped: Array<OrderSkip & { count: number }>;
}

/** Which selected orders the action will run on, and why the rest are skipped. */
export function planOrderBulkAction<T extends PlannableOrder>(
  orders: readonly T[],
  action: OrderBulkAction,
): OrderBulkPlan<T> {
  const eligible: T[] = [];
  const groups = new Map<string, OrderSkip & { count: number }>();
  for (const order of orders) {
    const skip = orderSkipReason(order, action);
    if (!skip) {
      eligible.push(order);
      continue;
    }
    const key = skip.kind === "status" ? `status:${skip.status}` : `block:${skip.reason}`;
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { ...skip, count: 1 });
  }
  return { eligible, skipped: [...groups.values()].sort((a, b) => b.count - a.count) };
}

/** Bulk endpoints take at most 90 orders per request. */
const BULK_REQUEST_MAX_ORDERS = 90;

/** Bulk endpoints take at most 90 orders per request. */
export function chunk<T>(items: readonly T[], size = BULK_REQUEST_MAX_ORDERS): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

/** One per-row bulk request's answer: the orders it handled, and those it left for the next request. */
export interface BulkRequestResult {
  results: ReadonlyArray<{ orderId: string; orderNumber?: number | null; success: boolean; code?: OrderRunRefusal; error?: string | null }>;
  /** Where an "all matching" request's next slice starts, and what this one did. */
  matching?: MatchingSlice;
  /** Absent from an API older than per-request plan sizes: it handled everything it was sent. */
  remaining?: readonly string[];
}

/** The orders the next request sends (at most 90), and the rest of the queue. */
export function nextBulkRequest(queue: readonly string[]): { sent: string[]; next: string[] } {
  return { sent: queue.slice(0, BULK_REQUEST_MAX_ORDERS), next: queue.slice(BULK_REQUEST_MAX_ORDERS) };
}

/** Which orders a request answered for, and which it left for the next one. */
type AnsweredOrders = { results: ReadonlyArray<{ orderId: string }>; remaining?: readonly string[] };

/**
 * The queue after a request: what the server left (`remaining`, a per-request
 * limit) goes first, then the rest. Null when the request handled none of
 * what it was sent, so the run never asks for the same orders forever.
 */
export function queueAfterBulkResponse(
  sent: readonly string[],
  next: readonly string[],
  response: AnsweredOrders,
): string[] | null {
  const handled = new Set(response.results.map((result) => result.orderId));
  const asked = new Set(sent);
  const left = (response.remaining ?? []).filter((orderId) => asked.has(orderId) && !handled.has(orderId));
  if (handled.size === 0 && left.length > 0) return null;
  return [...left, ...next];
}

/** Orders a request was sent but answered neither in `results` nor in `remaining`: not done. */
export function unansweredBulkOrders(sent: readonly string[], response: AnsweredOrders): string[] {
  const answered = new Set([...response.results.map((result) => result.orderId), ...(response.remaining ?? [])]);
  return sent.filter((orderId) => !answered.has(orderId));
}

/** What a bulk run did: the orders it finished and a short plain reason for each one it couldn't. */
export interface OrderBulkOutcome {
  succeeded: string[];
  /** On an "all matching" run, how many went through: their ids never travel. */
  done?: number;
  /** `orderNumber`: on an "all matching" run, whose orders the page may not have. */
  failures: Array<{ orderId: string; orderNumber?: number | null; error: string }>;
}

export function summarizeBulkResults(
  results: BulkRequestResult["results"],
  fallbackError: string,
): OrderBulkOutcome {
  return {
    succeeded: results.filter((item) => item.success).map((item) => item.orderId),
    failures: results
      .filter((item) => !item.success)
      .map((item) => ({
        orderId: item.orderId,
        ...(item.orderNumber ? { orderNumber: item.orderNumber } : {}),
        error: item.code ? orderRunRefusalText(item.code, item.error) : fallbackError,
      })),
  };
}

export type OrderRefreshPause = "selected" | "dialog" | "saving";

/** Background refresh must not move rows the merchant is selecting or acting on. */
export function getOrderRefreshPause(activity: {
  selectedCount: number;
  actionDialogOpen: boolean;
  mutationInFlight: boolean;
}): OrderRefreshPause | null {
  if (activity.selectedCount > 0) return "selected";
  if (activity.actionDialogOpen) return "dialog";
  if (activity.mutationInFlight) return "saving";
  return null;
}
