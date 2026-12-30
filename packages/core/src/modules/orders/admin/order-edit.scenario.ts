// Test-only: random orders, edited at random between payments, refunds and
// parcels, on SQLite (order-edit.walk.d1.test.ts) and PostgreSQL
// (order-edit.postgres-native.test.ts). Orders have codes, apps' and the
// staff's discounts, tax in or on top of prices, two rates, 0, 2 or 3 decimals,
// kits, deposits. After every step the lines add up to the total, what is owed
// and what came in are the ledger's, the stock held is what is left to send,
// and no line has fewer units than were sent or refunded; after every edit the
// order is what its preview said, kept units cost what they did, and exactly
// what the order holds beyond its total is to be given back.
import { and, eq, sql, type SQL } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import {
    codTracking, orderDiscountAllocations, orderEvents, orderItems, orderItemTaxSnapshots, orderPayments, orderRefunds, orders, orderTaxSnapshots, paymentPlans, productVariants, inventoryMovements,
} from "@scalius/database/schema";
import { cashIncrementMinor } from "@scalius/shared/currency-policy";
import { lineBundleProperty, readOrderLineBundle, serializeOrderLineProperties } from "@scalius/shared/line-properties";
import { orderShopAmounts } from "@scalius/shared/money-chain";
import { refundLineValueMinor } from "@scalius/shared/refund-line-value";
import { AppError } from "../../../errors";
import { editOrderItems, type OrderChangeInput } from "../../../testing/order-edit";
import { recordOrderFulfilment } from "../../fulfilment";
import { reserveStockBatch } from "../../inventory";
import { readStoreCurrency } from "../../markets";
import { discountPartsOf, discountPartStatements, unitsLeftSql, type DiscountPart } from "../../order-kernel";
import { BUILT_IN_PAYMENT_PROVIDERS, deriveOrderPaymentState, paymentLedgerTotalsSql, processPaymentConfirmed, processRefund, recordOrderPayment, refundLatePayment } from "../../payments";
import { isSetAside } from "../../payments/late-mark";
import { priceIncrementForCurrency } from "../../settings";
import type { TaxComponentSnapshot } from "../../tax";
import { atItsRates, lineCostMinor, type LineMoney } from "./changed-order-money";
import { readOrderAsIf } from "./order-as-if";
import { asLines } from "./order-edit-money";
import { readEditableOrder } from "./order-edit-read";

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
    const count = (rows: Array<{ variantId: string | null; n: number }>) => Object.fromEntries(rows.filter((one) => one.n !== 0).map((one) => [one.variantId, one.n]).sort());
    expect(count(holds.map((one) => ({ variantId: one.variantId, n: one.held }))), `${at}: held is what is left to send`).toEqual(count(left.map((one) => ({ variantId: one.variantId, n: one.units }))));
}

/**
 * What the order holds beyond its total, and money set aside for it: all of
 * that, and nothing else, is to be given back once an edit moved its money.
 * Less than a step of cash is settled once money went back by hand.
 */
async function toGiveBack(db: Database, id: string): Promise<number> {
    const [row] = await db.select().from(orders).where(eq(orders.id, id));
    const [ledger] = await db.select(paymentLedgerTotalsSql(id)).from(orders).where(eq(orders.id, id));
    const beyond = Math.min(row!.paidAmountMinor, ledger!.receivedMinor - ledger!.notForgivenMinor - row!.totalAmountMinor);
    const byHand = await db.select({ id: orderPayments.id }).from(orderPayments).where(and(eq(orderPayments.orderId, id), eq(orderPayments.paymentType, "refund"), eq(orderPayments.status, "refunded")));
    const aside = (await db.select().from(orderPayments).where(eq(orderPayments.orderId, id))).filter((payment) => payment.paymentType !== "refund" && isSetAside(payment.metadata));
    return (beyond > (byHand.length > 0 ? cashIncrementMinor(row!.currencyCode) - 1 : 0) ? beyond : 0) + aside.reduce((sum, payment) => sum + payment.amountMinor, 0);
}

