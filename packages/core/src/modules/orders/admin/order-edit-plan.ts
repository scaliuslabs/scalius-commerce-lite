// An edit of a placed order worked out: from the order as it is
// (`readEditableOrder`) and what is asked to change, every line, discount and
// amount as they will be. Pure: the preview shows it and the confirm writes it.
//
// - A line left out stays. A kept unit keeps its price, answers, share of
//   every discount and tax rates; a unit taken off takes its share with it.
// - More of a kept item costs what the buyer agreed to and carries no old
//   discount. Its line grows when every unit of it is alike; one with a
//   discount, or with units a refund already valued, gets a line beside it,
//   so that no unit's worth is averaged with another's; so does one sold
//   while its SKU was not counted, for the new units come off the shelf.
// - The staff's discount is theirs to raise; a code's and an app's are not
//   judged again.
import { isLineAmountInRange, MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import { allocateCappedMinor } from "@scalius/shared/money-allocation";
import { lineBundleProperty, readOrderLineBundle, readOrderLineProperties, serializeOrderLineProperties, LINE_BUNDLE_PROPERTY_KEY } from "@scalius/shared/line-properties";
import { ValidationError } from "../../../errors";
import type { TaxComponentSnapshot } from "../../tax";
import { MAX_ORDER_LINE_ITEMS } from "../validation";
import { atItsRates, keepUnits, lineGrossMinor, spreadStaffDiscount, unitsAtPrice, type LineMoney, type OrderPriceMode } from "./changed-order-money";
import type { EditableLine, EditableOrder, LineTaxFacts } from "./order-edit-read";
import { deliveryTaxAt } from "./delivery-charge";

/** A kit's lines can't change one item at a time: each would keep a share of a kit it no longer matches. */
const KIT_AMENDED_IN_PART_REASON = "kit_amended_in_part";
/** A line keeps units somebody has, or that money was given back for. */
const LINE_UNITS_FIXED_REASON = "line_units_fixed";

/** A line an edit adds: a new item, or more units of a kept one that can't join its line. */
export interface AddedLine {
    row: EditableLine["row"];
    entries: string | null;
    money: LineMoney;
    tax: LineTaxFacts;
    /** The kept line whose item it is more of; null for a new item. */
    moreOf: string | null;
    /** The place in `add` it was asked for at; null for more of a kept one. */
    index: number | null;
}

export interface OrderChange {
    /** Units of each line named; the others stay. */
    lines: ReadonlyMap<string, number>;
    /** New items, priced and taxed. */
    added: readonly AddedLine[];
    /** The staff's whole discount on the items; left out: what the kept units carry. */
    staffDiscountMinor?: number;
    /** The delivery charge; left out: the one it has. */
    deliveryMinor?: number;
}

export interface PlannedLine {
    /** The line as it was; null for an added one. */
    was: EditableLine | null;
    /** What is added; null for a line the order had. */
    add: AddedLine | null;
    /** Null: the line goes. */
    money: LineMoney | null;
    /** What each recorded discount on it comes to, aligned with `was.parts`. */
    partsMinor: number[];
}

export interface PlannedOrder {
    lines: PlannedLine[];
    shipping: { amountMinor: number; discountMinor: number; taxMinor: number; components: TaxComponentSnapshot[] };
    /** What the edit takes off recorded discounts. */
    reductions: Array<{ sourceId: string; orderItemId: string | null; amountMinor: number }>;
    /** The order's amounts once its lines and delivery are these. */
    amounts: { subtotalAmountMinor: number; shippingAmountMinor: number; discountAmountMinor: number; taxAmountMinor: number };
    /** Whether any line ships. */
    requiresShipping: boolean;
}

const sum = (amounts: readonly number[]) => amounts.reduce((total, amount) => total + amount, 0);
export const staffDiscountOf = (line: Pick<PlannedLine, "money" | "partsMinor">) => (line.money?.discountMinor ?? 0) - sum(line.partsMinor);

function assertKitsWhole(lines: readonly EditableLine[], unitsOf: (line: EditableLine) => number): Map<string, EditableLine[]> {
    const kits = new Map<string, EditableLine[]>();
    for (const line of lines) if (line.kit) kits.set(line.kit.id, [...(kits.get(line.kit.id) ?? []), line]);
    for (const members of kits.values()) {
        const units = members.map((line) => unitsOf(line) / line.kit!.perUnit);
        if (units.every((count) => Number.isInteger(count) && count === units[0])) continue;
        throw new ValidationError(`${members[0]!.kit!.title} is a kit: change the quantity of all its items together, in whole kits, or remove all of them.`, {
            reason: KIT_AMENDED_IN_PART_REASON,
            orderItemIds: members.map((line) => line.id),
        });
    }
    return kits;
}

/** Whether more units may join the line: all of it at one price, with nothing of it valued yet, and off the shelf as its own were. */
const growsInPlace = (line: EditableLine) => line.money.discountMinor === 0 && line.valuedUnits === 0 && !line.countedSince;

function moreOf(line: EditableLine, units: number, mode: OrderPriceMode, bundleId: string | null): PlannedLine {
    const bundle = bundleId ? readOrderLineBundle(line.entries, line.money.quantity) : null;
    const entries = bundle
        ? serializeOrderLineProperties([...readOrderLineProperties(line.entries).filter((entry) => entry.key !== LINE_BUNDLE_PROPERTY_KEY), lineBundleProperty({ ...bundle, id: bundleId!, units: units / line.kit!.perUnit })])
        : line.entries;
    return { was: null, add: { row: line.countedSince ? { ...line.row, inventoryTracked: true } : line.row, entries, money: unitsAtPrice(line.money, units, mode), tax: line.tax, moreOf: line.id, index: null }, money: unitsAtPrice(line.money, units, mode), partsMinor: [] };
}

/** The lines of the order once these units go or come. */
function plannedLines(order: EditableOrder, change: OrderChange, mode: OrderPriceMode): PlannedLine[] {
    const known = new Set(order.lines.map((line) => line.id));
    const stranger = [...change.lines.keys()].findIndex((id) => !known.has(id));
    if (stranger >= 0) throw new ValidationError("That line is not on this order any more. Reload the order and review it.", { reason: "line_not_found", issues: [{ path: ["lines", stranger, "orderItemId"], message: "This line is not on the order." }] });
    const unitsOf = (line: EditableLine) => change.lines.get(line.id) ?? line.money.quantity;
    const kits = assertKitsWhole(order.lines, unitsOf);
    const taken = new Set([...kits.keys(), ...change.added.flatMap((line) => readOrderLineBundle(line.entries, line.money.quantity)?.id ?? [])]);
    const besideKits = new Map<string, string>();
    for (const [id, members] of kits) {
        if (members.every((line) => unitsOf(line) <= line.money.quantity || growsInPlace(line))) continue;
        let ordinal = 2;
        while (taken.has(`${id}+${ordinal}`)) ordinal += 1;
        taken.add(`${id}+${ordinal}`);
        besideKits.set(id, `${id}+${ordinal}`);
    }
    return [...order.lines.flatMap((line): PlannedLine[] => {
        const units = unitsOf(line);
        const { quantity } = line.money;
        const kept = { was: line, add: null, money: line.money, partsMinor: line.parts.map((part) => part.amountMinor) };
        if (units < line.floor) {
            const message = `${line.row.productName ?? "This item"} keeps at least ${line.floor}: ${FLOOR_WORDS[line.floorReason!]}`;
            throw new ValidationError(message, {
                reason: LINE_UNITS_FIXED_REASON, orderItemId: line.id, minQuantity: line.floor, heldBy: line.floorReason,
                issues: [{ path: ["lines", [...change.lines.keys()].indexOf(line.id), "quantity"], message }],
            });
        }
        if (units === 0) return [{ ...kept, money: null, partsMinor: line.parts.map(() => 0) }];
        if (units <= quantity) {
            const money = keepUnits(line.money, units, mode, line.valuedUnits);
            // Each discount on it goes down as the whole does, the staff's included.
            const parts = [...kept.partsMinor, staffDiscountOf(kept)];
            return [{ ...kept, money, partsMinor: allocateCappedMinor(money.discountMinor, parts, mode.priceIncrementMinor).slice(0, -1) }];
        }
        const beside = line.kit ? besideKits.get(line.kit.id) ?? null : null;
        return beside === null && growsInPlace(line)
            ? [{ ...kept, money: unitsAtPrice(line.money, units, mode) }]
            : [kept, moreOf(line, units - quantity, mode, beside)];
    }), ...change.added.map((add): PlannedLine => ({ was: null, add, money: add.money, partsMinor: [] }))];
}

const FLOOR_WORDS: Record<NonNullable<EditableLine["floorReason"]>, string> = {
    handed_over: "the rest is in a parcel or with the customer.",
    issued: "its key or gift card is already given out.",
    refunded: "the rest is already refunded.",
    price_lowered: "a refund already lowered the price of the rest.",
    on_record: "a refund or a return of this order names it.",
};

/** The lines the staff's discount may still move on: no gift card, and none with units a refund or a return already valued. */
function discountRoom(lines: readonly PlannedLine[]) {
    const open = lines.flatMap((line, index) => line.money && (line.was?.row ?? line.add!.row).fulfillmentType !== "gift_card" && !line.was?.valuedUnits
        ? [{ key: String(index), roomMinor: lineGrossMinor(line.money) - sum(line.partsMinor), nowMinor: staffDiscountOf(line) }] : []);
    const carried = sum(lines.map(staffDiscountOf));
    return { open, carried, fixed: carried - sum(open.map((line) => line.nowMinor)) };
}

/** The least and the most the staff's discount on these lines may be. */
export function staffDiscountRange(lines: readonly PlannedLine[], order: Pick<EditableOrder, "ledger" | "lines">): readonly [number, number] {
    const { open, carried, fixed } = discountRoom(lines);
    // Money came in, or goods went out, at the price with that discount: it is the buyer's.
    const agreed = order.ledger.receivedMinor > 0 || order.lines.some((line) => line.handedOver > 0);
    return [agreed ? carried : fixed, fixed + sum(open.map((line) => line.roomMinor))];
}

/** The staff's discount set to `wantedMinor`. */
function withStaffDiscount(lines: PlannedLine[], order: EditableOrder, wantedMinor: number, mode: OrderPriceMode): PlannedLine[] {
    const { open, carried, fixed } = discountRoom(lines);
    if (wantedMinor === carried) return lines;
    const [minMinor, maxMinor] = staffDiscountRange(lines, order);
    if (wantedMinor < minMinor || wantedMinor > maxMinor) {
        const message = wantedMinor < minMinor
            ? "The customer already paid or got something at this discount, so it can't go down."
            : "That discount is more than the items it can come off cost.";
        throw new ValidationError(message, { reason: "staff_discount_out_of_range", minMinor, maxMinor, issues: [{ path: ["staffDiscountMinor"], message }] });
    }
    const shares = spreadStaffDiscount(wantedMinor - fixed, open, mode.priceIncrementMinor);
    return lines.map((line, index) => {
        const share = shares.get(String(index));
        const discountMinor = share === undefined ? null : sum(line.partsMinor) + share;
        return !line.money || discountMinor === null || discountMinor === line.money.discountMinor ? line : { ...line, money: atItsRates({ ...line.money, discountMinor }, mode) };
    });
}

export function planOrderEdit(order: EditableOrder, change: OrderChange, mode: OrderPriceMode): PlannedOrder {
    const units = plannedLines(order, change, mode);
    const lines = change.staffDiscountMinor === undefined ? units : withStaffDiscount(units, order, change.staffDiscountMinor, mode);
    const staying = lines.filter((line) => line.money);
    if (staying.length === 0) {
        throw new ValidationError("An order keeps one item at least. Cancel the order instead.", { reason: "order_would_be_empty" });
    }
    if (staying.length > MAX_ORDER_LINE_ITEMS) throw new ValidationError(`An order holds at most ${MAX_ORDER_LINE_ITEMS} lines, a kit as its items.`);
    const tooMany = staying.find((line) => line.money!.quantity > MAX_LINE_QUANTITY || !isLineAmountInRange(line.money!.unitPriceMinor, line.money!.quantity));
    if (tooMany) throw new ValidationError("That line comes to more than one order can hold. Lower its quantity.", { reason: "line_too_large" });

    const requiresShipping = staying.some((line) => (line.was?.row ?? line.add!.row).fulfillmentType === "ship");
    // Nothing of it ships any more: nobody pays for a delivery, and what was off it goes too.
    const nothingShips = !requiresShipping && order.row.requiresShipping !== false && order.row.shippingMethodKind !== "pickup";
    const shipping = deliveryTaxAt(order, nothingShips ? 0 : change.deliveryMinor ?? order.row.shippingAmountMinor, nothingShips, mode);
    const was = deliveryTaxAt(order, order.row.shippingAmountMinor, false, mode);
    const moved = (pick: (money: LineMoney) => number) => sum(lines.map((line) => (line.money ? pick(line.money) : 0) - (line.was ? pick(line.was.money) : 0)));
    return {
        lines, shipping, requiresShipping,
        reductions: [
            ...lines.flatMap((line) => (line.was?.parts ?? []).map((part, index) => ({ sourceId: part.sourceId, orderItemId: part.orderItemId, amountMinor: part.amountMinor - line.partsMinor[index]! }))),
            ...(nothingShips ? order.shippingParts.map((part) => ({ sourceId: part.sourceId, orderItemId: null, amountMinor: part.amountMinor })) : []),
        ].filter((reduction) => reduction.amountMinor > 0),
        amounts: {
            subtotalAmountMinor: order.row.subtotalAmountMinor + moved(lineGrossMinor),
            shippingAmountMinor: shipping.amountMinor,
            discountAmountMinor: order.row.discountAmountMinor + moved((money) => money.discountMinor) + shipping.discountMinor - was.discountMinor,
            taxAmountMinor: order.row.taxAmountMinor + moved((money) => money.taxMinor) + shipping.taxMinor - was.taxMinor,
        },
    };
}
