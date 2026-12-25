// Which operations need a person's approval, and why. Import-free on purpose: plain Node
// reads it too (packages/cli/scripts/generate-recipes.mjs marks the skills' steps by it).

/**
 * Why a write needs a person's approval, strictest first. Three classes, so an
 * owner reads one of three reasons, never a taxonomy:
 * - `money_out`: money leaves the store or is forgone, or who is paid or what
 *   is charged changes (refunds, payouts, gift-card value, prices, discounts,
 *   fees, taxes, payment methods);
 * - `destructive`: it deletes, trashes or archives, or ends a document for
 *   good (an ordinary write the registry marks `confirmation: "required"`:
 *   cancelling a purchase order, a transfer or a return);
 * - `security`: it changes access keys, roles, webhooks, platform origins or
 *   what code runs on the storefront.
 */
export type ApprovalClass = "money_out" | "destructive" | "security";
export const APPROVAL_CLASSES: readonly ApprovalClass[] = ["money_out", "destructive", "security"];

export interface ApprovalGatedOperation {
  risk: string;
  method: string;
  confirmation?: string;
  impact?: string;
}

/**
 * The approval class of an operation, or null when it runs without one. A
 * write whose impact is `money_fields` is `money_out` only when this request
 * changes one of them (`changedMoneyFields`). A security read (a GET such as
 * the masked email or SMS setup) keeps its tag but changes nothing, so it
 * needs no approval. A registry entry can add the gate, never remove one.
 * `changedMoneyFields` undefined asks whether the operation can ever need one.
 */
export function approvalClassOf(operation: ApprovalGatedOperation, changedMoneyFields?: readonly string[]): ApprovalClass | null {
  const write = operation.risk !== "read";
  const moneyFieldsChange = changedMoneyFields === undefined || changedMoneyFields.length > 0;
  if (
    operation.risk === "financial" ||
    (write && operation.impact === "money") ||
    (write && operation.impact === "money_fields" && moneyFieldsChange)
  ) return "money_out";
  if (operation.risk === "destructive") return "destructive";
  if ((operation.risk === "security" && operation.method !== "GET") || (write && operation.impact === "security")) return "security";
  return operation.confirmation === "required" ? "destructive" : null;
}