async function edit(db: Database, rng: Rng, id: string): Promise<string> {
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
    if (linesWere.some((line) => line.change !== "kept") || delivery.beforeMinor !== delivery.afterMinor) expect(money.giveBack.afterMinor, `${said}: to give back is what is beyond the total`).toBe(await toGiveBack(db, id));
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
    for (let index = 0; index < count; index += 1) {
        const rng = rngOf(seed * 1_000 + index);
        const id = `walk_${seed}_${index}`;
        const log: string[] = [];
        try {
            await placeOrder(db, id, randomOrder(rng, step));
            await assertBooks(db, id, "placed");
            for (let step = 0; step < steps; step += 1) {
                const [row] = await db.select().from(orders).where(eq(orders.id, id));
                // An order a card paid is often paid again: what comes twice is what edits then put to use.
                const twice = row!.paymentMethod === "stripe" && row!.paymentStatus === "paid" && rng.chance(0.4);
                const name = twice ? "card" : rng.pick(["edit", "edit", "edit", "edit", "pay", "pay", "card", "refund", "refund", "try", "send"] as const);
                try {
                    let detail = "";
                    if (name === "edit") detail = await edit(db, rng, id);
                    if (name === "pay") {
                        const amountMinor = rng.chance(0.6) ? row!.balanceDueMinor : rng.int(1, Math.max(1, row!.balanceDueMinor));
                        await recordOrderPayment(db, { orderId: id, amountMinor, via: "bank_transfer", reference: `TX-${id}-${step}`, recordedBy: "staff:x", requestKey: `pay-${id}-${step}`, allowOpenAttempt: true });
                        detail = String(amountMinor);
                    }
                    if (name === "card") {
                        // A card pays what is asked, or all of it over again: then it goes back by itself, which no provider does here.
                        if (row!.paymentMethod !== "stripe") continue;
                        const [plan] = await db.select().from(paymentPlans).where(eq(paymentPlans.orderId, id));
                        const amountMinor = row!.balanceDueMinor === 0 ? row!.totalAmountMinor : plan?.status === "pending" ? plan.depositAmountMinor : row!.balanceDueMinor;
                        const { latePayment } = await processPaymentConfirmed(db, { orderId: id, provider: "stripe", amountMinor, currency: row!.currencyCode, providerRef: `pi_${id}_${step}`, secondaryRef: `ch_${id}_${step}` });
                        const late = latePayment && rng.chance(0.7) ? await refundLatePayment(db, { orderId: id, paymentId: latePayment.paymentId }, { encryptionKey: undefined, providers: BUILT_IN_PAYMENT_PROVIDERS }) : null;
                        detail = `${amountMinor} ${latePayment ? `late ${late?.status ?? "not sent yet"}` : ""}`;
                        if (latePayment) done.late = (done.late ?? 0) + 1;
                    }
                    if (name === "try") {
                        // A goodwill the card's provider refuses.
                        const cards = await db.select({ minor: orderPayments.amountMinor }).from(orderPayments).where(and(eq(orderPayments.orderId, id), eq(orderPayments.paymentMethod, "stripe"), eq(orderPayments.status, "succeeded")));
                        if (cards.length === 0) continue;
                        const amountMinor = rng.int(1, Math.max(1, Math.min(row!.paidAmountMinor, ...cards.map((card) => card.minor))));
                        const tried = async () => (await db.select({ id: orderRefunds.id }).from(orderRefunds).where(and(eq(orderRefunds.orderId, id), eq(orderRefunds.status, "failed")))).length;
                        const before = await tried();
                        await processRefund(db, { orderId: id, amountMinor, goodwill: true, gateway: "stripe", reason: "requested_by_customer", requestKey: `try-${id}-${step}` })
                            .catch(async (error: unknown) => { if (await tried() === before) throw error; });
                        expect(await tried(), "a refund nobody can send").toBe(before + 1);
                        detail = String(amountMinor);
                    }
                    if (name === "refund") {
                        const { lines, row: { pricesIncludeTax } } = await readEditableOrder(db, id);
                        const line = rng.pick(lines);
                        const quantity = rng.int(1, line.money.quantity - line.refunded);
                        const amountMinor = refundLineValueMinor({ quantity: line.money.quantity, lineSubtotalMinor: lineCostMinor(line.money, { pricesIncludeTax }), refundedQuantity: line.refunded, loweredMinor: 0, loweredQuantity: 0 }, quantity, true);
                        await processRefund(db, { orderId: id, amountMinor, lines: [{ orderItemId: line.id, quantity }], reason: "requested_by_customer", requestKey: `refund-${id}-${step}`, manualSettlementConfirmed: true });
                        detail = `${line.id}x${quantity} ${amountMinor}`;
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
            }
        } catch (error) {
            throw new Error(`order ${index} of seed ${seed}:\n  ${log.join("\n  ")}\n${(error as Error).stack ?? String(error)}`);
        }
    }
    // Nothing is held for no order.
    const skus = await db.select({ id: productVariants.id, reserved: productVariants.reservedStock }).from(productVariants);
    const reserved = async (id: string, where?: SQL) => (await db.select({ n: sql<number>`COALESCE(SUM(${inventoryMovements.newReservedStock} - ${inventoryMovements.previousReservedStock}), 0)`.mapWith(Number) }).from(inventoryMovements).where(and(eq(inventoryMovements.variantId, id), where)))[0]!.n;
    for (const sku of skus) expect(sku.reserved, sku.id).toBe(await reserved(sku.id));
    return done;
}
