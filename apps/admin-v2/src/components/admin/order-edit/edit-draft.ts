// What staff changed on the edit page, beside the order as it is: the rows the
// page draws, and the difference the API takes. The draft holds only what was
// touched, so it survives the order moving under it.
import type { postApiV1AdminResourcesOrdersByIdEditsQuote } from "@scalius/api-client/sdk";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import { fromMinor } from "@scalius/shared/money";
import type { ApiBody, ApiResult } from "~/lib/api";
import { typedMinor } from "~/lib/typed-money";
import type { OrderItem as StagedItem } from "~/components/admin/order-form/types";
import type { OrderItem } from "~/components/admin/orderview/types";

export type EditQuote = ApiResult<typeof postApiV1AdminResourcesOrdersByIdEditsQuote>;
/** An edit as the API takes it, without the revision it is of. */
export type EditBody = Omit<ApiBody<typeof postApiV1AdminResourcesOrdersByIdEditsQuote>, "expectedRevision">;
type QuoteLine = EditQuote["lines"][number];
type FloorReason = NonNullable<QuoteLine["minQuantityReason"]>;

/** One row of the page: a line of the order, or a bundle's lines, which change together in whole bundles. */
export interface EditRow {
  key: string;
  title: string;
  variantLabel: string | null;
  members: Array<{ orderItemId: string; perUnit: number; variantId: string | null; title: string; variantLabel: string | null }>;
  isKit: boolean;
  item: OrderItem | undefined;
  unitPriceMinor: number;
  /** What it has now, in units, or whole bundles. */
  units: number;
  /** The fewest it may keep, and why. */
  least: number;
  reasons: Array<{ reason: FloorReason; count: number }>;
}

export type AddedItem = StagedItem & { key: string; image: string | null };

export interface EditDraft {
  /** New units by row, of the rows that change; 0: taken out. */
  units: Readonly<Record<string, number>>;
  added: readonly AddedItem[];
  /** The store's own discount and the delivery charge as typed (major units; null: emptied, NaN: no number). Absent: untouched. */
  discount?: number | null;
  charge?: number | null;
  /** The delivery method picked with the charge; null: a charge set by hand. */
  methodId?: string | null;
  note?: string;
}

export const EMPTY_DRAFT: EditDraft = { units: {}, added: [] };

/** The order's rows, from the answer to an empty edit, in the order's own order; a bundle stands where its first line is. */
export function editRows(base: EditQuote, items: readonly OrderItem[]): EditRow[] {
  const rows = new Map<string, EditRow>();
  const place = new Map(items.map((item, index) => [item.id, index]));
  const placeOf = (line: QuoteLine) => place.get(line.orderItemId ?? "") ?? items.length;
  for (const line of [...base.lines].sort((left, right) => placeOf(left) - placeOf(right))) {
    if (line.orderItemId === null) continue;
    const perUnit = line.kit?.perUnit ?? 1;
    const key = line.kit ? `kit:${line.kit.id}` : line.orderItemId;
    const member = { orderItemId: line.orderItemId, perUnit, variantId: line.variantId, title: line.title, variantLabel: line.variantLabel };
    const least = Math.ceil(line.minQuantity / perUnit);
    const reasons = floorReasons(line, perUnit);
    const row = rows.get(key);
    if (!row) {
      rows.set(key, {
        key, title: line.kit?.title ?? line.title, variantLabel: line.kit ? null : line.variantLabel, members: [member], isKit: line.kit !== null,
        item: items.find((item) => item.id === line.orderItemId), unitPriceMinor: line.unitPriceMinor * perUnit, units: line.quantity.before / perUnit, least, reasons,
      });
      continue;
    }
    row.members.push(member);
    row.unitPriceMinor += line.unitPriceMinor * perUnit;
    row.least = Math.max(row.least, least);
    for (const reason of reasons) {
      const known = row.reasons.find((entry) => entry.reason === reason.reason);
      if (known) known.count = Math.max(known.count, reason.count);
      else row.reasons.push(reason);
    }
  }
  return [...rows.values()];
}

/** Every fact that keeps units on a line, not only the one that decides: "2 already sent", "1 refunded". */
function floorReasons(line: QuoteLine, perUnit: number): EditRow["reasons"] {
  const reasons: EditRow["reasons"] = [];
  const units = (count: number) => Math.ceil(count / perUnit);
  if (line.unitsHandedOver > 0) reasons.push({ reason: line.minQuantityReason === "issued" ? "issued" : "handed_over", count: units(line.unitsHandedOver) });
  if (line.unitsRefunded > 0) reasons.push({ reason: "refunded", count: units(line.unitsRefunded) });
  if (line.minQuantityReason && !reasons.some((entry) => entry.reason === line.minQuantityReason)) reasons.push({ reason: line.minQuantityReason, count: units(line.minQuantity) });
  return reasons;
}

