// Editing the items of a placed order: a preview that writes nothing, and the
// confirm that writes exactly what was previewed or refuses.
//
// Both run `workOutEdit`: the order's facts in one read, the plan
// (order-edit-plan.ts), what it makes the order owe, give back and still send
// (order-as-if.ts), and its stock. The confirm commits it in one batch behind
// the order's version and the lock (`orderItemsLockSql`), and proves at the
// batch's end that the rows then say what the plan said. An edit never takes
// or gives money: what is owed is asked for as any balance is, and what came
// in beyond the new total is money to return.
import { nanoid } from "nanoid";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { buildBatchGuard, isBatchGuardError, isDatabaseError, type Database } from "@scalius/database/client";
import {
    orderAmendments, orderDiscountReductions, orderFulfillmentLines, orderItems, orderItemTaxSnapshots, orderItemWarranties, orderLineMessages, orders, PaymentPlanStatus,
} from "@scalius/database/schema";
import { orderMoneyDue, takesCashAtDoor } from "@scalius/shared/order-admin-actions";
import { fromMinor } from "@scalius/shared/money";
import { sha256Hex } from "@scalius/shared/hash";
import { readOrderLineProperties } from "@scalius/shared/line-properties";
import type { AppObjectCommit } from "@scalius/shared/checkout-app-facts";
import { AppError, ConflictError, OrderRevisionConflictError, ServiceUnavailableError, ValidationError } from "../../../errors";
import { inJsonArray } from "../../../utils/in-json-array";
import { listDeliveryRatesForDestination } from "../../delivery";
import { isOrderInventoryConflictError, prepareEditedOrderStock, type PreparedInventoryStatusChange } from "../../inventory";
import { readStoreCurrency } from "../../markets";
import { markMoneyOwedBack, orderChargesMinor, orderFulfilmentStatusSql, orderWriteConflict, writeOrderRows, type DiscountPart } from "../../order-kernel";
import { priceIncrementForCurrency } from "../../settings";
import { SYSTEM_TAX_PROVIDER_ID } from "../../tax";
import { currentWarrantyRevisionSql } from "../commit-order";
import { orderShippingAddressColumns } from "../shipping-address";
import { buildOrderEventInsert, newOrderEventId } from "../timeline";
import type { OrderEditConfirmation, OrderEditInput } from "../validation";
import { lineCostMinor, lineGrossMinor, lineTaxableMinor, type OrderPriceMode } from "./changed-order-money";
import { requireAttemptPrincipal, stableStringify } from "./create-attempts";
import { deliveryDestinationOf, deliveryTimelineData, offeredMethodColumns } from "./delivery-charge";
import { readOrderAsIf } from "./order-as-if";
import { appsAllowAddedUnits, resolveAddedLines, taxedByItsApp, type OrderEditServices } from "./order-edit-lines";
import { planOrderEdit, staffDiscountOf, staffDiscountRange, type PlannedLine } from "./order-edit-plan";
import { readEditableOrder, type EditableOrder, type LineFloorReason } from "./order-edit-read";
import { asLines, moneyMoves, orderCameToGuard, orderComesTo, planAfter, taxStatements, whatAsksStatements, type NamedLine, type OrderComesTo } from "./order-edit-money";
import { NO_DELIVERY_METHOD, placedDeliveryColumns, type DeliveryMove, type PlacedDeliveryMethod } from "./placed-delivery";
import { orderEditLockMessage } from "./readiness";
import { orderItemsLockSql, type SQLiteBatchItem } from "./shared";

const ORDER_EDIT_GUARD = "order_edit_conflict";

/** An amount before the edit and after it, in minor units of the order's currency. */
export interface BeforeAfter { beforeMinor: number; afterMinor: number }

export interface OrderEditLine {
    /** Null for a line the edit adds. */
    orderItemId: string | null;
    /** The kept line it is more of, on a line of its own: its price is the same, and no old discount is on it. */
    moreOfOrderItemId: string | null;
    /** Its place in `add`; null for a line of the order. */
    addIndex: number | null;
    change: "kept" | "changed" | "removed" | "added";
    productId: string;
    variantId: string | null;
    title: string;
    variantLabel: string | null;
    unitPriceMinor: number;
    quantity: { before: number; after: number };
    /** The fewest units it may have, and why; 0 for a line that may go. */
    minQuantity: number;
    minQuantityReason: LineFloorReason | null;
    /** Units in a parcel or with the customer, and units a refund took off the order. */
    unitsHandedOver: number;
    unitsRefunded: number;
    /** Lines of one kit change together, in whole kits of `perUnit` each. */
    kit: { id: string; title: string; perUnit: number } | null;
    discount: BeforeAfter;
    tax: BeforeAfter;
    /** What it costs the customer. */
    total: BeforeAfter;
}

export interface OrderEditDiscount {
    source: "store" | "app" | "staff";
    title: string | null;
    code: string | null;
    appId: string | null;
    items: BeforeAfter;
    delivery: BeforeAfter;
}

