// Test-only: random orders, edited at random between payments, refunds and
// parcels, on SQLite (order-edit.walk.d1.test.ts) and PostgreSQL
// (order-edit.postgres-native.test.ts). Orders have codes, apps' and the
// staff's discounts, tax in or on top of prices, two rates, 0, 2 or 3 decimals,
// kits, deposits. After every step the lines add up to the total, what is owed
// and what came in are the ledger's, the stock held is what is left to send,
// and no line has fewer units than were sent or refunded; after every edit the
// order is what its preview said and kept units cost what they did. Refunds are
// made, refused, taken and ended later, and turned back around the edits: what
// is to be given back is always what a hand account says (refund-desk.testing.ts),
// giving it back settles it, and couriers are told exactly the cash that is due.
import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import {
    codTracking, orderDiscountAllocations, orderEvents, orderItems, orderItemTaxSnapshots, orderPayments, orderRefundLines, orderRefunds, orders, orderTaxSnapshots, paymentPlans, productVariants, inventoryMovements,
} from "@scalius/database/schema";
import { takesCashAtDoor } from "@scalius/shared/order-payment-methods";
import { cashForDueMinor } from "@scalius/shared/currency-policy";
import { lineBundleProperty, readOrderLineBundle, serializeOrderLineProperties } from "@scalius/shared/line-properties";
import { orderShopAmounts } from "@scalius/shared/money-chain";
import { refundLineValueMinor } from "@scalius/shared/refund-line-value";
import { AppError } from "../../../errors";
import { editOrderItems, type OrderChangeInput } from "../../../testing/order-edit";
import { processCodAction, recordOrderFulfilment } from "../../fulfilment";
import { reserveStockBatch } from "../../inventory";
import { readStoreCurrency } from "../../markets";
import { beyondTotalMinorSql, discountPartsOf, discountPartStatements, orderPaymentPlanStatusSql, unitsLeftSql, writeOrderRow, type DiscountPart } from "../../order-kernel";
import { beyondForLateMoney, deriveOrderPaymentState, listLateMoney, paymentLedgerTotalsSql, recordOrderPayment } from "../../payments";
import { isSetAside } from "../../payments/late-mark";
import { priceIncrementForCurrency } from "../../settings";
import type { TaxComponentSnapshot } from "../../tax";
import { atItsRates, lineCostMinor, type LineMoney } from "./changed-order-money";
import { readOrderAsIf } from "./order-as-if";
import { asLines } from "./order-edit-money";
import { readEditableOrder } from "./order-edit-read";
import { readMoneyToReturn } from "./money-to-return";
import { createRefundDesk, type RefundDesk } from "./refund-desk.testing";

export const ORDER_EDIT_STATEMENTS = [
    `INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES ('city_1', 'Dhaka', 'BD', 1, NULL, '{}', '{}', 1), ('zone_1', 'Mirpur', 'BD', 2, 'city_1', '{}', '{}', 1)`,
    `INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_a', 'Tea', 'tea', 33300, 1), ('p_b', 'Cup', 'cup', 12700, 1), ('p_c', 'Tray', 'tray', 90100, 1), ('p_n', 'New mug', 'new-mug', 45500, 1)`,
    `INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory) VALUES ('v_a', 'p_a', 'A', 33300, 9000, 1, 1), ('v_b', 'p_b', 'B', 12700, 9000, 1, 1), ('v_c', 'p_c', 'C', 90100, 9000, 1, 1), ('v_n', 'p_n', 'N', 45500, 9000, 1, 1)`,
    `INSERT INTO promotions (id, name, method, status) VALUES ('promo_1', 'EID', 'code', 'active')`,
    `INSERT INTO promotion_effects (id, promotion_id, kind, target, allocation, config, position) VALUES ('eff_1', 'promo_1', 'percentage_off', 'line', 'across', '{"basisPoints":1000}', 0)`,
];

/** mulberry32: one seed, one walk on every database. */
function rngOf(seed: number) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
    return { int, chance: (share: number) => next() < share, pick: <T>(all: readonly T[]): T => all[int(0, all.length - 1)]! };
}
type Rng = ReturnType<typeof rngOf>;

