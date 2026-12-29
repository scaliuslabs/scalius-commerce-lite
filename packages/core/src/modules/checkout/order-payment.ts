// What an order owes now, and which methods can pay it: the one rule the cart
// check, the quote, the order and the start of a payment share, so nothing a
// buyer was offered is refused later. Everything here is in the order's own
// currency (its market's), whatever page the buyer came from.
import { getDecimalPlaces } from "@scalius/shared/currency";
import type { NoPaymentMethod, NoPaymentMethodReason, OrderDue } from "@scalius/shared/checkout-payment";
import { toMinor } from "@scalius/shared/money";
import { paymentMethodFits } from "@scalius/shared/fulfilment";
import { BUILT_IN_PAYMENT_PROVIDERS, COD_PAYMENT_METHOD, gatewayAmountLimits, type PaymentProviders } from "../payments";
import { isCheckoutGatewayUsableForFlow } from "./flow";
import type { CheckoutPricedMethod } from "./pricing";

/** The store's checkout settings that decide how an order is paid. */
export interface CheckoutPaymentFlow {
    checkoutMode: string | null | undefined;
    partialPaymentEnabled: boolean;
    /** The advance, a decimal amount of the shop currency. */
    partialPaymentAmount: number;
}

/**
 * The settings for one order. An advance is an amount of the shop currency
 * whose rest is cash at the door, so an order in another currency, or handed
 * over where nobody collects cash, takes none and is paid in full.
 */
export function orderPaymentFlow<T extends Pick<CheckoutPaymentFlow, "partialPaymentEnabled">>(
    settings: T,
    order: {
        currencyCode: string;
        shopCurrencyCode: string;
        /** Where it is handed over (`paymentCountryOf`); null: not known yet. */
        paymentCountryCode: string | null;
    },
): T {
    const takesAdvance = order.currencyCode === order.shopCurrencyCode
        && BUILT_IN_PAYMENT_PROVIDERS.countryIssue(COD_PAYMENT_METHOD, order.paymentCountryCode) === null;
    return settings.partialPaymentEnabled && !takesAdvance ? { ...settings, partialPaymentEnabled: false } : settings;
}

/** The store's advance on an order that can take one, in its currency; 0 when none is asked. */
function orderAdvanceMinor(input: { flow: Pick<CheckoutPaymentFlow, "partialPaymentEnabled" | "partialPaymentAmount">; currencyCode: string; cashFits: boolean }): number {
    const amount = Number(input.flow.partialPaymentAmount);
    return input.flow.partialPaymentEnabled && input.cashFits && Number.isFinite(amount) && amount > 0
        ? toMinor(amount, getDecimalPlaces(input.currencyCode))
        : 0;
}

/** The method an order is priced for (`cart.paymentMethod`): its kind and the advance it takes. Null: not chosen, or a method nobody provides. */
export function pricedPaymentMethod(
    method: string | null | undefined,
    order: { flow: Pick<CheckoutPaymentFlow, "partialPaymentEnabled" | "partialPaymentAmount">; currencyCode: string; cashFits: boolean },
    providers: Pick<PaymentProviders, "paymentKind" | "isDeferred"> = BUILT_IN_PAYMENT_PROVIDERS,
): CheckoutPricedMethod | null {
    const kind = method ? providers.paymentKind(method) : null;
    if (!method || !kind) return null;
    return { id: method, kind, advanceMinor: kind !== "online" || providers.isDeferred(method) ? null : orderAdvanceMinor(order) };
}

/**
 * What the order owes now and what is paid after it. The rest of the store's
 * advance is cash, so it is asked only where cash fits every line
 * (`allowsCashOnDelivery`): an order with a download or a gift card is paid in
 * full online and delivers them at once. An app's deposit (`checkout.deposit`)
 * comes before the advance: its rest stays owed on the order, so it needs no
 * cash, no country and no delivery. With gift cards neither is taken, and an
 * order at or below what is asked is paid in full. An order an app asked a
 * deposit of is `prepaid` in every one of these cases.
 */