export const ORDER_EDIT_WARNINGS = [
    /** The courier was told to collect cash; an edit tells it nothing. `shipmentId`, `courierName`, `amountMinor` where it was recorded, `dueMinor`. */
    "courier_told",
    /** A deposit was asked for or paid on the old total. `depositMinor`, `paid`. */
    "deposit",
    /** A discount stays as agreed, though the order it was given for changed. `title`, `code`, `orderItemIds`. */
    "discount_kept",
    /** A gift, or an item cheaper for buying another, stays so though what earned it changed. `title`, `code`, `orderItemIds`. */
    "gift_kept",
    /** An app sold these items as a set, and only part of it changes. `title`, `orderItemIds`. */
    "bundle_changed",
    /** Apps' charges keep their amounts. `title`, `amountMinor`. */
    "charge_kept",
    /** Units of an item that carries an app's answers (a booking, an engraving) change: the app hears of it, and its answers stay. `orderItemIds`, `appIds`. */
    "app_answers_kept",
    /** A removed line's delivery message goes with it. `orderItemIds`. */
    "message_lost",
    /** The customer has a payment page open for the old amount: it closes. */
    "payment_page_closes",
    /** Nothing is left to send: the order goes on to `status`. */
    "nothing_left_to_send",
    /** Nothing of the order ships any more: its delivery charge and address go. */
    "nothing_ships",
] as const;
export type OrderEditWarningCode = (typeof ORDER_EDIT_WARNINGS)[number];
export interface OrderEditWarning {
    code: OrderEditWarningCode;
    orderItemIds?: string[];
    appIds?: string[];
    title?: string | null;
    courierName?: string | null;
    shipmentId?: string;
    status?: string;
    paid?: boolean;
    amountMinor?: number;
    dueMinor?: number;
}

/** How what is then owed reaches the store: at the door, by the invoice's date, or online (the pay link, the account) and by hand. */
export type OrderEditPayment = "cash_on_delivery" | "invoice" | "payment_link";

export interface OrderEditPreview {
    orderId: string;
    expectedVersion: number;
    currencyCode: string;
    decimalPlaces: number;
    /** The step this order's prices, discounts and delivery charge are on. */
    priceIncrementMinor: number;
    pricesIncludeTax: boolean;
    taxLabel: string | null;
    /** Whether the edit changes anything: one that doesn't says what may change. */
    changed: boolean;
    lines: OrderEditLine[];
    discounts: OrderEditDiscount[];
    /** The staff's own discount on the items, and what it may be set to. */
    staffDiscount: BeforeAfter & { minMinor: number; maxMinor: number };
    delivery: BeforeAfter & { methodId: string | null; methodName: string | null; /** Null when the charge may change. */ locked: "discount" | "nothing_ships" | null };
    charges: Array<{ appId: string; key: string; title: string; amountMinor: number }>;
    money: Record<"subtotal" | "discount" | "delivery" | "charges" | "tax" | "total" | "paid" | "due" | "giveBack", BeforeAfter>;
    /** Null when nothing is due after the edit. */
    dueBy: OrderEditPayment | null;
    paymentStatus: { before: string; after: string };
    warnings: OrderEditWarning[];
    quoteFingerprint: string;
}

export interface OrderEditResult {
    id: string;
    version: number;
    /** False: it changed nothing, and the order moved no revision. */
    changed: boolean;
    totalMinor: number;
    balanceDueMinor: number;
    giveBackMinor: number;
    paymentStatus: string;
    /** What the order went on to when nothing was left to send. */
    status: string;
}

interface WorkedEdit extends OrderComesTo {
    changed: boolean;
    /** To give back before the edit. */
    owedBackMinor: number;
    delivery: DeliveryMove | null;
    /** What the order goes on to with nothing left to send. */
    becomes: "shipped" | "delivered" | "returned" | null;
    commits: readonly AppObjectCommit[];
    stock: PreparedInventoryStatusChange;
    fingerprint: string;
}

/** The method a new delivery charge is of: the order's own when none is named, none for a charge set by hand, else one its address gets. */
async function editedMethod(db: Database, order: EditableOrder["row"], delivery: NonNullable<OrderEditInput["delivery"]>): Promise<PlacedDeliveryMethod | null> {
    if (delivery.shippingMethodId === undefined || delivery.shippingMethodId === order.shippingMethodId) return null;
    if (delivery.shippingMethodId === null) return NO_DELIVERY_METHOD;
    const rate = (await listDeliveryRatesForDestination(db, deliveryDestinationOf(order))).find((candidate) => candidate.id === delivery.shippingMethodId && candidate.kind === "delivery");
    if (!rate) throw new ConflictError("This delivery method isn't offered at the order's address any more. Reload and choose one again.", { reason: "delivery_method_unavailable" });
    return offeredMethodColumns({ methodId: rate.id, methodName: rate.name, methodDescription: rate.description, baseMinor: delivery.amountMinor, amountMinor: delivery.amountMinor });
}