export interface OrderSpec {
    currency?: { code: string; places: number; fxRate: string };
    pricesIncludeTax?: boolean;
    /** What taxes its delivery and every line that is `taxed`. */
    rates?: TaxComponentSnapshot[];
    lines: ReadonlyArray<{ sku: "a" | "b" | "c"; quantity: number; unitPriceMinor: number; taxed?: boolean; code?: number; app?: number; staff?: number; kit?: { units: number; perUnit: number } | null }>;
    shippingMinor?: number;
    /** What the app takes off the delivery. */
    shippingOff?: number;
    paymentMethod?: "cod" | "stripe" | "manual";
    /** A deposit of this much is asked first. */
    depositMinor?: number | null;
}
export const VAT: TaxComponentSnapshot = { rateId: "r_vat", name: "VAT", rateBps: 1500, priority: 0, compound: false, jurisdictionType: "all", jurisdictionId: null, amountMinor: 0 };
const LEVY: TaxComponentSnapshot = { ...VAT, rateId: "r_levy", name: "Levy", rateBps: 333, priority: 1, compound: true };
const TAKA = { code: "BDT", places: 2, fxRate: "1" };
const MONEYS = [TAKA, TAKA, { code: "JPY", places: 0, fxRate: "0.8" }, { code: "KWD", places: 3, fxRate: "400" }];

function randomOrder(rng: Rng, step: number): OrderSpec {
    const kits = rng.int(1, 3);
    const [coded, byApp, byStaff] = [rng.chance(0.5), rng.chance(0.4), rng.chance(0.3)];
    const chosen = [
        ...Array.from({ length: rng.int(1, 3) }, () => ({ sku: rng.pick(["a", "b", "c"] as const), quantity: rng.int(1, 6), kit: null })),
        ...(rng.chance(0.35) ? [{ sku: "a" as const, quantity: kits * 2, kit: { units: kits, perUnit: 2 } }, { sku: "b" as const, quantity: kits, kit: { units: kits, perUnit: 1 } }] : []),
    ];
    // A store in whole taka prices, discounts and delivers in them; another currency is on its own step.
    const currency = rng.pick(MONEYS);
    const onStep = (minor: number) => currency === TAKA ? minor - (minor % step) : minor;
    const shippingMinor = onStep(rng.int(0, 9_000));
    return {
        currency, pricesIncludeTax: rng.chance(0.5), rates: rng.pick([[], [VAT], [VAT, LEVY]]), shippingMinor, shippingOff: byApp && rng.chance(0.4) ? onStep(rng.int(0, shippingMinor)) : 0,
        paymentMethod: rng.pick(["cod", "stripe", "manual"] as const), depositMinor: rng.chance(0.3) ? rng.int(1, 9_000) : null,
        lines: chosen.map((line) => {
            const unitPriceMinor = onStep(rng.int(100, 90_000));
            const part = (on: boolean) => on && rng.chance(0.8) ? onStep(rng.int(0, Math.floor(unitPriceMinor * line.quantity / 4))) : 0;
            return { ...line, unitPriceMinor, taxed: rng.chance(0.85), code: part(coded), app: part(byApp), staff: part(byStaff) };
        }),
    };
}

/** The step the store keeps a currency's amounts on. */
const stepOf = async (db: Database, currencyCode: string) => priceIncrementForCurrency(await readStoreCurrency(db), currencyCode);