export function orderDue(input: {
    /** The order's own (`orderPaymentFlow`). */
    flow: Pick<CheckoutPaymentFlow, "partialPaymentEnabled" | "partialPaymentAmount">;
    currencyCode: string;
    totalMinor: number;
    giftCardMinor?: number;
    cashFits: boolean;
    /** What the apps ask now (`resolveAppDeposit`), up to all of it; null or absent: they ask nothing. */
    appDepositMinor?: number | null;
}): OrderDue {
    const giftCardMinor = input.giftCardMinor ?? 0;
    const appDepositMinor = input.appDepositMinor ?? null;
    const prepaid = appDepositMinor === null ? {} : { prepaid: true as const };
    if (giftCardMinor > 0) return { type: "balance", nowMinor: input.totalMinor - giftCardMinor, onDeliveryMinor: 0, laterMinor: 0, ...prepaid };
    if (appDepositMinor !== null) {
        const laterMinor = Math.max(0, input.totalMinor - appDepositMinor);
        return { type: laterMinor > 0 ? "deposit" : "full", nowMinor: input.totalMinor - laterMinor, onDeliveryMinor: 0, laterMinor, ...prepaid };
    }
    const advanceMinor = orderAdvanceMinor(input);
    return advanceMinor > 0 && advanceMinor < input.totalMinor
        ? { type: "deposit", nowMinor: advanceMinor, onDeliveryMinor: input.totalMinor - advanceMinor, laterMinor: 0 }
        : { type: "full", nowMinor: input.totalMinor, onDeliveryMinor: 0, laterMinor: 0 };
}

/**
 * An app's deposit as some method can take it: a part no online method takes
 * (Stripe charges no less than 0.50 USD) would leave the buyer nothing to pay
 * with now, or a rest nobody can pay online later. When one of them takes the
 * whole order instead, all of it is due now. The quote and the order ask this
 * of the same enabled methods.
 */
export function payableDue(due: OrderDue, enabledMethods: readonly string[], facts: Omit<OrderPaymentFacts, "due" | "deferredOffered">, providers: MethodProviders = BUILT_IN_PAYMENT_PROVIDERS): OrderDue {
    if (due.laterMinor === 0) return due;
    const online = enabledMethods.filter((method) => providers.get(method) && !providers.isDeferred(method));
    const taken = (asked: OrderDue) => online.some((method) => methodRefusal(method, { ...facts, due: asked }, providers) === null);
    const whole: OrderDue = { ...due, type: "full", nowMinor: due.nowMinor + due.laterMinor, laterMinor: 0 };
    return !taken(due) && taken(whole) ? whole : due;
}

export interface OrderPaymentFacts {
    /** The order's own (`orderPaymentFlow`). */
    flow: CheckoutPaymentFlow;
    currencyCode: string;
    /** Cash fits every line (`allowsCashOnDelivery`). */
    cashFits: boolean;
    /** Where the order is handed over (`paymentCountryOf`); null: not known yet, no country filter. */
    paymentCountryCode: string | null;
    /** A pickup, or nothing to deliver: that country is the store's own, and a refusal says so. */
    handedOverAtStore?: boolean;
    /** The deferred methods this buyer may be offered (eligible or app-gated); absent: none. */
    deferredOffered?: ReadonlySet<string>;
    /** Null while the total is not known (the cart, before delivery): amounts are not judged. */
    due: OrderDue | null;
}

type MethodProviders = Pick<PaymentProviders, "chargeIssue" | "countryIssue" | "currencyIssue" | "get" | "isDeferred" | "label" | "paymentKind">;

export interface MethodRefusal {
    reason: NoPaymentMethodReason;
    message: string;
}

/**
 * Why this method can't pay the order, or null when it can. A deferred method
 * (net terms, an app's invoice) reaches only the buyer `deferredOffered`
 * names, never a guest, and takes no deposit; cash pays only where every line
 * is handed over in person, in the countries it serves, and never beside an
 * advance or a deposit, which are paid now.
 */