async function workOutEdit(db: Database, orderId: string, input: OrderEditInput, editKey: string, services: OrderEditServices): Promise<WorkedEdit> {
    const [order, store] = await Promise.all([readEditableOrder(db, orderId), readStoreCurrency(db)]);
    const { row } = order;
    if (row.version !== input.expectedVersion) throw new OrderRevisionConflictError();
    if (order.lock || !order.tax) throw new ConflictError(orderEditLockMessage(order.lock ?? "tax"), { reason: order.lock ?? "tax" }, "order_items_locked");
    const own: OrderPriceMode = { pricesIncludeTax: row.pricesIncludeTax, priceIncrementMinor: priceIncrementForCurrency(store, row.currencyCode) };
    const { added, mode, taxLabel } = await resolveAddedLines(db, order, input, store, own, services);
    assertOnStep(input.staffDiscountMinor, mode, "staffDiscountMinor");
    assertOnStep(input.delivery?.amountMinor, mode, "delivery.amountMinor");
    if (input.delivery && row.requiresShipping === false && row.shippingMethodKind !== "pickup") {
        throw new ValidationError("This order ships nothing, so it takes no delivery charge.", { reason: "nothing_ships" });
    }
    let planned = planOrderEdit(order, {
        lines: new Map((input.lines ?? []).map((line) => [line.orderItemId, line.quantity])), added,
        ...(input.staffDiscountMinor === undefined ? {} : { staffDiscountMinor: input.staffDiscountMinor }),
        ...(input.delivery ? { deliveryMinor: input.delivery.amountMinor } : {}),
    }, mode);
    const method = input.delivery ? await editedMethod(db, row, input.delivery) : null;
    const moves = moneyMoves({ order, planned });
    let appTax: OrderComesTo["appTax"] = null;
    if (moves && order.tax.snapshot.providerId !== SYSTEM_TAX_PROVIDER_ID) {
        const { planned: taxed, ...calculation } = await taxedByItsApp(db, order, planned, mode, services);
        planned = taxed;
        appTax = calculation;
    }
    const [comes, was] = await Promise.all([
        orderComesTo(db, { order, planned, mode, taxLabel: taxLabel ?? row.taxLabel, appTax }),
        readOrderAsIf(db, row, row, asLines(order.lines.map((line) => ({ was: line, add: null, money: line.money, partsMinor: [], id: line.id })))),
    ]);
    const { lines, money, asIf } = comes;
    const { totalAmountMinor } = money.columns;
    if (comes.cashIssue) {
        throw new ValidationError("The new total can't be paid in cash. Change the delivery charge or the discount so that it can.", { reason: "cash_on_delivery_amount", totalMinor: totalAmountMinor, balanceDueMinor: money.columns.balanceDueMinor });
    }
    const goesOn = row.status === "confirmed" ? asIf.nothingLeft : null;
    // A pickup or a service that is done but not paid stays open, as after a hand-over.
    const becomes = goesOn === "delivered" && orderMoneyDue({
        paymentStatus: money.columns.paymentStatus, paid: money.columns.paidAmountMinor, total: totalAmountMinor, balanceDue: money.columns.balanceDueMinor,
        paymentMethod: row.paymentMethod, paymentTermsDays: row.paymentTermsDays,
    }) !== null ? null : goesOn;
    const nothingShips = !planned.requiresShipping && row.requiresShipping !== false && row.shippingMethodKind !== "pickup";
    const delivery: DeliveryMove | null = nothingShips
        ? { method: { ...NO_DELIVERY_METHOD, shippingMethodKind: null }, address: orderShippingAddressColumns(null), requiresShipping: false }
        : method ? { method } : null;
    const [commits, stock] = await Promise.all([
        moves ? appsAllowAddedUnits(order, planned, mode, services) : [],
        prepareEditedOrderStock(db, orderId, {
            kept: new Map(lines.flatMap((line) => line.was && line.money ? [[line.id, line.money.quantity] as const] : [])),
            added: lines.flatMap((line) => line.add?.row.inventoryTracked && line.add.row.variantId && line.money ? [{ variantId: line.add.row.variantId, quantity: line.money.quantity }] : []),
            editKey, ...(becomes === "shipped" || becomes === "delivered" ? { becomes } : {}),
        }),
    ]);
    const noteMoves = input.note !== undefined && (input.note?.trim() || null) !== (row.notes ?? null);
    const changed = moves || noteMoves || (delivery !== null && placedDeliveryColumns(row, delivery).moved);
    const fingerprint = await sha256Hex(stableStringify({
        lines: lines.map((line) => ({ id: line.was?.id ?? null, more: line.add?.moreOf ?? null, add: line.add?.index ?? null, variant: line.add?.row.variantId ?? null, ...(line.money ?? { quantity: 0 }), parts: line.partsMinor })),
        shipping: planned.shipping, method: delivery?.method?.shippingMethodId, money: money.columns, giveBack: asIf.toReturn.minor, becomes,
    }));
    return { ...comes, changed, owedBackMinor: was.toReturn.minor, delivery, becomes, commits, stock, fingerprint };
}