/** Places an order as checkout would have left it: its rows whole, its stock held. Its lines are `<id>_i0`, `<id>_i1`, … */
export async function placeOrder(db: Database, id: string, spec: OrderSpec): Promise<void> {
    const { currency = TAKA, rates = [], shippingMinor = 0, shippingOff = 0, paymentMethod = "cod" } = spec;
    const mode = { pricesIncludeTax: spec.pricesIncludeTax ?? false, priceIncrementMinor: await stepOf(db, currency.code) };
    const at = (line: Omit<LineMoney, "taxMinor">) => atItsRates(line, mode);
    const lines = spec.lines.map(({ code = 0, app = 0, staff = 0, kit = null, taxed = true, unitPriceMinor, ...line }, index) => ({
        ...line, kit, code, app, id: `${id}_i${index}`, money: at({ quantity: line.quantity, unitPriceMinor, discountMinor: code + app + staff, components: taxed ? rates.map((rate) => ({ ...rate })) : [] }),
    }));
    const sum = (pick: (line: (typeof lines)[number]) => number) => lines.reduce((total, line) => total + pick(line), 0);
    const shipping = at({ quantity: 1, unitPriceMinor: shippingMinor, discountMinor: shippingOff, components: rates.map((rate) => ({ ...rate })) });
    const amounts = {
        subtotalAmountMinor: sum((line) => line.money.unitPriceMinor * line.quantity), shippingAmountMinor: shippingMinor,
        discountAmountMinor: sum((line) => line.money.discountMinor) + shippingOff, taxAmountMinor: sum((line) => line.money.taxMinor) + shipping.taxMinor,
    };
    const totalAmountMinor = amounts.subtotalAmountMinor + shippingMinor - amounts.discountAmountMinor + (mode.pricesIncludeTax ? 0 : amounts.taxAmountMinor);
    const depositMinor = spec.depositMinor && spec.depositMinor < totalAmountMinor && paymentMethod === "stripe" ? spec.depositMinor : null;
    await db.batch([
        db.insert(orders).values({
            id, customerName: "Rahim", customerPhone: "+8801712345601", shippingAddress: "House 1", shippingCountryCode: "BD", city: "city_1", zone: "zone_1", cityName: "Dhaka", zoneName: "Mirpur",
            currencyCode: currency.code, currencyDecimalPlaces: currency.places, shopCurrency: "BDT", fxRate: currency.fxRate, fxSource: currency.code === "BDT" ? "same_currency" : "manual",
            ...amounts, ...orderShopAmounts({ currencyCode: currency.code, ...amounts, totalAmountMinor }, { shopCurrency: "BDT", fxRate: currency.fxRate }), totalAmountMinor, balanceDueMinor: totalAmountMinor, paidAmountMinor: 0, paymentStatus: "unpaid", paymentMethod, taxLabel: "VAT", pricesIncludeTax: mode.pricesIncludeTax,
            status: "confirmed", fulfillmentStatus: "pending", inventoryAction: "reserved", inventoryPool: "regular", requiresShipping: true, billingSameAsShipping: true, shippingMethodName: "Standard", shippingMethodKind: "delivery", version: 1,
        } as never),
        ...lines.map((line, index) => db.insert(orderItems).values({
            id: line.id, orderId: id, productId: `p_${line.sku}`, variantId: `v_${line.sku}`, productName: line.sku, quantity: line.quantity, unitPriceMinor: line.money.unitPriceMinor,
            baseUnitPriceMinor: line.money.unitPriceMinor, inventoryTracked: true, fulfillmentType: "ship", lineSubtotalMinor: line.money.unitPriceMinor * line.quantity, discountAmountMinor: line.money.discountMinor,
            taxAmountMinor: line.money.taxMinor, createdAt: sql`${1_780_000_000 + index}`,
            soldProperties: line.kit ? serializeOrderLineProperties([lineBundleProperty({ id: "kit:0:k", kind: "kit", title: "Tea set", parent: { productId: "p_k", variantId: "v_k" }, anchor: line.kit.perUnit === 2, ...line.kit } as never)]) : null,
        } as never)),
        db.insert(orderTaxSnapshots).values({
            orderId: id, currencyCode: currency.code, decimalPlaces: currency.places, displayLabel: "VAT", pricesIncludeTax: mode.pricesIncludeTax, shippingTaxed: true, settingsVersion: 1, calculationVersion: "tax-v1",
            providerId: "system", destinationSnapshot: "{}", rateSnapshot: JSON.stringify({ shipping: { grossAmountMinor: shippingMinor, discountMinor: shippingOff, taxMinor: shipping.taxMinor, components: shipping.components } }),
        } as never),
        ...lines.map((line) => db.insert(orderItemTaxSnapshots).values({ orderItemId: line.id, orderId: id, pricesIncludeTax: mode.pricesIncludeTax, rateSnapshot: JSON.stringify(line.money.components) } as never)),
        ...lines.filter((line) => line.code > 0).map((line) => db.insert(orderDiscountAllocations).values({
            id: `${line.id}_al`, orderId: id, orderItemId: line.id, promotionId: "promo_1", effectId: "eff_1", promotionRevision: 1, evaluatorVersion: 1, method: "code", promotionCode: "EID", promotionName: "EID", effectKind: "percentage_off",
            target: "line", currencyCode: currency.code, baseAmountMinor: line.money.unitPriceMinor * line.quantity, discountAmountMinor: line.code, quantity: line.quantity,
        } as never)),
        ...(sum((line) => line.app) + shippingOff > 0 ? [db.insert(orderEvents).values({
            id: `${id}_app`, orderId: id, kind: "app_discount", data: JSON.stringify({
                pluginId: "acme.club", appName: "Club", title: "Members", code: null, target: "order", currencyCode: currency.code, amountMinor: sum((line) => line.app), shippingAmountMinor: shippingOff,
                lines: lines.filter((line) => line.app > 0).map((line) => ({ orderItemId: line.id, amountMinor: line.app })),
            }),
        } as never)] : []),
        ...(paymentMethod === "cod" ? [db.insert(codTracking).values({ id: `${id}_cod`, orderId: id, codStatus: "pending" } as never)] : []),
        ...(depositMinor ? [db.insert(paymentPlans).values({ id: `${id}_plan`, orderId: id, totalAmountMinor, depositAmountMinor: depositMinor, agreedDepositMinor: depositMinor, balanceDueMinor: totalAmountMinor - depositMinor, status: "pending" } as never)] : []),
    ] as never);
    const held = await reserveStockBatch(db, lines.map((line) => ({ variantId: `v_${line.sku}`, quantity: line.quantity, orderId: id })), "regular", { reservationKey: `walk:${id}`, salesChannelId: "sc_online_store" });
    if (!held.success) throw new Error(held.error);
}