export function methodRefusal(
    method: string,
    facts: OrderPaymentFacts,
    providers: MethodProviders = BUILT_IN_PAYMENT_PROVIDERS,
): MethodRefusal | null {
    const label = () => providers.label(method);
    const deferred = providers.isDeferred(method);
    if (!isCheckoutGatewayUsableForFlow({ ...facts.flow, gatewayId: method })) {
        return { reason: "store", message: `${label()} is not available for the current checkout settings.` };
    }
    if (facts.due?.prepaid && providers.paymentKind(method) === "cash_on_delivery") {
        return { reason: "store", message: "This order is paid now, not at the door. Choose an online payment method." };
    }
    const currencyIssue = providers.currencyIssue(method, facts.currencyCode);
    if (currencyIssue) return { reason: "currency", message: currencyIssue };
    if (!paymentMethodFits(providers.paymentKind(method), facts.cashFits)) {
        return { reason: "lines", message: "Cash on delivery isn't available for this order. Choose an online payment method." };
    }
    const countryIssue = providers.countryIssue(method, facts.paymentCountryCode, facts.handedOverAtStore ? "store" : "delivery");
    if (countryIssue) return { reason: "country", message: countryIssue };
    if (deferred) {
        return facts.deferredOffered?.has(method) ? null : { reason: "buyer", message: `${label()} isn't open to this buyer.` };
    }
    if (!facts.due) return null;
    // Cash collects all of it at the door; a gateway charges what is due now.
    const chargeMinor = providers.get(method) ? facts.due.nowMinor : facts.due.nowMinor + facts.due.onDeliveryMinor;
    // The rest of a deposit is an online payment of its own: not one too small for the method.
    const gateway = facts.due.laterMinor > 0 ? providers.get(method) : undefined;
    const smallest = gateway ? gatewayAmountLimits(gateway, facts.currencyCode)?.minMinor ?? 0 : 0;
    const chargeIssue = providers.chargeIssue(method, chargeMinor, facts.currencyCode)
        ?? (gateway && facts.due.laterMinor < smallest ? providers.chargeIssue(method, facts.due.laterMinor, facts.currencyCode) : null);
    return chargeIssue ? { reason: "amount", message: chargeIssue } : null;
}

/** What the buyer can change first: the items, then the delivery country, then what is in the cart. */
const REASON_ORDER: readonly NoPaymentMethodReason[] = ["amount", "currency", "country", "lines", "buyer", "store"];

/** The enabled methods that can pay the order, in the merchant's order; with none, why. */
export function payableMethods(
    enabledMethods: readonly string[],
    facts: OrderPaymentFacts,
    providers: MethodProviders = BUILT_IN_PAYMENT_PROVIDERS,
): { methods: string[]; none: NoPaymentMethod | null } {
    const refusals = enabledMethods.map((method) => ({ method, refusal: methodRefusal(method, facts, providers) }));
    const methods = refusals.flatMap(({ method, refusal }) => refusal ? [] : [method]);
    return { methods, none: methods.length > 0 ? null : noPaymentMethod(refusals, facts, providers) };
}

function noPaymentMethod(
    refusals: ReadonlyArray<{ method: string; refusal: MethodRefusal | null }>,
    facts: OrderPaymentFacts,
    providers: MethodProviders,
): NoPaymentMethod {
    const reason = REASON_ORDER.find((each) => refusals.some(({ refusal }) => refusal?.reason === each)) ?? "store";
    const limits = reason !== "amount" ? [] : refusals.flatMap(({ method, refusal }) => {
        const gateway = refusal?.reason === "amount" ? providers.get(method) : undefined;
        const limit = gateway ? gatewayAmountLimits(gateway, facts.currencyCode) : null;
        return limit ? [limit] : [];
    });
    return {
        reason,
        atLeastMinor: limits.length > 0 ? Math.min(...limits.map((limit) => limit.minMinor)) : null,
        atMostMinor: limits.length > 0 ? Math.max(...limits.map((limit) => limit.maxMinor)) : null,
    };
}
