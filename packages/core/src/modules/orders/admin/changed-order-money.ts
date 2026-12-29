// What a changed order comes to: pure, from what the order froze when it was
// placed. An items edit and a moved delivery charge both end in
// `changedOrderMoney`, so a placed order has one way to get new totals.
//
// Units kept keep their price, their share of every discount and their tax
// rates; units taken off take the rest of their line with them, so a line's
// two parts always add up to what it was. Units added cost what the buyer
// agreed to for that item and carry no part of an old discount.
import { orderShopAmounts } from "@scalius/shared/money-chain";
import { allocateCappedMinor } from "@scalius/shared/money-allocation";
import type { orders } from "@scalius/database/schema";
import { BUILT_IN_PAYMENT_PROVIDERS, deriveOrderPaymentState, type PaymentLedgerTotals } from "../../payments";
import { orderChargesMinor } from "../../order-kernel";
import { allocateMinorAmount, taxAtFrozenRates, type TaxComponentSnapshot } from "../../tax";

/** How an order's prices are read: its own mode, and the step its currency's amounts are rounded to. */
export interface OrderPriceMode {
    pricesIncludeTax: boolean;
    priceIncrementMinor: number;
}

/** A line's money, in minor units of the order's currency. */
export interface LineMoney {
    quantity: number;
    unitPriceMinor: number;
    discountMinor: number;
    taxMinor: number;
    components: TaxComponentSnapshot[];
}

export const lineGrossMinor = (line: Pick<LineMoney, "quantity" | "unitPriceMinor">) => line.unitPriceMinor * line.quantity;

/** What the rates apply to, as an order line keeps it: nothing for a line no rate applies to. */
export const lineTaxableMinor = (line: LineMoney, { pricesIncludeTax }: Pick<OrderPriceMode, "pricesIncludeTax">) =>
    line.components.length === 0 ? 0 : lineGrossMinor(line) - line.discountMinor - (pricesIncludeTax ? line.taxMinor : 0);

/** What the line costs the buyer: its price less its discount, with its tax where prices exclude it. */
export const lineCostMinor = (line: LineMoney, { pricesIncludeTax }: Pick<OrderPriceMode, "pricesIncludeTax">) =>
    lineGrossMinor(line) - line.discountMinor + (pricesIncludeTax ? 0 : line.taxMinor);

/** The line taxed at its own rates for the price it now has. */
export function atItsRates(line: Omit<LineMoney, "taxMinor">, mode: OrderPriceMode): LineMoney {
    const tax = taxAtFrozenRates(lineGrossMinor(line) - line.discountMinor, line.components, mode.pricesIncludeTax, mode.priceIncrementMinor);
    return { ...line, taxMinor: tax.taxMinor, components: tax.components };
}

/** The first `units` of a line's `quantity` are worth this much of its `costMinor`, as every refund and return counts them (refund-line-value.ts). */
const worthOf = (costMinor: number, quantity: number, units: number) => Number(BigInt(costMinor) * BigInt(units) / BigInt(quantity));
/** The same share rounded up, and to the nearest price step. */
const worthUp = (costMinor: number, quantity: number, units: number) => costMinor - worthOf(costMinor, quantity, quantity - units);
const worthOnStep = (costMinor: number, quantity: number, units: number, step: number) => {
    const whole = 2n * BigInt(quantity) * BigInt(step);
    return Number((2n * BigInt(costMinor) * BigInt(units) + whole / 2n) / whole) * step;
};

const unique = (amounts: readonly number[]) => [...new Set(amounts)];

/**
 * The line with fewer units. Its discount is split by units, in whole price
 * steps where the line is on them, and its tax is worked out at its own rates.
 *
 * `valuedUnits`: units a refund or a return already put a value on. They keep
 * it: of the ways to round the split, the first that leaves every one of them
 * worth what it was; none doing so (two or more such units of a line that
 * does not divide), the one that is nearest and values none higher.
 */
export function keepUnits(line: LineMoney, quantity: number, mode: OrderPriceMode, valuedUnits = 0): LineMoney {
    if (quantity === line.quantity) return line;
    if (quantity < 1 || quantity > line.quantity) throw new RangeError("A line keeps one of its units at least, and at most all.");
    const step = mode.priceIncrementMinor;
    const onStep = line.discountMinor % step === 0 && line.unitPriceMinor % step === 0;
    const discounts = unique([
        ...(onStep ? [worthOnStep(line.discountMinor, line.quantity, quantity, step)] : []),
        worthOf(line.discountMinor, line.quantity, quantity), worthUp(line.discountMinor, line.quantity, quantity),
    ]);
    const ways = discounts.flatMap((discountMinor) => {
        const own = atItsRates({ quantity, unitPriceMinor: line.unitPriceMinor, discountMinor, components: line.components }, mode);
        if (valuedUnits === 0 || line.components.length === 0 || mode.pricesIncludeTax) return [own];
        return unique([own.taxMinor, worthOf(line.taxMinor, line.quantity, quantity), worthUp(line.taxMinor, line.quantity, quantity)])
            .map((taxMinor) => taxMinor === own.taxMinor ? own : { ...own, taxMinor, components: splitTax(line, taxMinor) });
    });
    if (valuedUnits === 0) return ways[0]!;
    const was = lineCostMinor(line, mode);
    const judged = ways.map((way) => {
        const now = lineCostMinor(way, mode);
        const moved = Array.from({ length: Math.min(valuedUnits, quantity) }, (_, index) =>
            worthOf(now, quantity, index + 1) - worthOf(was, line.quantity, index + 1));
        return { way, over: Math.max(0, ...moved), off: moved.reduce((sum, one) => sum + Math.abs(one), 0) };
    });
    return judged.reduce((best, next) => next.over < best.over || (next.over === best.over && next.off < best.off) ? next : best).way;
}

