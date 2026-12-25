import type { OrderSupportRequest } from "./types";

export type Resolution = "under_review" | "approved" | "rejected" | "completed";

/**
 * Answers a merchant can give. Accepting cancels the order or approves its
 * return, so it needs the right to do that.
 */
export function resolutionsFor(request: Pick<OrderSupportRequest, "status" | "type">, canChangeOrderStatus: boolean): Resolution[] {
  const options: Resolution[] = request.status === "submitted"
    ? ["under_review", "approved", "rejected", "completed"]
    : request.status === "under_review"
      ? ["approved", "rejected", "completed"]
      : request.status === "approved" ? ["completed"] : [];
  return request.type !== "refund" && !canChangeOrderStatus
    ? options.filter((option) => option !== "approved")
    : options;
}
