// A refused edit, put where it is about: a line, an added item, the discount,
// the delivery charge, or the whole edit. Every reason the server names is the
// dashboard's own sentence.
import { readAdminApiError } from "~/lib/admin-api-error";
import { orderErrorMessage } from "~/lib/api-mutations/orders";
import { editLockMessageKey, orderEditLockMessages } from "~/i18n/order-edit-locks";
import { translate } from "~/i18n";
import type { OrderEditMessageKey } from "~/i18n/order-edit";
import type { AddedItem, EditRow } from "./edit-draft";
import type { OutcomeWords } from "./edit-outcome";

export interface EditRefusal {
  /** Said beside the result. */
  page: string | null;
  /** An app's own words, listed under `page`. */
  list?: string[];
  rows: Record<string, string>;
  added: Record<number, string>;
  discount?: string;
  delivery?: string;
  /** The order or a price moved since it was read: read it again and ask again. */
  moved?: boolean;
  /** No answer came, or a fault on our side: trying again can help. */
  retry?: boolean;
}

const ITEM_WORDS: Record<string, OrderEditMessageKey> = {
  quantity_unavailable: "refused.noStock", product_unavailable: "refused.notSold", variant_unavailable: "refused.notSold", variant_mismatch: "refused.notSold", sku_required: "refused.notSold",
  properties_required: "refused.needsAnswers", properties_invalid: "refused.needsAnswers", confirmation_required: "refused.needsAnswers",
  fulfilment_unavailable: "refused.notHere", purchase_option_unavailable: "refused.noOption",
};
const PAGE_WORDS: Record<string, OrderEditMessageKey> = {
  kit_amended_in_part: "refused.kit", order_would_be_empty: "refused.empty", line_too_large: "refused.tooLarge", tax_changed: "refused.taxChanged",
  cash_on_delivery_amount: "refused.cash", line_not_found: "refused.lineGone",
};

export function readEditRefusal(error: unknown, rows: readonly EditRow[], added: readonly AddedItem[], { t, money }: OutcomeWords): EditRefusal {
  const api = readAdminApiError(error);
  const details = (api?.details && typeof api.details === "object" ? api.details : {}) as {
    reason?: unknown; variantIds?: unknown; orderItemId?: unknown; minQuantity?: unknown; minMinor?: unknown; maxMinor?: unknown;
    itemIssues?: Array<{ index?: unknown; code?: unknown }>; ruleErrors?: Array<{ message?: unknown; index?: unknown; orderItemId?: unknown }>; issues?: Array<{ path?: unknown }>;
  };
  const none: EditRefusal = { page: null, rows: {}, added: {} };
  const marked = { ...none, page: t("fixFirst") };
  const rowOf = (orderItemId: unknown) => rows.find((row) => row.members.some((member) => member.orderItemId === orderItemId));
  if (api?.code === "order_revision_conflict" || api?.code === "order_edit_changed") return { ...none, moved: true };
  if (api?.code === "order_items_locked") return { ...none, page: translate(orderEditLockMessages, editLockMessageKey(typeof details.reason === "string" ? details.reason : null)) };
  if (Array.isArray(details.itemIssues)) {
    const words = Object.fromEntries(details.itemIssues.flatMap((issue) => typeof issue.index === "number"
      ? [[issue.index, t(ITEM_WORDS[String(issue.code)] ?? "refused.notSold")] as const] : []));
    if (Object.keys(words).length > 0) return { ...marked, added: words };
  }
  if (Array.isArray(details.ruleErrors)) {
    return { ...none, page: t("refused.rules"), list: details.ruleErrors.flatMap((rule) => {
      if (typeof rule.message !== "string") return [];
      const name = typeof rule.index === "number" ? added[rule.index]?.name : rowOf(rule.orderItemId)?.title;
      return [name ? `${name}: ${rule.message}` : rule.message];
    }) };
  }
  switch (details.reason) {
    case "quantity_unavailable": {
      const short = new Set(Array.isArray(details.variantIds) ? details.variantIds : []);
      return {
        ...marked,
        rows: Object.fromEntries(rows.filter((row) => row.members.some((member) => short.has(member.variantId))).map((row) => [row.key, t("refused.noStock")])),
        added: Object.fromEntries(added.flatMap((item, index) => short.has(item.variantId) ? [[index, t("refused.noStock")] as const] : [])),
      };
    }
    case "line_units_fixed": {
      const row = rowOf(details.orderItemId);
      return row ? { ...marked, rows: { [row.key]: t("keepsAtLeast", { count: Number(details.minQuantity) || row.least }) } } : { ...none, moved: true };
    }
    case "staff_discount_out_of_range": {
      const least = Number(details.minMinor) || 0, most = Number(details.maxMinor) || 0;
      return { ...marked, discount: least > 0 ? `${t("discountTooLow", { min: money(least) })} ${t("discountTooHigh", { max: money(most) })}` : t("discountTooHigh", { max: money(most) }) };
    }
    case "delivery_method_unavailable": return { ...marked, delivery: t("refused.method") };
    case "price_increment": {
      const about = String((details.issues?.[0]?.path as unknown[] | undefined)?.[0] ?? "");
      return { ...marked, [about === "staffDiscountMinor" ? "discount" : "delivery"]: t("refused.step") };
    }
  }
  const words = PAGE_WORDS[String(details.reason)];
  if (words) return { ...none, page: t(words) };
  return { ...none, page: orderErrorMessage(error), retry: !api?.status || api.status >= 500 };
}
