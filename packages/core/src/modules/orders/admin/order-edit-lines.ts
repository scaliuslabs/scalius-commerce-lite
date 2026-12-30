// The items an edit adds to a placed order, and the tax of an order an app
// taxes. New items cost today's price and are taxed at today's rates where the
// order is taxed; what the order already holds keeps the rates it froze.
import type { Database } from "@scalius/database/client";
import type { orders } from "@scalius/database/schema";
import { isAutoFulfillmentType } from "@scalius/shared/fulfilment";
import { readCheckoutAttributes } from "@scalius/shared/plugins/buyer-ui";
import type { AppObjectCommit, ManualOrderAppFunctions, ManualOrderAppLine } from "@scalius/shared/checkout-app-facts";
import type { AppProviders } from "../../../integrations/provider-port";
import { ConflictError, ValidationError } from "../../../errors";
import { orderLineBuyerText } from "../../order-kernel";
import { assertChannelSellsProducts } from "../../sales-channels";
import { buildStorefrontTaxAllocationLineId, calculateStorefrontTaxQuote, SYSTEM_TAX_PROVIDER_ID, type TaxComponentSnapshot, type TaxQuote } from "../../tax";
import type { readStoreCurrency } from "../../markets";
import type { OrderEditInput } from "../validation";
import { lineGrossMinor, type LineMoney, type OrderPriceMode } from "./changed-order-money";
import type { AddedLine, PlannedLine, PlannedOrder } from "./order-edit-plan";
import type { EditableOrder } from "./order-edit-read";
import { requestRow, resolveManualOrderLines, type PreparedManualOrderLine } from "./quote";

type OrderRow = typeof orders.$inferSelect;

export interface OrderEditServices {
    /** The apps' checkout functions on a staff order (channel "admin"): their choices on a line, and their rules. */
    apps?: ManualOrderAppFunctions;
    /** The request's app providers (an app tax provider). */
    appProviders?: AppProviders;
}

/** The order's one delivery method: what a physical line added to it becomes. */
const deliveryKindOf = (order: OrderRow) => order.shippingMethodKind ?? (order.requiresShipping ? "delivery" as const : null);

/** Where the order was taxed (`order_tax_snapshots.address_source`), from its own address. */
function taxedAt(order: OrderRow, source: "shipping" | "billing" | "origin" | null) {
    if (source === "billing") {
        return { addressSource: "billing" as const, destination: { city: null, zone: null, area: null, countryCode: order.billingCountryCode, adminArea: order.billingAdminArea, postalCode: order.billingPostalCode } };
    }
    return {
        destination: source === "origin" || !order.requiresShipping ? { city: null, zone: null, area: null } : {
            city: order.city, zone: order.zone, area: order.area, cityName: order.cityName, zoneName: order.zoneName, areaName: order.areaName,
            countryCode: order.shippingCountryCode, adminArea: order.shippingAdminArea, postalCode: order.shippingPostalCode,
        },
    };
}

function quoteTaxOf(db: Database, order: EditableOrder, input: Omit<Parameters<typeof calculateStorefrontTaxQuote>[1], "destination" | "addressSource" | "customer" | "currency">, mode: OrderPriceMode, services: OrderEditServices): Promise<TaxQuote> {
    const { row, tax } = order;
    return calculateStorefrontTaxQuote(db, {
        ...taxedAt(row, tax!.snapshot.addressSource),
        ...input,
        // The same items again at a later version are another calculation: the one before was voided when they left.
        pricedFor: `${row.id}:v${row.version}`,
        currency: { code: row.currencyCode, decimalPlaces: row.currencyDecimalPlaces, priceIncrementMinor: mode.priceIncrementMinor },
        // The exemption the order was priced with, whatever the customer's is now.
        customer: row.customerId ? { id: row.customerId, exemption: tax!.snapshot.taxExempt ? { exemptionId: tax!.snapshot.taxExemptionId } : null } : null,
    } as Parameters<typeof calculateStorefrontTaxQuote>[1], undefined, { apps: services.appProviders });
}

const taxChanged = (what: string) => new ConflictError(`${what} Create a new order for more items, or refund what the customer doesn't want.`, { reason: "tax_changed" });

