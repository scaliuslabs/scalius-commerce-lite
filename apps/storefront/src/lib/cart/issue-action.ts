import { cartCallAttributes } from "./cart-calls";
import type { CartValidationIssue } from "../api/orders";
import { pagePath } from "@/lib/presence-url";
import { formatCount } from "@/lib/store-time-zone";
import { cartLineCopy } from "@/lib/cart-line-copy";
import { cartCurrencyCode, formatMoney } from "./money";
import { cartLineName } from "./item-options";
import { escapeHtml } from "@scalius/shared/html-escape";

const LINK = "inline-flex min-h-11 items-center text-xs font-semibold text-foreground underline underline-offset-2";

/**
 * A line issue's repair: a short word on the control, and a name that holds
 * that word and names the line, so two sold-out sizes of one product read as
 * two lines. `describedBy` is the line's own description (its buyer inputs and
 * app rules), as an ` aria-describedby="…"` attribute or "".
 */
export function renderCartIssueAction(
  cartKey: string,
  issue: CartValidationIssue,
  line: { name: string; slug?: string; options?: unknown; purchaseOptions?: ReadonlyArray<{ title: string }> | null } | undefined,
  describedBy = "",
): string {
  const copy = cartLineCopy();
  const lineName = cartLineName(line ?? { name: issue.productName ?? "" });
  const label = (name: string) => ` aria-label="${escapeHtml(name)}"${describedBy}`;
  const productSlug = line?.slug;
  if (issue.action === "reduce_quantity" && typeof issue.availableQuantity === "number" && issue.availableQuantity > 0) {
    const count = formatCount(Math.floor(issue.availableQuantity));
    return `<button type="button" class="${LINK} sm:min-h-6"${label(copy.updateQuantityFor(count, lineName))} ${cartCallAttributes("reduceCartIssueItem", cartKey)}>${escapeHtml(copy.updateQuantity(count))}</button>`;
  }
  if (issue.action === "refresh_item" && typeof issue.currentPrice === "number") {
    const price = formatMoney(issue.currentPrice, { code: cartCurrencyCode() });
    return `<button type="button" class="${LINK} sm:min-h-6"${label(copy.refreshPriceFor(price, lineName))} ${cartCallAttributes("refreshCartIssueItem", cartKey)}>${escapeHtml(copy.refreshPrice(price))}</button>`;
  }
  // An app choice to agree to again, or to make: the line's own control answers it (the product
  // page never offers a choice that needs agreement), so no action is drawn beside the message.
  if (issue.code === "confirmation_required" || issue.code === "decision_required") return "";
  // A required or refused buyer input: back to the product page with the
  // line's inputs (handed over in session storage, never the URL).
  if (issue.action === "edit_properties" && productSlug) {
    const query = issue.variantId ? `?${new URLSearchParams({ variant: issue.variantId })}` : "";
    return `<a class="${LINK} sm:min-h-0" href="${escapeHtml(pagePath(`/products/${encodeURIComponent(productSlug)}${query}`))}"${label(copy.editDetailsFor(lineName))} ${cartCallAttributes("editCartLine", cartKey)}>${escapeHtml(copy.editDetails)}</a>`;
  }
  if (issue.action === "select_variant" && productSlug) {
    return `<a class="${LINK} sm:min-h-0" href="${escapeHtml(pagePath(`/products/${encodeURIComponent(productSlug)}`))}"${label(copy.chooseOptionFor(lineName))}>${escapeHtml(copy.chooseOption)}</a>`;
  }
  return `<button type="button" class="inline-flex min-h-11 items-center text-xs font-semibold text-destructive underline underline-offset-2 sm:min-h-6"${label(copy.removeFor(lineName))} ${cartCallAttributes("removeCartIssueItem", cartKey)}>${escapeHtml(copy.remove)}</button>`;
}