const partsOf = async (db: Database, id: string) => discountPartsOf(await db.batch(discountPartStatements(db, id)));

/** The order's books, whatever happened to it. */
async function assertBooks(db: Database, id: string, at: string): Promise<void> {
    const [row] = await db.select().from(orders).where(eq(orders.id, id));
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, id));
    const [tax] = await db.select({ rates: orderTaxSnapshots.rateSnapshot }).from(orderTaxSnapshots).where(eq(orderTaxSnapshots.orderId, id));
    const shipping = (JSON.parse(tax!.rates) as { shipping: { discountMinor: number; taxMinor: number } }).shipping;
    const sum = (pick: (item: (typeof items)[number]) => number) => items.reduce((total, item) => total + pick(item), 0);
    expect([row!.subtotalAmountMinor, row!.discountAmountMinor, row!.taxAmountMinor], `${at}: the order is its lines and its delivery`)
        .toEqual([sum((item) => item.unitPriceMinor * item.quantity), sum((item) => item.discountAmountMinor) + shipping.discountMinor, sum((item) => item.taxAmountMinor) + shipping.taxMinor]);
    expect(row!.totalAmountMinor, `${at}: its total is its parts`).toBe(row!.subtotalAmountMinor + row!.shippingAmountMinor - row!.discountAmountMinor + (row!.pricesIncludeTax ? 0 : row!.taxAmountMinor));
    const [ledger] = await db.select(paymentLedgerTotalsSql(id)).from(orders).where(eq(orders.id, id));
    const state = deriveOrderPaymentState({ totalAmountMinor: row!.totalAmountMinor, deferred: false, ledger: ledger! });
    expect({ paid: row!.paidAmountMinor, due: row!.balanceDueMinor, status: row!.paymentStatus }, `${at}: owed and paid are the ledger's`).toEqual({ paid: state.paidAmountMinor, due: state.balanceDueMinor, status: state.paymentStatus });
    // Each line's discount is its recorded parts and what staff gave, none of them below nothing.
    const parts = await partsOf(db, id);
    for (const item of items) {
        const recorded = parts.filter((part) => part.orderItemId === item.id).reduce((total, part) => total + part.amountMinor, 0);
        expect(recorded, `${at}: ${item.id} carries more recorded discount than its own`).toBeLessThanOrEqual(item.discountAmountMinor);
        expect(item.discountAmountMinor, `${at}: ${item.id} is discounted beyond its price`).toBeLessThanOrEqual(item.lineSubtotalMinor);
    }
    expect(parts.filter((part) => part.amountMinor <= 0 || (part.orderItemId !== null && !items.some((item) => item.id === part.orderItemId))), `${at}: a discount part of nothing`).toEqual([]);
    const kits = items.flatMap((item) => { const kit = readOrderLineBundle(item.soldProperties, item.quantity); return kit ? [{ id: kit.id, kits: item.quantity / kit.perUnit! }] : []; });
    for (const kit of kits) expect(kits.filter((one) => one.id === kit.id).map((one) => one.kits), `${at}: a kit in part`).toEqual(kits.filter((one) => one.id === kit.id).map(() => kit.kits));
    if (row!.status !== "confirmed") return;
    const left = await db.select({ variantId: orderItems.variantId, units: sql<number>`SUM(${unitsLeftSql()})`.mapWith(Number) }).from(orderItems).innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(eq(orderItems.orderId, id)).groupBy(orderItems.variantId);
    const holds = await db.select({ variantId: inventoryMovements.variantId, held: sql<number>`SUM(${inventoryMovements.newReservedStock} - ${inventoryMovements.previousReservedStock})`.mapWith(Number) })
        .from(inventoryMovements).where(eq(inventoryMovements.orderId, id)).groupBy(inventoryMovements.variantId);
    const count = (rows: Array<{ variantId: string | null; n: number }>) => Object.fromEntries(rows.map((one) => [one.variantId, one.n] as const));
    // Units whose refund is not over keep their stock and are not sent meanwhile; those of one that fell through may have none: sending takes it.
    const open = await db.select({ variantId: orderItems.variantId, units: sql<number>`SUM(${orderRefundLines.quantity})`.mapWith(Number) }).from(orderRefundLines).innerJoin(orderRefunds, eq(orderRefunds.id, orderRefundLines.refundId))
        .innerJoin(orderItems, eq(orderItems.id, orderRefundLines.orderItemId)).where(and(eq(orderRefundLines.orderId, id), ne(orderRefunds.status, "refunded"))).groupBy(orderItems.variantId);
    const [held, toSend] = [count(holds.map((one) => ({ variantId: one.variantId, n: one.held }))), count(left.map((one) => ({ variantId: one.variantId, n: one.units })))];
    for (const variantId of new Set([...Object.keys(held), ...Object.keys(toSend)])) {
        expect(Math.abs((held[variantId] ?? 0) - (toSend[variantId] ?? 0)), `${at}: held of ${variantId} is what is left to send`).toBeLessThanOrEqual(open.find((one) => one.variantId === variantId)?.units ?? 0);
    }
}