function assertOnStep(amountMinor: number | undefined, { priceIncrementMinor }: OrderPriceMode, field: string): void {
    if (amountMinor === undefined || amountMinor % priceIncrementMinor === 0) return;
    const message = "Use an amount on the store's price step.";
    throw new ValidationError(message, { reason: "price_increment", priceIncrementMinor, issues: [{ path: field.split("."), message }] });
}

const pair = (beforeMinor: number, afterMinor: number): BeforeAfter => ({ beforeMinor, afterMinor });

function presentedLines({ order, mode, lines }: WorkedEdit): OrderEditLine[] {
    const own = { pricesIncludeTax: order.row.pricesIncludeTax };
    return lines.map((line): OrderEditLine => {
        const { was, add, money } = line;
        const row = was?.row ?? add!.row;
        return {
            orderItemId: was?.id ?? null, moreOfOrderItemId: add?.moreOf ?? null, addIndex: add?.index ?? null,
            change: !was ? "added" : !money ? "removed" : money === was.money ? "kept" : "changed",
            productId: row.productId, variantId: row.variantId, title: row.productName ?? "", variantLabel: row.variantLabel,
            unitPriceMinor: (money ?? was!.money).unitPriceMinor,
            quantity: { before: was?.money.quantity ?? 0, after: money?.quantity ?? 0 },
            minQuantity: was?.floor ?? 0, minQuantityReason: was?.floorReason ?? null, unitsHandedOver: was?.handedOver ?? 0, unitsRefunded: was?.refunded ?? 0, kit: was?.kit ?? null,
            discount: pair(was?.money.discountMinor ?? 0, money?.discountMinor ?? 0),
            tax: pair(was?.money.taxMinor ?? 0, money?.taxMinor ?? 0),
            total: pair(was ? lineCostMinor(was.money, own) : 0, money ? lineCostMinor(money, mode) : 0),
        };
    });
}

function presentedDiscounts({ order, planned, lines }: WorkedEdit): OrderEditDiscount[] {
    const rows = new Map<string, OrderEditDiscount>();
    const nothingShips = planned.reductions.some((reduction) => reduction.orderItemId === null);
    const add = (part: DiscountPart, field: "items" | "delivery", afterMinor: number) => {
        const from = "appId" in part.from ? part.from.appId : null;
        // An allocation is one line's part of a discount: its parts are one row.
        const key = "appId" in part.from ? part.sourceId : `${part.from.promotionId}\0${part.code ?? ""}`;
        const row = rows.get(key) ?? { source: from ? "app" as const : "store" as const, title: part.title, code: part.code, appId: from, items: pair(0, 0), delivery: pair(0, 0) };
        row[field] = pair(row[field].beforeMinor + part.amountMinor, row[field].afterMinor + afterMinor);
        rows.set(key, row);
    };
    for (const line of lines) line.was?.parts.forEach((part, index) => add(part, "items", line.partsMinor[index]!));
    for (const part of order.shippingParts) add(part, "delivery", nothingShips ? 0 : part.amountMinor);
    const staff = staffDiscountPair(lines);
    return [...rows.values(), ...(staff.beforeMinor + staff.afterMinor > 0 ? [{ source: "staff" as const, title: null, code: null, appId: null, items: staff, delivery: pair(0, 0) }] : [])];
}

const staffDiscountPair = (lines: readonly PlannedLine[]) => pair(
    lines.reduce((sum, { was }) => sum + (was ? was.money.discountMinor - was.parts.reduce((all, part) => all + part.amountMinor, 0) : 0), 0),
    lines.reduce((sum, line) => sum + staffDiscountOf(line), 0),
);

/** Which plan the order then has, as `takesCashAtDoor` asks it. */
const planStatusAfter = (plan: ReturnType<typeof planAfter> | null) => plan && !(plan.status === PaymentPlanStatus.COMPLETED && plan.rest === "later") ? plan.status : null;

