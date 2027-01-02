// The search params of an order's papers (`/invoice/…`, `/invoices`), apart
// from the page: route search validation runs in the entry chunk, and the
// papers load with their page.
import type { OrderPaperKind } from "@scalius/core/modules/orders/browser";

export type OrderPaperSearch = {
  /** `1`: the packing slip (what is in the parcel, no prices); `label`: the label on it. Absent: the invoice. */
  slip?: "1" | "label";
  /** `staff`: the staff member's copy. Absent: the buyer's, in the order's language. */
  copy?: "staff";
};

export function parseOrderPaperSearch(search: Record<string, unknown>): OrderPaperSearch {
  return {
    ...(search.slip === "1" || search.slip === 1 ? { slip: "1" as const } : search.slip === "label" ? { slip: "label" as const } : {}),
    ...(search.copy === "staff" ? { copy: "staff" as const } : {}),
  };
}

export const paperKindOf = ({ slip }: OrderPaperSearch): OrderPaperKind => (slip === "1" ? "slip" : slip === "label" ? "label" : "invoice");