/** The new items an edit asks for, and how the order's prices read with them: an order without any tax takes the mode of the first that has one. */
export async function resolveAddedLines(db: Database, order: EditableOrder, input: Pick<OrderEditInput, "add">, store: Awaited<ReturnType<typeof readStoreCurrency>>, mode: OrderPriceMode, services: OrderEditServices): Promise<{ added: AddedLine[]; mode: OrderPriceMode; taxLabel: string | null }> {
    const asked = input.add ?? [];
    if (asked.length === 0) return { added: [], mode, taxLabel: null };
    const { row } = order;
    if (row.currencyCode !== store.code) {
        throw new ValidationError(`This order is in ${row.currencyCode}. Its items keep their prices; add other items in a new order.`, { reason: "foreign_currency" });
    }
    await assertChannelSellsProducts(db, row.salesChannelId, asked.map((item) => item.productId));
    // Cash is collected at a door a download never reaches: a cash order, or the rest of a deposit in cash, takes none.
    const cashAtDoor = row.paymentMethod === "cod" || (order.plan?.status === "deposit_paid" && order.plan.rest !== "later");
    const { trackedItems, allocationLineIds } = await resolveManualOrderLines(db, {
        items: asked.map((item) => ({ ...item, variantId: item.variantId ?? null })),
        shippingCountryCode: row.shippingCountryCode, city: row.city, zone: row.zone, area: row.area,
        shippingAdminArea: row.shippingAdminArea, shippingPostalCode: row.shippingPostalCode,
        billingCountryCode: row.billingCountryCode, billingAdminArea: row.billingAdminArea, billingPostalCode: row.billingPostalCode,
        paymentMethod: cashAtDoor ? "cod" : "manual",
    }, { fixedDeliveryMethodKind: deliveryKindOf(row), presence: row.presence, ...(order.past ? { placedAt: row.createdAt } : {}), choices: services.apps, takenBundleIds: order.lines.flatMap((line) => line.kit?.id ?? line.bundle?.id ?? []) });
    if (order.past && trackedItems.some((item) => isAutoFulfillmentType(item.fulfillmentType))) {
        throw new ValidationError("A past order can't hold a download or a gift card: it would be handed over today.");
    }
    // An app taxes the order as a whole: its lines are asked together (`taxedByItsApp`).
    const byApp = order.tax!.snapshot.providerId !== SYSTEM_TAX_PROVIDER_ID;
    const quote = byApp ? null : await quoteTaxOf(db, order, { lines: taxLinesOf(trackedItems, allocationLineIds), shippingMinor: 0 }, mode, services);
    const taxed = quote !== null && quote.taxMinor > 0;
    if (taxed && quote.jurisdiction.providerId !== SYSTEM_TAX_PROVIDER_ID) throw taxChanged("This store's tax is worked out by another service than this order's was, so new items can't join it.");
    const adopts = taxed && quote.pricesIncludeTax !== mode.pricesIncludeTax;
    if (adopts && row.taxAmountMinor > 0) {
        throw taxChanged(quote.pricesIncludeTax ? "Prices include tax now, and this order's don't, so new items can't join it." : "Prices don't include tax now, and this order's do, so new items can't join it.");
    }
    return {
        added: trackedItems.map((item, index) => addedLine(item, quote, index, order.past)),
        mode: adopts ? { ...mode, pricesIncludeTax: quote.pricesIncludeTax } : mode,
        taxLabel: adopts ? quote.displayLabel : null,
    };
}

const taxLinesOf = (items: readonly PreparedManualOrderLine[], lineIds: readonly string[]) => items.map((item, index) => ({
    lineId: lineIds[index]!, productId: item.productId, variantId: item.variantId, unitPriceMinor: item.unitPriceMinor, quantity: item.quantity, taxClassId: item.taxClassId,
    // A gift card is money, not a taxed sale.
    ...(item.isGiftCard ? { taxExempt: true } : {}),
}));