function presentedWarnings(edit: WorkedEdit): OrderEditWarning[] {
    const { order, lines, money, delivery, becomes } = edit;
    if (!edit.changed) return [];
    const moved = lines.filter((line) => line.was && line.money !== line.was.money && line.money?.quantity !== line.was.money.quantity);
    const less = moved.filter((line) => (line.money?.quantity ?? 0) < line.was!.money.quantity);
    const dueMinor = money.columns.balanceDueMinor;
    const kept = new Map<string, OrderEditWarning>();
    for (const line of lines) {
        if (!line.was || !line.money || less.length === 0 || (less.length === 1 && less[0] === line)) continue;
        line.was.parts.forEach((part, index) => {
            if (line.partsMinor[index]! <= 0) return;
            const code = part.gift ? "gift_kept" as const : "discount_kept" as const;
            const key = `${code}\0${part.title}\0${part.code ?? ""}`;
            const warning = kept.get(key) ?? { code, title: part.title, orderItemIds: [] };
            warning.orderItemIds!.push(line.id);
            kept.set(key, warning);
        });
    }
    const bundles = new Map<string, NamedLine[]>();
    for (const line of lines) if (line.was?.bundle) bundles.set(line.was.bundle.id, [...(bundles.get(line.was.bundle.id) ?? []), line]);
    const answered = moved.flatMap((line) => {
        const apps = readOrderLineProperties(line.was!.entries).flatMap((entry) => entry.appId ?? []);
        return line.money && apps.length > 0 ? [{ id: line.id, apps }] : [];
    });
    return [
        ...(dueMinor === order.row.balanceDueMinor ? [] : order.parcelsOut.flatMap(({ shipmentId, courierName, amountMinor }): OrderEditWarning[] =>
            // A rider sent with no amount written down was told one all the same, on an order that is paid at the door.
            amountMinor || (amountMinor === null && takesCashAtDoor({ paymentMethod: order.row.paymentMethod, paymentPlanStatus: order.plan?.status ?? null }))
                ? [{ code: "courier_told", shipmentId, courierName, ...(amountMinor === null ? {} : { amountMinor }), dueMinor }] : [])),
        ...(order.plan && order.plan.status !== PaymentPlanStatus.CANCELLED ? [{ code: "deposit" as const, amountMinor: order.plan.depositAmountMinor, paid: order.plan.status !== PaymentPlanStatus.PENDING }] : []),
        ...kept.values(),
        ...[...bundles.values()].filter((members) => members.some((line) => moved.includes(line))).map((members): OrderEditWarning => ({ code: "bundle_changed", title: members[0]!.was!.bundle!.title, orderItemIds: members.map((line) => line.id) })),
        ...(moved.length > 0 || lines.some((line) => line.add) ? order.charges.map((charge): OrderEditWarning => ({ code: "charge_kept", title: charge.title, amountMinor: charge.amountMinor, appIds: [charge.appId] })) : []),
        ...(answered.length > 0 ? [{ code: "app_answers_kept" as const, orderItemIds: answered.map((line) => line.id), appIds: [...new Set(answered.flatMap((line) => line.apps))] }] : []),
        ...(order.openPaymentPage && moneyMoves(edit) ? [{ code: "payment_page_closes" as const }] : []),
        ...(delivery?.requiresShipping === false ? [{ code: "nothing_ships" as const }] : []),
        ...(becomes ? [{ code: "nothing_left_to_send" as const, status: becomes }] : []),
    ];
}

/** Lines whose delivery message goes with them. */
const lostMessages = (db: Database, orderId: string, orderItemIds: readonly string[]) => orderItemIds.length === 0 ? Promise.resolve([])
    : db.select({ orderItemId: orderLineMessages.orderItemId }).from(orderLineMessages)
        .where(and(eq(orderLineMessages.orderId, orderId), inJsonArray(orderLineMessages.orderItemId, orderItemIds), isNull(orderLineMessages.removedAt))).all();

const removedIds = (lines: readonly NamedLine[]) => lines.flatMap((line) => line.money ? [] : [line.id]);

/**
 * What an edit would make of the order, in everything staff or an app has to
 * see before they confirm it; writes nothing. With nothing to change it says
 * what may change: each line's fewest units, and what the discount may be.
 * Refused as the confirm would refuse it, but for a race.
 */
export async function previewOrderEdit(db: Database, orderId: string, input: OrderEditInput, services: OrderEditServices = {}): Promise<OrderEditPreview> {
    const edit = await workOutEdit(db, orderId, input, "preview", services);
    const { order: { row, charges, shippingParts, plan }, order, money: { columns }, lines } = edit;
    const lost = await lostMessages(db, orderId, removedIds(lines));
    const chargesMinor = orderChargesMinor(row);
    const planStatus = planStatusAfter(plan ? planAfter(plan, columns) : null);
    const [discountMin, discountMax] = staffDiscountRange(edit.planned.lines, order);
    return {
        orderId, expectedVersion: row.version, currencyCode: row.currencyCode, decimalPlaces: row.currencyDecimalPlaces,
        priceIncrementMinor: edit.mode.priceIncrementMinor, pricesIncludeTax: edit.mode.pricesIncludeTax, taxLabel: edit.taxLabel, changed: edit.changed,
        lines: presentedLines(edit),
        discounts: presentedDiscounts(edit),
        staffDiscount: { ...staffDiscountPair(lines), minMinor: discountMin, maxMinor: discountMax },
        delivery: {
            ...pair(row.shippingAmountMinor, columns.shippingAmountMinor),
            methodId: edit.delivery?.method ? edit.delivery.method.shippingMethodId : row.shippingMethodId,
            methodName: edit.delivery?.method ? edit.delivery.method.shippingMethodName : row.shippingMethodName,
            locked: !edit.planned.requiresShipping && row.shippingMethodKind !== "pickup" ? "nothing_ships" : shippingParts.length > 0 ? "discount" : null,
        },
        charges: charges.map(({ appId, key, title, amountMinor }) => ({ appId, key, title, amountMinor })),
        money: {
            subtotal: pair(row.subtotalAmountMinor, columns.subtotalAmountMinor),
            discount: pair(row.discountAmountMinor, columns.discountAmountMinor),
            delivery: pair(row.shippingAmountMinor, columns.shippingAmountMinor),
            charges: pair(chargesMinor, chargesMinor),
            tax: pair(row.taxAmountMinor, columns.taxAmountMinor),
            total: pair(row.totalAmountMinor, columns.totalAmountMinor),
            paid: pair(row.paidAmountMinor, columns.paidAmountMinor),
            due: pair(row.balanceDueMinor, columns.balanceDueMinor),
            giveBack: pair(edit.owedBackMinor, edit.asIf.toReturn.minor),
        },
        dueBy: columns.balanceDueMinor === 0 ? null : row.paymentTermsDays !== null ? "invoice" : takesCashAtDoor({ paymentMethod: row.paymentMethod, paymentPlanStatus: planStatus }) ? "cash_on_delivery" : "payment_link",
        paymentStatus: { before: row.paymentStatus, after: columns.paymentStatus },
        warnings: [...presentedWarnings(edit), ...(lost.length > 0 ? [{ code: "message_lost" as const, orderItemIds: lost.map((message) => message.orderItemId) }] : [])],
        quoteFingerprint: edit.fingerprint,
    };
}