/** The cash a courier is told to collect for what the order still sends (delivery.service.ts). */
export async function cashToldToCouriers(db: Database, id: string): Promise<number> {
    const [order] = await db.select({ due: orders.balanceDueMinor, currency: orders.currencyCode, paymentMethod: orders.paymentMethod, paymentPlanStatus: orderPaymentPlanStatusSql(id) }).from(orders).where(eq(orders.id, id));
    return takesCashAtDoor(order!) ? cashForDueMinor(order!.due, order!.currency) : 0;
}

/** What the page asks staff to give back of payments that came twice and count. */
export async function lateMoneyOnThePage(db: Database, id: string): Promise<number[]> {
    const payments = await db.select().from(orderPayments).where(eq(orderPayments.orderId, id));
    const [order] = await db.select({ status: orders.status, beyondMinor: beyondTotalMinorSql() }).from(orders).where(eq(orders.id, id));
    return listLateMoney(payments.filter((payment) => !isSetAside(payment.metadata)), [], new Set(), beyondForLateMoney(order!)).map((late) => late.amountMinor);
}

/**
 * What is to be given back is what the hand account says, the page asks for no
 * more of a payment that came twice than is beyond the total, and couriers are
 * told exactly what is due in cash: of a cash order all of it, of one whose
 * deposit to the store is paid the rest.
 */
async function assertWhatIsAsked(db: Database, desk: RefundDesk, id: string, at: string, deposit: boolean): Promise<void> {
    const [row] = await db.select().from(orders).where(eq(orders.id, id));
    const shown = (await readMoneyToReturn(db, [id])).get(id)!.minor;
    const byHand = await desk.byHand(id);
    const parts = (await desk.attempts(id)).map((part) => `${part.amountMinor} ${part.status} replaced ${part.replacedMinor}`).join(", ");
    expect(shown, `${at}: to give back (total ${row!.totalAmountMinor}, paid ${row!.paidAmountMinor}, due ${row!.balanceDueMinor}, ${row!.paymentStatus}, ${row!.status}; ${parts})`).toBe(byHand);
    if (row!.status !== "cancelled" && row!.status !== "returned") {
        expect((await lateMoneyOnThePage(db, id)).reduce((sum, minor) => sum + minor, 0), `${at}: asked back of a payment that came twice`).toBeLessThanOrEqual(await desk.beyond(id));
    }
    const [plan] = await db.select().from(paymentPlans).where(eq(paymentPlans.orderId, id));
    const restInCash = deposit && plan !== undefined && plan.depositPaidAt !== null && plan.balancePaidAt === null;
    const inCash = row!.paymentMethod === "cod" || restInCash;
    expect(await cashToldToCouriers(db, id), `${at}: cash the courier is told to collect (${row!.paymentMethod}, plan ${plan?.status})`).toBe(inCash ? cashForDueMinor(row!.balanceDueMinor, row!.currencyCode) : 0);
}