function addedLine(item: PreparedManualOrderLine, quote: TaxQuote | null, position: number, past: boolean): AddedLine {
    const taxed = quote?.lines[position];
    return {
        row: {
            productId: item.productId, variantId: item.variantId, productName: item.productName, variantLabel: item.variantLabel,
            buyerText: orderLineBuyerText(item, item.words, item.bundle ? { title: item.bundle.title, buyerTitle: item.kitBuyerTitle ?? null } : { title: "", buyerTitle: null }),
            productImageMediaId: item.productImageMediaId, inventoryTracked: item.inventoryTracked && !past, fulfillmentType: item.fulfillmentType,
            propertiesPriceMinor: item.propertiesPriceMinor, baseUnitPriceMinor: item.baseUnitPriceMinor,
            // Its SKU's warranty as it is sold today, read by the write itself.
            warrantyRevisionId: null,
        },
        entries: item.properties,
        money: { quantity: item.quantity, unitPriceMinor: item.unitPriceMinor, discountMinor: 0, taxMinor: taxed?.taxMinor ?? 0, components: taxed?.components ?? [] },
        tax: { classId: taxed?.taxClassId ?? item.taxClassId, className: taxed?.taxClassName ?? null, regionId: taxed?.taxRegionId ?? null, countryCode: quote?.jurisdiction.countryCode ?? null },
        moreOf: null,
        index: requestRow(item, position),
    };
}

const sameRates = (left: readonly TaxComponentSnapshot[], right: readonly TaxComponentSnapshot[]) =>
    JSON.stringify(left.map((one) => [one.rateId, one.rateBps])) === JSON.stringify(right.map((one) => [one.rateId, one.rateBps]));
const sameTax = (left: readonly TaxComponentSnapshot[], right: readonly TaxComponentSnapshot[]) =>
    sameRates(left, right) && left.every((one, index) => one.amountMinor === right[index]!.amountMinor);

/**
 * The planned order taxed by the app that taxed it: one new calculation of the
 * whole order, which the write files in place of the old one
 * (`changedTaxDocumentStatements`). What the edit did not touch must come out
 * as it was, and what it did at the same rates; an app that answers otherwise
 * now would change what the buyer agreed to, so the edit is refused.
 */
export async function taxedByItsApp(db: Database, order: EditableOrder, planned: PlannedOrder, mode: OrderPriceMode, services: OrderEditServices): Promise<{ planned: PlannedOrder; calculationId: string; chargeTaxes: Array<{ appId: string; key: string; taxMinor: number; components: TaxComponentSnapshot[] }> }> {
    const { snapshot, rates } = order.tax!;
    const staying = planned.lines.filter((line) => line.money);
    const rowOf = (line: PlannedLine) => line.was?.row ?? line.add!.row;
    const ids = staying.map((line, index) => buildStorefrontTaxAllocationLineId(index, rowOf(line).variantId ?? ""));
    const quote = await quoteTaxOf(db, order, {
        lines: staying.map((line, index) => ({
            lineId: ids[index]!, productId: rowOf(line).productId, variantId: rowOf(line).variantId!, unitPriceMinor: line.money!.unitPriceMinor, quantity: line.money!.quantity,
            taxClassId: (line.was ?? line.add!).tax.classId, ...(rowOf(line).fulfillmentType === "gift_card" ? { taxExempt: true } : {}),
        })),
        shippingMinor: planned.shipping.amountMinor,
        charges: order.charges.map((charge) => ({ appId: charge.appId, key: charge.key, title: charge.title, amountMinor: charge.amountMinor, taxable: Boolean(charge.taxable) })),
        promotionDiscountAllocation: { lines: staying.map((line, index) => ({ lineId: ids[index]!, amountMinor: line.money!.discountMinor })), shippingMinor: planned.shipping.discountMinor },
    }, mode, services);
    const { calculationId, providerId } = quote.jurisdiction;
    const moved = taxChanged("The tax service answers otherwise for this order than when it was placed, so its items can't change.");
    if (!calculationId || providerId !== snapshot.providerId || quote.pricesIncludeTax !== mode.pricesIncludeTax) throw moved;
    const taxOf = new Map(quote.lines.map((line) => [line.lineId, line]));
    const lines = planned.lines.map((line) => {
        if (!line.money) return line;
        const now = taxOf.get(ids[staying.indexOf(line)]!)!;
        const agreed = line.was?.money ?? (line.add!.moreOf ? line.add!.money : null);
        const untouched = line.was !== null && line.money === line.was.money;
        if (agreed && !(untouched ? sameTax(now.components, agreed.components) : sameRates(now.components, agreed.components))) throw moved;
        const money: LineMoney = untouched ? line.money : { ...line.money, taxMinor: now.taxMinor, components: now.components };
        return { ...line, money, ...(line.add ? { add: { ...line.add, money, tax: { ...line.add.tax, className: now.taxClassName, regionId: now.taxRegionId, countryCode: quote.jurisdiction.countryCode } } } : {}) };
    });
    const shippingWas = rates.shipping?.components ?? [];
    const shippingKept = planned.shipping.amountMinor === order.row.shippingAmountMinor;
    // A delivery nobody pays for any more (the last item that ships went) has no rate to compare.
    if (shippingKept ? !sameTax(quote.shipping.components, shippingWas) : planned.shipping.amountMinor > 0 && !sameRates(quote.shipping.components, shippingWas)) throw moved;
    const chargeTaxes = (quote.charges ?? []).map(({ appId, key, taxMinor, components }) => ({ appId, key, taxMinor, components }));
    if (chargeTaxes.some((charge) => !sameTax(charge.components, rates.charges?.find((frozen) => frozen.appId === charge.appId && frozen.key === charge.key)?.components ?? []))) throw moved;
    const taxOfLines = (list: readonly PlannedLine[]) => list.reduce((sum, line) => sum + (line.money?.taxMinor ?? 0), 0);
    return {
        calculationId, chargeTaxes,
        planned: {
            ...planned, lines,
            shipping: { ...planned.shipping, taxMinor: quote.shipping.taxMinor, components: quote.shipping.components },
            amounts: { ...planned.amounts, taxAmountMinor: planned.amounts.taxAmountMinor + taxOfLines(lines) - taxOfLines(planned.lines) + quote.shipping.taxMinor - planned.shipping.taxMinor },
        },
    };
}