async function replayOf(db: Database, keyHash: string, requestHash: string): Promise<OrderEditResult | null> {
    const row = await db.select({ requestHash: orderAmendments.requestHash, responsePayload: orderAmendments.responsePayload })
        .from(orderAmendments).where(eq(orderAmendments.idempotencyKeyHash, keyHash)).get();
    if (!row) return null;
    if (row.requestHash !== requestHash) {
        throw new AppError(422, "idempotency_key_reused", "This key was already used for a different edit. Use a new key.");
    }
    try {
        return JSON.parse(row.responsePayload) as OrderEditResult;
    } catch {
        throw new ServiceUnavailableError("The confirmed edit's answer is unavailable. Reload the order before retrying.");
    }
}

function lineStatements(db: Database, { order, mode, lines }: WorkedEdit): SQLiteBatchItem[] {
    const orderId = order.row.id;
    const { providerId } = order.tax!.snapshot;
    const moneyOf = (money: NonNullable<PlannedLine["money"]>) => ({
        quantity: money.quantity, lineSubtotalMinor: lineGrossMinor(money), discountAmountMinor: money.discountMinor, taxableAmountMinor: lineTaxableMinor(money, mode), taxAmountMinor: money.taxMinor,
    });
    const gone = removedIds(lines);
    return [
        ...lines.flatMap((line): unknown[] => {
            if (!line.money) return [];
            const rateSnapshot = JSON.stringify(line.money.components);
            if (line.was) {
                return line.money === line.was.money ? [] : [
                    db.update(orderItems).set(moneyOf(line.money)).where(and(eq(orderItems.id, line.id), eq(orderItems.orderId, orderId))),
                    db.update(orderItemTaxSnapshots).set({ rateSnapshot }).where(eq(orderItemTaxSnapshots.orderItemId, line.id)),
                ];
            }
            const { row, entries, tax, moreOf } = line.add!;
            return [
                db.insert(orderItems).values({
                    id: line.id, orderId, ...row, ...moneyOf(line.money), unitPriceMinor: line.money.unitPriceMinor, soldProperties: entries,
                    // A new item freezes its SKU's warranty, as at checkout; more of a kept one has its terms.
                    warrantyRevisionId: moreOf || !row.variantId ? row.warrantyRevisionId : currentWarrantyRevisionSql(row.variantId),
                    createdAt: sql`unixepoch()`,
                }),
                db.insert(orderItemTaxSnapshots).values({
                    orderItemId: line.id, orderId, taxClassId: tax.classId, taxClassName: tax.className, taxRegionId: tax.regionId, countryCode: tax.countryCode,
                    providerId, pricesIncludeTax: mode.pricesIncludeTax, rateSnapshot, createdAt: sql`unixepoch()`,
                }),
            ];
        }),
        ...(mode.pricesIncludeTax === order.row.pricesIncludeTax ? [] : [db.update(orderItemTaxSnapshots).set({ pricesIncludeTax: mode.pricesIncludeTax }).where(eq(orderItemTaxSnapshots.orderId, orderId))]),
        ...(gone.length === 0 ? [] : [
            // What a called-off parcel says of a line goes with it; any other record would have kept the line (`floor`).
            db.delete(orderItemWarranties).where(and(inJsonArray(orderItemWarranties.orderItemId, gone), isNotNull(orderItemWarranties.voidedAt))),
            db.delete(orderFulfillmentLines).where(inJsonArray(orderFulfillmentLines.orderItemId, gone)),
            db.delete(orderItems).where(and(eq(orderItems.orderId, orderId), inJsonArray(orderItems.id, gone))),
        ]),
    ] as SQLiteBatchItem[];
}