async function edit(db: Database, desk: RefundDesk, rng: Rng, id: string): Promise<string> {
    const before = await readEditableOrder(db, id);
    const change: OrderChangeInput = {};
    const asked = before.lines.filter(() => rng.chance(0.5));
    const quantities = new Map(asked.map((line) => [line.id, rng.int(0, line.money.quantity + 2)]));
    for (const line of before.lines) {
        // A kit's lines go together, by the first of them.
        const lead = line.kit && before.lines.find((one) => one.kit?.id === line.kit!.id)!;
        if (lead && !quantities.has(lead.id)) quantities.delete(line.id);
        else if (lead) quantities.set(line.id, Math.floor(quantities.get(lead.id)! / (line === lead ? 1 : lead.kit!.perUnit)) * (line === lead ? 1 : line.kit!.perUnit));
        if (lead === line) quantities.set(line.id, Math.floor(quantities.get(line.id) ?? 0) - ((quantities.get(line.id) ?? 0) % line.kit!.perUnit));
        if (lead && !asked.includes(lead)) quantities.delete(line.id);
    }
    if (quantities.size > 0) change.lines = [...quantities].map(([orderItemId, quantity]) => ({ orderItemId, quantity }));
    if (before.row.currencyCode === "BDT" && rng.chance(0.2)) change.add = [{ productId: "p_n", variantId: "v_n", quantity: rng.int(1, 2) }];
    const step = await stepOf(db, before.row.currencyCode);
    const onStep = (minor: number) => minor - (minor % step);
    if (rng.chance(0.15)) change.staffDiscountMinor = onStep(rng.int(0, 4_000));
    if (rng.chance(0.1)) change.delivery = { amountMinor: onStep(rng.int(0, 9_000)) };
    const said = JSON.stringify(change);
    const partsBefore = await partsOf(db, id);
    const { preview, result } = await editOrderItems(db, id, change);
    if (!result.changed) return `${said} changed nothing`;

    const after = await readEditableOrder(db, id);
    const mode = { pricesIncludeTax: after.row.pricesIncludeTax, priceIncrementMinor: step };
    const { money } = preview;
    expect([after.row.totalAmountMinor, after.row.balanceDueMinor, after.row.paidAmountMinor, after.row.paymentStatus, after.row.status], `${said}: the order is not its preview`)
        .toEqual([money.total.afterMinor, money.due.afterMinor, money.paid.afterMinor, preview.paymentStatus.after, result.status]);
    // What the preview worked out as if is what the rows say now.
    const now = await readOrderAsIf(db, after.row, after.row, asLines(after.lines.map((line) => ({ was: line, add: null, money: line.money, partsMinor: [], id: line.id }))));
    expect(now.toReturn.minor, `${said}: to give back`).toBe(money.giveBack.afterMinor);
    const { lines: linesWere, delivery } = preview;
    // What did not go back before it was decided on the order as it was.
    if (linesWere.some((line) => line.change !== "kept") || delivery.beforeMinor !== delivery.afterMinor) await desk.decidedAnew(id);
    expect(preview.lines.reduce((total, line) => total + line.total.afterMinor, 0), `${said}: the preview's lines`).toBe(after.lines.reduce((total, line) => total + lineCostMinor(line.money, mode), 0));

    const discountMoved = change.staffDiscountMinor !== undefined;
    for (const was of before.lines) {
        const is = after.lines.find((line) => line.id === was.id);
        expect(is?.money.quantity ?? 0, `${said}: ${was.id} below its floor`).toBeGreaterThanOrEqual(was.floor);
        if (!is) continue;
        expect(is.money.unitPriceMinor).toBe(was.money.unitPriceMinor);
        if (is.money.quantity === was.money.quantity && !discountMoved) expect(is.money, `${said}: ${was.id} was not touched`).toEqual(was.money);
        if (discountMoved) continue;
        // The units kept carry their share of the discount, to the store's price step.
        const share = was.money.discountMinor * is.money.quantity / was.money.quantity;
        if (is.money.quantity < was.money.quantity) expect(Math.abs(is.money.discountMinor - share), `${said}: ${was.id} kept ${is.money.discountMinor} of ${share}`).toBeLessThan(step);
        if (was.valuedUnits === 0) expect(is.money).toEqual(atItsRates(is.money, mode));
    }
    // What left each recorded discount and what stays are what it was.
    const partsAfter = await partsOf(db, id);
    const amount = (parts: DiscountPart[], part: DiscountPart) => parts.find((one) => one.sourceId === part.sourceId && one.orderItemId === part.orderItemId)?.amountMinor ?? 0;
    for (const part of partsBefore) expect(amount(partsAfter, part), `${said}: a recorded discount grew`).toBeLessThanOrEqual(part.amountMinor);
    return said;
}