/** A part of the line's tax, by rate as the whole is. */
function splitTax(line: LineMoney, taxMinor: number): TaxComponentSnapshot[] {
    const parts = allocateCappedMinor(taxMinor, line.components.map((component) => component.amountMinor), 1);
    return line.components.map((component, index) => ({ ...component, amountMinor: parts[index]! }));
}

/** More of an item at the price the buyer agreed to: no old discount reaches it, and its line's rates tax it. */
export const unitsAtPrice = (line: LineMoney, quantity: number, mode: OrderPriceMode): LineMoney =>
    atItsRates({ quantity, unitPriceMinor: line.unitPriceMinor, discountMinor: 0, components: line.components }, mode);

/** The staff's discount spread over the lines by what each costs before it, in whole price steps, as a staff order's is. */
export function spreadStaffDiscount(amountMinor: number, lines: ReadonlyArray<{ key: string; roomMinor: number }>, priceIncrementMinor: number): Map<string, number> {
    return allocateMinorAmount(amountMinor, lines.map((line) => ({ key: line.key, weightMinor: line.roomMinor })), priceIncrementMinor);
}

type OrderRow = typeof orders.$inferSelect;
/** The order's money as it is: what `changedOrderMoney` starts from. */
export type OrderMoneyRow = Pick<OrderRow, "currencyCode" | "currencyDecimalPlaces" | "shopCurrency" | "fxRate" | "subtotalAmountMinor" | "shippingAmountMinor" | "discountAmountMinor"
    | "taxAmountMinor" | "totalAmountMinor" | "pricesIncludeTax" | "paymentTermsDays" | "paymentMethod" | "balanceDueMinor">;

/** What a change moves: each left out stays. */
export interface MovedAmounts {
    subtotalAmountMinor?: number;
    shippingAmountMinor?: number;
    discountAmountMinor?: number;
    taxAmountMinor?: number;
    /** Only where the order holds no tax yet, so its lines read the same either way. */
    pricesIncludeTax?: boolean;
}

/** An order's money columns after a change, and what they mean. */
export interface ChangedOrderMoney {
    columns: Required<MovedAmounts> & {
        totalAmountMinor: number;
        paidAmountMinor: number;
        balanceDueMinor: number;
        disputedMinor: number;
        paymentStatus: OrderRow["paymentStatus"];
    } & ReturnType<typeof orderShopAmounts>;
    /** What is then due can't be paid in the currency's cash, and what is due now can (cash on delivery only). */
    cashIssue: boolean;
}

/** The order's totals, its shop totals and its payment state once these amounts moved. App charges keep theirs. */
export function changedOrderMoney(order: OrderMoneyRow, moved: MovedAmounts, ledger: PaymentLedgerTotals): ChangedOrderMoney {
    const amounts = {
        subtotalAmountMinor: moved.subtotalAmountMinor ?? order.subtotalAmountMinor,
        shippingAmountMinor: moved.shippingAmountMinor ?? order.shippingAmountMinor,
        discountAmountMinor: moved.discountAmountMinor ?? order.discountAmountMinor,
        taxAmountMinor: moved.taxAmountMinor ?? order.taxAmountMinor,
    };
    const pricesIncludeTax = moved.pricesIncludeTax ?? order.pricesIncludeTax;
    const totalAmountMinor = amounts.subtotalAmountMinor + amounts.shippingAmountMinor - amounts.discountAmountMinor + orderChargesMinor(order)
        + (pricesIncludeTax ? 0 : amounts.taxAmountMinor);
    const { paidAmountMinor, balanceDueMinor, disputedMinor, paymentStatus } = deriveOrderPaymentState({ totalAmountMinor, deferred: order.paymentTermsDays !== null, ledger });
    const uncollectable = (dueMinor: number) => BUILT_IN_PAYMENT_PROVIDERS.amountIssue("cod", dueMinor, order.currencyCode) !== null;
    return {
        columns: {
            ...amounts, pricesIncludeTax, totalAmountMinor, paidAmountMinor, balanceDueMinor, disputedMinor, paymentStatus,
            // The shop totals follow, at the rate the order was placed with.
            ...orderShopAmounts({ currencyCode: order.currencyCode, ...amounts, totalAmountMinor }, order),
        },
        cashIssue: order.paymentMethod === "cod" && balanceDueMinor > 0 && uncollectable(balanceDueMinor) && !uncollectable(order.balanceDueMinor),
    };
}