/** An order without its delivery address is billed at it still. */
const billedWhereItShipped = (order: EditableOrder["row"]) => order.billingSameAsShipping === false || !order.shippingCountryCode ? {} : {
    billingSameAsShipping: false, billingName: order.shippingName, billingPhone: order.shippingPhone, billingCompany: order.shippingCompany,
    billingAddress: order.shippingAddress, billingAddressLine2: order.shippingAddressLine2, billingCountryCode: order.shippingCountryCode,
    billingDependentLocality: order.shippingDependentLocality ?? order.zoneName, billingLocality: order.shippingLocality ?? order.cityName,
    billingAdminArea: order.shippingAdminArea, billingPostalCode: order.shippingPostalCode, billingValidationSkipped: order.shippingValidationSkipped,
};

/** An order's lines and totals as the record of an edit keeps them; without the buyer's answers when they are too long for it. */
function recordOf(order: Record<string, unknown>, lines: readonly NamedLine[], pick: (line: NamedLine) => PlannedLine["money"]): string {
    const write = (answers: boolean) => JSON.stringify({
        order,
        items: lines.flatMap((line) => {
            const money = pick(line);
            const { row, entries } = line.was ?? line.add!;
            return money ? [{
                id: line.id, productId: row.productId, variantId: row.variantId, productName: row.productName, variantLabel: row.variantLabel, fulfillmentType: row.fulfillmentType,
                quantity: money.quantity, unitPriceMinor: money.unitPriceMinor, discountMinor: money.discountMinor, taxMinor: money.taxMinor, ...(answers ? { properties: entries } : {}),
            }] : [];
        }),
    });
    const whole = write(true);
    return whole.length <= 200_000 ? whole : write(false);
}

/** The edit in the timeline's words: which items came, went or changed in number, and the amounts staff set. */
function timelineData({ order: { row }, planned, lines, money, delivery }: WorkedEdit): Record<string, unknown> {
    const major = (minor: number) => fromMinor(minor, row.currencyDecimalPlaces);
    const names = new Map<string, { name: string; from: number; to: number }>();
    for (const line of lines) {
        const { variantId, productId, productName, variantLabel } = (line.was ?? line.add!).row;
        const item = names.get(variantId ?? productId) ?? { name: [productName, variantLabel].filter(Boolean).join(" · "), from: 0, to: 0 };
        names.set(variantId ?? productId, { ...item, from: item.from + (line.was?.money.quantity ?? 0), to: item.to + (line.money?.quantity ?? 0) });
    }
    const staff = staffDiscountPair(lines);
    return {
        previousTotal: major(row.totalAmountMinor), total: major(money.columns.totalAmountMinor), fields: [],
        items: [...names.values()].filter((item) => item.from !== item.to).slice(0, 20),
        ...(staff.beforeMinor === staff.afterMinor ? {} : { discount: { from: major(staff.beforeMinor), to: major(staff.afterMinor) } }),
        ...deliveryTimelineData(row, planned.shipping.amountMinor, delivery?.method?.shippingMethodName ?? null),
    };
}

/**
 * Writes a previewed edit. `actor` is who confirms it, `app:<id>` for an app:
 * it scopes the request key and names the timeline line. The same key again
 * answers the first result. Refused (409) when the order moved since it was
 * read (`order_revision_conflict`), when its items are locked
 * (`order_items_locked`), and when it no longer comes to what was previewed
 * (`order_edit_changed`: a price, a tax rate).
 */