export const unitsOf = (row: EditRow, draft: EditDraft) => draft.units[row.key] ?? row.units;

/** The draft with a row at `units`; back at what the order has, it is untouched. */
export function withUnits(draft: EditDraft, row: EditRow, units: number): EditDraft {
  const { [row.key]: _gone, ...others } = draft.units;
  return { ...draft, units: units === row.units ? others : { ...others, [row.key]: units } };
}

export interface SavedValues { note: string | null; currencyCode: string }

const amountOf = (typed: number | null, currencyCode: string): number | null => {
  try {
    return typedMinor(typed ?? 0, currencyCode);
  } catch {
    return null;
  }
};

/** The edit as the API takes it: only what differs from the order. Null while something typed is no amount or number an order can hold. */
export function editBody(draft: EditDraft, rows: readonly EditRow[], base: EditQuote, saved: SavedValues): EditBody | null {
  const wrong = rows.some((row) => {
    const units = unitsOf(row, draft);
    return units !== row.units && (units < row.least || units > MAX_LINE_QUANTITY);
  }) || draft.added.some((item) => item.quantity < 1 || item.quantity > MAX_LINE_QUANTITY);
  const discountMinor = draft.discount === undefined ? undefined : amountOf(draft.discount, saved.currencyCode);
  const chargeMinor = draft.charge === undefined ? undefined : amountOf(draft.charge, saved.currencyCode);
  if (wrong || discountMinor === null || chargeMinor === null || (discountMinor ?? 0) < 0 || (chargeMinor ?? 0) < 0 || (draft.note?.length ?? 0) > 500) return null;
  const lines = rows.flatMap((row) => row.key in draft.units && draft.units[row.key] !== row.units
    ? row.members.map((member) => ({ orderItemId: member.orderItemId, quantity: draft.units[row.key]! * member.perUnit })) : []);
  const add = draft.added.flatMap((item) => item.variantId ? [{
    productId: item.productId, variantId: item.variantId, quantity: item.quantity, ...(item.properties?.length ? { properties: item.properties } : {}),
  }] : []);
  const itemsMove = lines.length > 0 || add.length > 0;
  const method = draft.methodId === undefined || draft.methodId === base.delivery.methodId ? undefined : draft.methodId;
  const amountMinor = chargeMinor ?? base.delivery.beforeMinor;
  const note = draft.note === undefined ? undefined : draft.note.trim() || null;
  return {
    ...(lines.length > 0 ? { lines } : {}),
    ...(add.length > 0 ? { add } : {}),
    // The same amount on fewer items is a choice of its own: left out, what goes takes its share with it.
    ...(discountMinor === undefined || (!itemsMove && discountMinor === base.staffDiscount.beforeMinor) ? {} : { staffDiscountMinor: discountMinor }),
    ...(amountMinor === base.delivery.beforeMinor && method === undefined ? {} : { delivery: { amountMinor, ...(method === undefined ? {} : { shippingMethodId: method }) } }),
    ...(note === undefined || note === (saved.note?.trim() || null) ? {} : { note }),
  };
}

/** Whether nothing would be left of the order. */
export const leavesNothing = (draft: EditDraft, rows: readonly EditRow[]) => draft.added.length === 0 && rows.length > 0 && rows.every((row) => unitsOf(row, draft) === 0);

/** The lines the order would have, a bundle as its items. */
export const linesLeft = (draft: EditDraft, rows: readonly EditRow[]) => draft.added.length + rows.reduce((count, row) => unitsOf(row, draft) === 0 ? count : count + row.members.length, 0);

/** What a row's lines come to at their full price, before and after, as the order's own rows show it. */
export function rowTotal(quote: EditQuote, belongs: (line: QuoteLine) => boolean): { beforeMinor: number; afterMinor: number } {
  return quote.lines.filter(belongs).reduce((sum, line) => ({
    beforeMinor: sum.beforeMinor + line.unitPriceMinor * line.quantity.before,
    afterMinor: sum.afterMinor + line.unitPriceMinor * line.quantity.after,
  }), { beforeMinor: 0, afterMinor: 0 });
}
export const ofRow = (row: EditRow) => (line: QuoteLine) => row.members.some(({ orderItemId }) => line.orderItemId === orderItemId || line.moreOfOrderItemId === orderItemId);
/** More units of a row on a line of their own, which no old discount is on. */
export const besideRow = (row: EditRow) => (line: QuoteLine) => row.members.some(({ orderItemId }) => line.moreOfOrderItemId === orderItemId);
export const ofAdded = (index: number) => (line: QuoteLine) => line.addIndex === index;

export const majorOf = (minor: number, currencyCode: string) => fromMinor(minor, getDecimalPlaces(currencyCode));

/** An item's name with its option: "Cotton panjabi (L / Red)". */
export const itemName = (item: { title: string; variantLabel: string | null }) => item.variantLabel ? `${item.title} (${item.variantLabel})` : item.title;
