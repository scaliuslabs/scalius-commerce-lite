// Checkout readiness vocabulary, shared by the API (customers' sign-in
// readiness, checkout's delivery readiness) and every reader of the
// `/settings/checkout-readiness` contract: the stable issue codes, their
// merchant copy and the typed extras the dashboard lights rows with.

import { readinessIssue, type Readiness, type ReadinessIssue } from "./readiness";

/**
 * Checkout readiness speaks the one shared vocabulary (`status` + `issues`)
 * and adds the typed extras the dashboard uses to light up individual rows.
 */
export interface CheckoutDeliveryReadiness extends Readiness {
    hasActiveShippingMethod: boolean;
    hasActiveDeliveryHierarchy: boolean;
}

export interface CheckoutReadiness extends CheckoutDeliveryReadiness {
    customerSignInRequired: boolean;
    hasUsableCustomerSignIn: boolean;
}

export interface CustomerSignInReadiness extends Readiness {
    customerSignInRequired: boolean;
    hasUsableCustomerSignIn: boolean;
}

/** Stable issue codes. Consumers match on these, never on merchant copy. */
export const CHECKOUT_READINESS_CODES = {
    shipping: "missing_active_shipping_method",
    deliveryLocation: "missing_active_delivery_location",
    customerSignIn: "unusable_customer_sign_in",
    /** An app function the store approved as blocking is failing: checkout refuses every order that needs it. */
    appFunctionFailing: "app_function_failing",
    /** An app's cart rule refused every recent checkout by its answer. */
    appRefusingCheckout: "app_refusing_checkout",
    /** A market's exchange rate app has given no new rate for half a day or more. */
    marketRateOld: "market_rate_old",
    /** Buyers of an active market live in a country no delivery rate serves. */
    countryUndelivered: "market_country_undelivered",
} as const;

export const CHECKOUT_READINESS_SHIPPING_ISSUE: ReadinessIssue = readinessIssue(
    CHECKOUT_READINESS_CODES.shipping,
    "No active shipping method is configured. Physical carts need an applicable delivery or pickup option.",
);
export const CHECKOUT_READINESS_LOCATION_ISSUE: ReadinessIssue = readinessIssue(
    CHECKOUT_READINESS_CODES.deliveryLocation,
    "Bangladesh address selection has no active city with an active thana. Configure these places for deliveries in Bangladesh.",
);
export const CHECKOUT_READINESS_CUSTOMER_SIGN_IN_ISSUE: ReadinessIssue = readinessIssue(
    CHECKOUT_READINESS_CODES.customerSignIn,
    "Configure a usable customer sign-in verification channel before requiring customer accounts at checkout.",
);

export const CHECKOUT_READINESS_PUBLIC_UNAVAILABLE_MESSAGE =
    "Checkout is temporarily unavailable while the merchant finishes checkout setup.";

/** An app keeping checkout from taking orders (`listRefusingFunctions`), as checkout readiness reports it. */
export function checkoutReadinessAppIssue(app: {
    name: string;
    point: string;
    /** ISO time it began. */
    since: string;
    reason: string | null;
    failing: boolean;
    /** How it fails, in the platform's words (`FUNCTION_FAILURES`): the app's own error text never reaches readiness. */
    failure?: string | null;
}): ReadinessIssue {
    const how: Record<string, string> = {
        threw: "it throws an error",
        timed_out: "it does not answer in time",
        invalid_answer: "its answer is not valid",
        call_refused: "the store refuses a read it needs",
        could_not_run: "it cannot run",
    };
    return app.failing
        ? readinessIssue(
            CHECKOUT_READINESS_CODES.appFunctionFailing,
            `Checkout is refusing orders because the app ${app.name}'s ${app.point} is failing${app.failure && how[app.failure] ? ` (${how[app.failure]})` : ""}, since ${app.since}.`,
            `Update ${app.name}, or on its page in Apps let checkout continue when it fails, or pause the app.`,
        )
        : readinessIssue(
            CHECKOUT_READINESS_CODES.appRefusingCheckout,
            `The app ${app.name} has refused every checkout since ${app.since}.${app.reason ? ` Its latest answer to buyers: ${app.reason}` : ""}`,
            `Change ${app.name}'s settings, or pause the app.`,
        );
}

/** A market whose exchange rate grows too old to sell at (`listOldAppRates`), as checkout readiness reports it. */
export function checkoutReadinessOldRateIssue({ market, app, asOf, stopped }: { market: string; app: string; asOf: string | null; stopped: boolean }): ReadinessIssue {
    const since = asOf ? `since ${asOf}` : "yet";
    return readinessIssue(
        CHECKOUT_READINESS_CODES.marketRateOld,
        `${stopped ? `Buyers in ${market} can't order` : `Buyers in ${market} soon can't order`}: ${app} has given no new exchange rate ${since}, and a rate older than a day is not used.`,
        `Check ${app}, or type a rate yourself for this market (set its exchange rate source to manual).`,
    );
}

/** A country a market sells to that no delivery charge serves. */
export interface UndeliveredCountry {
    countryCode: string;
    marketId: string;
    market: string;
    /** Its market is active: buyers there cannot order what is delivered. */
    live: boolean;
}

/** The live ones as checkout readiness reports them, one issue for each market. */
export function checkoutReadinessUndeliveredIssues(countries: readonly UndeliveredCountry[]): ReadinessIssue[] {
    const markets = new Map<string, UndeliveredCountry[]>();
    for (const country of countries) if (country.live) markets.set(country.marketId, [...(markets.get(country.marketId) ?? []), country]);
    return [...markets.values()].map((unserved) => readinessIssue(
        CHECKOUT_READINESS_CODES.countryUndelivered,
        `The market ${unserved[0]!.market} sells to ${unserved.map(({ countryCode }) => countryCode).join(", ")}, where no delivery charge is set: buyers there can't order anything that is delivered.`,
        "Add a delivery zone with a charge for it in Settings, Shipping, or take the country out of the market.",
    ));
}