export async function confirmOrderEdit(db: Database, orderId: string, input: OrderEditConfirmation, actor: string, services: OrderEditServices = {}): Promise<OrderEditResult> {
    const actorId = requireAttemptPrincipal(actor);
    const { requestKey, quoteFingerprint, expectedTotalMinor, ...change } = input;
    const keyHash = await sha256Hex(`${actorId}:${requestKey.trim()}`);
    const requestHash = await sha256Hex(stableStringify({ orderId, quoteFingerprint, expectedTotalMinor, ...change }));
    const replay = await replayOf(db, keyHash, requestHash);
    if (replay) return replay;

    const edit = await workOutEdit(db, orderId, change, `order-edit:v1:${keyHash}`, services);
    if (edit.fingerprint !== quoteFingerprint || edit.money.columns.totalAmountMinor !== expectedTotalMinor) {
        throw new ConflictError("This order's prices or taxes changed since you reviewed the edit. Review it again.", undefined, "order_edit_changed");
    }
    const { order, order: { row }, money: { columns }, planned, lines, becomes, delivery, asIf, stock, commits } = edit;
    const result: OrderEditResult = {
        id: orderId, version: edit.changed ? row.version + 1 : row.version, changed: edit.changed, totalMinor: columns.totalAmountMinor, balanceDueMinor: columns.balanceDueMinor,
        giveBackMinor: asIf.toReturn.minor, paymentStatus: columns.paymentStatus, status: becomes ?? row.status,
    };
    if (!edit.changed) return result;

    const { version } = result;
    const amendmentId = `oamd_${crypto.randomUUID()}`;
    const landed = sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.version} = ${version})`;
    const event = (kind: "items_edited" | "status_changed" | "delivery_message" | "prices_set", data: Record<string, unknown>) =>
        buildOrderEventInsert(db, { id: newOrderEventId(), orderId, kind, actorId, data }, landed) as unknown as SQLiteBatchItem;
    // A removed line takes its delivery message with it (sealed to that line, it cannot move): the
    // timeline says so, so staff can write it again on another line.
    const lost = await lostMessages(db, orderId, removedIds(lines));
    const pricedByHand = (change.add ?? []).filter((item) => item.unitPriceMinor !== undefined).length;
    const statements: SQLiteBatchItem[] = [
        buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.version} = ${row.version}
            AND ${orders.deletedAt} IS NULL AND ${orderItemsLockSql(sql`${orderId}`)} IS NULL)`, ORDER_EDIT_GUARD),
        db.insert(orderAmendments).values({
            id: amendmentId, orderId, actorId, idempotencyKeyHash: keyHash, requestHash, expectedVersion: row.version, resultingVersion: version,
            beforeSnapshot: recordOf({
                subtotalAmountMinor: row.subtotalAmountMinor, shippingAmountMinor: row.shippingAmountMinor, discountAmountMinor: row.discountAmountMinor, taxAmountMinor: row.taxAmountMinor,
                totalAmountMinor: row.totalAmountMinor, balanceDueMinor: row.balanceDueMinor, paymentStatus: row.paymentStatus, status: row.status, shippingMethodId: row.shippingMethodId, notes: row.notes,
            }, lines, (line) => line.was?.money ?? null),
            afterSnapshot: recordOf({
                subtotalAmountMinor: columns.subtotalAmountMinor, shippingAmountMinor: columns.shippingAmountMinor, discountAmountMinor: columns.discountAmountMinor, taxAmountMinor: columns.taxAmountMinor,
                totalAmountMinor: columns.totalAmountMinor, balanceDueMinor: columns.balanceDueMinor, paymentStatus: columns.paymentStatus, status: result.status,
                shippingMethodId: delivery?.method ? delivery.method.shippingMethodId : row.shippingMethodId, notes: change.note === undefined ? row.notes : change.note,
            }, lines, (line) => line.money),
            responsePayload: JSON.stringify(result),
            createdAt: sql`unixepoch()`,
        }) as unknown as SQLiteBatchItem,
        ...taxStatements(db, edit, version),
        ...lineStatements(db, edit),
        ...planned.reductions.map((reduction) => db.insert(orderDiscountReductions).values({ id: `odr_${nanoid()}`, orderId, amendmentId, ...reduction, createdAt: sql`unixepoch()` }) as unknown as SQLiteBatchItem),
        db.update(orders).set({
            ...columns,
            taxLabel: edit.taxLabel,
            ...(delivery ? placedDeliveryColumns(row, delivery).columns : {}),
            ...(delivery?.requiresShipping === false ? billedWhereItShipped(row) : {}),
            ...(change.note === undefined ? {} : { notes: change.note?.trim() || null }),
            ...(becomes ? { status: becomes } : {}),
            version,
            updatedAt: sql`unixepoch()`,
        }).where(eq(orders.id, orderId)) as unknown as SQLiteBatchItem,
        db.update(orders).set({ fulfillmentStatus: orderFulfilmentStatusSql(orderId) }).where(eq(orders.id, orderId)) as unknown as SQLiteBatchItem,
        ...whatAsksStatements(db, edit),
        ...(commits.length > 0 && services.apps?.commitStatements ? services.apps.commitStatements(commits, orderId) as SQLiteBatchItem[] : []),
        event("items_edited", timelineData(edit)),
        ...(pricedByHand > 0 ? [event("prices_set", { lines: pricedByHand })] : []),
        ...lost.map((message) => event("delivery_message", { orderItemId: message.orderItemId, change: "removed", hasLink: false, reason: "line_removed" })),
        ...(becomes ? [event("status_changed", { from: row.status, to: becomes })] : []),
        // Where a refund or a return stands on the new total.
        ...(order.lines.some((line) => line.valuedUnits > 0) || order.ledger.returnedMinor > 0 ? markMoneyOwedBack(db, orderId) as unknown as SQLiteBatchItem[] : []),
        orderCameToGuard(db, edit, version, ORDER_EDIT_GUARD),
    ];
    try {
        await writeOrderRows(db, orderId, [...statements, ...stock.statements]);
    } catch (error) {
        const first = await replayOf(db, keyHash, requestHash);
        if (first) return first;
        const refusal = await services.apps?.commitConflict?.(error) ?? stock.translateError(error);
        if (refusal) throw refusal;
        // A line taken off meanwhile sent, refunded or given out is held by its own records too.
        if (isBatchGuardError(error, ORDER_EDIT_GUARD) || isOrderInventoryConflictError(error) || isDatabaseError(error, "check", ["order_items_fulfilled_quantity_bounds"]) || isDatabaseError(error, "foreign_key")) {
            throw await orderWriteConflict(db, orderId, row.version, "This order's stock, payment or delivery changed while it was being saved. Reload and review it.");
        }
        throw error;
    }
    await stock.afterCommit();
    return result;
}