/** `orders_` random orders, `steps` moves each. */
export async function assertOrderEditWalk(db: Database, { seed, count, steps }: { seed: number; count: number; steps: number }): Promise<Record<string, number>> {
    const done: Record<string, number> = {};
    // Every other seed sells to the poisha instead of in whole taka.
    if (seed % 2 === 0) await db.run(sql`UPDATE markets SET price_increment_minor = 1 WHERE price_increment_minor IS NOT NULL`);
    const step = await stepOf(db, "BDT");
    const desk = createRefundDesk(db);
    for (let index = 0; index < count; index += 1) {
        const rng = rngOf(seed * 1_000 + index);
        const id = `walk_${seed}_${index}`;
        const log: string[] = [];
        try {
            const spec = randomOrder(rng, step);
            await placeOrder(db, id, spec);
            const { depositMinor: agreed } = spec;
            const deposit = Boolean(agreed) && (await db.select().from(paymentPlans).where(eq(paymentPlans.orderId, id))).length > 0;
            // The provider of these cards also refunds.
            if (spec.paymentMethod === "stripe" && spec.currency!.code === "BDT") await writeOrderRow(db, id, db.update(orders).set({ paymentMethod: desk.provider }).where(eq(orders.id, id)));
            await assertBooks(db, id, "placed");
            for (let step = 0; step < steps; step += 1) {
                const [row] = await db.select().from(orders).where(eq(orders.id, id));
                const parts = await desk.attempts(id);
                const byCard = row!.paymentMethod === desk.provider;
                const ofStatus = (status: string) => parts.filter((part) => part.gateway === desk.provider && part.status === status);
                // An order a card paid is often paid again: what comes twice is what edits then put to use. A refund that is not over often ends next.
                const name = byCard && row!.paymentStatus === "paid" && rng.chance(0.3) ? "card"
                    : ofStatus("provider_processing").length > 0 && rng.chance(0.4) ? "settle"
                    : ofStatus("refunded").length > 0 && rng.chance(0.25) ? "turnBack"
                    : rng.pick(["edit", "edit", "edit", "edit", "pay", "card", "card", "refund", "refund", "gift", "giveBack", "cash", "send"] as const);
                const answer = rng.pick(["made", "processing", "refused"] as const);
                try {
                    let detail = "";
                    if (name === "edit") detail = await edit(db, desk, rng, id);
                    if (name === "pay") {
                        const amountMinor = rng.chance(0.6) ? row!.balanceDueMinor : rng.int(1, Math.max(1, row!.balanceDueMinor));
                        await recordOrderPayment(db, { orderId: id, amountMinor, via: "bank_transfer", reference: `TX-${id}-${step}`, recordedBy: "staff:x", requestKey: `pay-${id}-${step}`, allowOpenAttempt: true });
                        detail = String(amountMinor);
                    }
                    if (name === "card") {
                        // A card pays what is asked, or all of it over again: that goes back by itself, at once or later, as its provider answers.
                        if (!byCard) continue;
                        const [plan] = await db.select().from(paymentPlans).where(eq(paymentPlans.orderId, id));
                        const amountMinor = row!.balanceDueMinor === 0 ? row!.totalAmountMinor : plan?.status === "pending" ? plan.depositAmountMinor : row!.balanceDueMinor;
                        const { latePayment } = await desk.card(id, amountMinor, `${id}_${step}`);
                        if (latePayment) done.late = (done.late ?? 0) + 1;
                        if (latePayment && rng.chance(0.7)) await desk.late(id, latePayment.paymentId, answer);
                        detail = `${amountMinor}${latePayment ? ` late, ${answer}` : ""}`;
                    }
                    if (name === "settle" || name === "turnBack") {
                        const part = rng.pick(ofStatus(name === "settle" ? "provider_processing" : "refunded"));
                        const end = rng.pick(["made", "refused"] as const);
                        detail = `${part.amountMinor} ${name === "settle" ? end : ""}`;
                        if (name === "settle") await desk.settle(id, part.id, end);
                        else await desk.turnBack(id, part.id);
                    }
                    if (name === "refund") {
                        const { lines, row: { pricesIncludeTax } } = await readEditableOrder(db, id);
                        const line = rng.pick(lines);
                        const quantity = rng.int(1, line.money.quantity - line.refunded);
                        const amountMinor = refundLineValueMinor({ quantity: line.money.quantity, lineSubtotalMinor: lineCostMinor(line.money, { pricesIncludeTax }), refundedQuantity: line.refunded, loweredMinor: 0, loweredQuantity: 0 }, quantity, true);
                        detail = `${line.id}x${quantity} ${amountMinor} ${answer}`;
                        await desk.refund(id, { amountMinor, lines: [{ orderItemId: line.id, quantity }] }, answer);
                    }
                    if (name === "gift") {
                        const amountMinor = rng.int(1, Math.max(1, rng.chance(0.5) ? Math.min(2_000, row!.paidAmountMinor) : row!.paidAmountMinor));
                        detail = `${amountMinor} ${answer}`;
                        // Said to be a gift, or for nothing named; while something is due the latter asks a deposit's part again.
                        await desk.refund(id, { amountMinor, goodwill: row!.balanceDueMinor > 0 || rng.chance(0.6) }, answer, rng.pick(["made", "refused"] as const));
                    }
                    if (name === "giveBack") {
                        // Staff give back what they are shown: nothing is asked after it, and nobody owes more or less for it.
                        const shown = (await readMoneyToReturn(db, [id])).get(id)!.minor;
                        if (shown === 0) continue;
                        detail = String(shown);
                        await desk.refund(id, { amountMinor: shown, goodwill: true }, "made", "made", "made");
                        const [after] = await db.select().from(orders).where(eq(orders.id, id));
                        expect([(await readMoneyToReturn(db, [id])).get(id)!.minor, after!.balanceDueMinor], `${shown} given back`).toEqual([0, after!.paymentStatus === "refunded" ? 0 : row!.balanceDueMinor]);
                    }
                    if (name === "cash") {
                        // The customer pays at the door instead: whatever deposit was asked is dropped unless it was paid.
                        await processCodAction(db, id, { action: "start" });
                    }
                    if (name === "send") {
                        const { lines } = await readEditableOrder(db, id);
                        const line = rng.pick(lines);
                        const quantity = rng.int(1, line.money.quantity);
                        await recordOrderFulfilment(db, id, { requestKey: `send-${id}-${step}`, kind: "ship", lines: [{ itemId: line.id, quantity }], parcel: { courierName: "Rider" } } as never, { type: "admin", id: null });
                        detail = `${line.id}x${quantity}`;
                    }
                    log.push(`${name} ${detail}`);
                    done[name] = (done[name] ?? 0) + 1;
                } catch (error) {
                    if (!(error instanceof AppError)) throw error;
                    log.push(`${name} refused: ${error.message}`);
                    const reason = (error.details as { reason?: string } | undefined)?.reason;
                    if (reason) done[`refused ${reason}`] = (done[`refused ${reason}`] ?? 0) + 1;
                }
                await assertBooks(db, id, `after ${log.at(-1)}`);
                await assertWhatIsAsked(db, desk, id, `after ${log.at(-1)}`, deposit);
            }
        } catch (error) {
            throw new Error(`order ${index} of seed ${seed}:\n  ${log.join("\n  ")}\n${(error as Error).stack ?? String(error)}`);
        }
    }
    // Nothing is held for no order.
    const skus = await db.select({ id: productVariants.id, reserved: productVariants.reservedStock }).from(productVariants).where(inArray(productVariants.id, ["v_a", "v_b", "v_c", "v_n"]));
    const reserved = async (id: string, where?: SQL) => (await db.select({ n: sql<number>`COALESCE(SUM(${inventoryMovements.newReservedStock} - ${inventoryMovements.previousReservedStock}), 0)`.mapWith(Number) }).from(inventoryMovements).where(and(eq(inventoryMovements.variantId, id), where)))[0]!.n;
    for (const sku of skus) expect(sku.reserved, sku.id).toBe(await reserved(sku.id));
    return done;
}
