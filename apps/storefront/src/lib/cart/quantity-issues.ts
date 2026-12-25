import type { CartValidationIssue } from "@/lib/api/orders";

/**
 * A "only N left" answer the cart has already followed: the line now asks for
 * no more than is left for it. The check that said it read an older
 * cart (the add asked for 12, the line was capped to the 3 left), so showing
 * it would contradict the line beside it and hold checkout back (buyer QA m2).
 */
export function isFollowedQuantityIssue(
  issue: Pick<CartValidationIssue, "code" | "action" | "availableQuantity">,
  lineQuantity: number,
): boolean {
  return issue.code === "quantity_unavailable"
    && issue.action === "reduce_quantity"
    && typeof issue.availableQuantity === "number"
    && lineQuantity >= 1
    && lineQuantity <= issue.availableQuantity;
}
