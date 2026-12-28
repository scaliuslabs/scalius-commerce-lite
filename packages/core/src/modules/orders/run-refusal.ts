// One order's answer in a run over many (bulk confirm, bulk send, courier
// booking): done, or refused with a code the dashboard has words for.
import { AppError, NotFoundError } from "@scalius/core/errors";
import { isOrderRunRefusal, type OrderRunRefusal } from "@scalius/shared/bulk-order-refusals";

export type OrderRunRefused = { orderId: string; success: false; code: OrderRunRefusal; error: string };
export type BulkOrderActionResult =
    | { orderId: string; success: true; code?: undefined; error?: undefined }
    | OrderRunRefused;

export const refusedOrder = (orderId: string, code: OrderRunRefusal, error: string): OrderRunRefused => ({ orderId, success: false, code, error });

/** A run over many orders leaves an order whose buyer asked to cancel it. */
export const refusedCancelRequested = (orderId: string): OrderRunRefused =>
    refusedOrder(orderId, "cancel_requested", "The customer asked to cancel this order. Answer the request, or open the order to go on anyway.");

/** The refusal an error is: by the reason it carries, else by its kind; `failed` says no more than its sentence. */
export function refusalOfError(orderId: string, error: unknown): OrderRunRefused {
    const message = error instanceof Error ? error.message : String(error);
    const reason = error instanceof AppError ? (error.details as { reason?: unknown } | null | undefined)?.reason : undefined;
    const code = isOrderRunRefusal(reason) ? reason
        : error instanceof NotFoundError ? "order_gone"
        : error instanceof AppError && error.code === "inventory_location_shortfall" ? "stock_short"
        : error instanceof AppError && error.code === "order_revision_conflict" ? "order_changed"
        : "failed";
    return refusedOrder(orderId, code, message);
}