/**
 * The apps' rules on the units an edit adds, as on a staff order that holds
 * them alone, told which order they join (`cart.addedTo`): the writes to
 * commit with the edit, or the apps' refusal.
 */
export async function appsAllowAddedUnits(order: EditableOrder, planned: PlannedOrder, mode: OrderPriceMode, services: OrderEditServices): Promise<readonly AppObjectCommit[]> {
    if (!services.apps?.checkAdded) return [];
    const { row } = order;
    const more = planned.lines.flatMap((line): Array<{ of: Omit<ManualOrderAppLine, "lineId">; index: number | null; moreOf: string | null }> => {
        const units = (line.money?.quantity ?? 0) - (line.was?.money.quantity ?? 0);
        const { variantId, productId, productName, variantLabel, fulfillmentType } = line.was?.row ?? line.add!.row;
        if (units <= 0 || !variantId) return [];
        return [{ index: line.add?.index ?? null, moreOf: line.was?.id ?? line.add!.moreOf, of: { productId, variantId, productName: productName ?? "", variantLabel, quantity: units, unitPriceMinor: line.money!.unitPriceMinor, isGiftCard: fulfillmentType === "gift_card", properties: (line.was ?? line.add!).entries } }];
    });
    if (more.length === 0) return [];
    const { checkAdded } = services.apps;
    return checkAdded({
        ...(row.channel === "app" || row.channel === "pos" ? { channel: row.channel } : {}),
        salesChannelId: row.salesChannelId,
        currency: { code: row.currencyCode, decimalPlaces: row.currencyDecimalPlaces, priceIncrementMinor: mode.priceIncrementMinor },
        lines: more.map(({ of }, index) => ({ ...of, lineId: buildStorefrontTaxAllocationLineId(index, of.variantId) })),
        requiresShipping: planned.requiresShipping,
        shippingCountryCode: row.shippingCountryCode,
        marketCountry: row.shippingMethodKind === "pickup" ? null : row.shippingCountryCode ?? row.billingCountryCode,
        locationNames: { cityName: row.cityName, zoneName: row.zoneName },
        attributes: readCheckoutAttributes(row.attributes),
    }, { orderId: row.id, itemsMinor: order.lines.reduce((sum, line) => sum + lineGrossMinor(line.money), 0) }).catch((error: unknown) => {
        const details = error instanceof ValidationError ? error.details as { ruleErrors?: ReadonlyArray<{ index: number | null }> } | undefined : undefined;
        if (!details?.ruleErrors) throw error;
        // Each error by the place its line has in what was asked: `index` in `add`, or the line there is more of.
        const ruleErrors = details.ruleErrors.map((one) => ({ ...one, index: one.index === null ? null : more[one.index]!.index, orderItemId: one.index === null ? null : more[one.index]!.moreOf }));
        throw new ValidationError((error as ValidationError).message, { ...details, ruleErrors });
    });
}
