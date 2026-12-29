// src/modules/checkout/config.ts
// Assembles the public checkout configuration from DB + gateway registry.

import type { Database } from "@scalius/database/client";
import { giftCards, pluginInstallations, pluginRegistrations, promotionCodes, promotions, promotionUsage } from "@scalius/database/schema";
import { sql, type SQL } from "drizzle-orm";
import { deps } from "../../cache-deps";
import {
    getDecimalPlaces,
    normalizeSupportedCurrencyCode,
} from "@scalius/shared/currency";
import type { CustomerIdentitySettings } from "@scalius/shared/customer-auth-policy";
import { currencySymbol } from "@scalius/shared/money-format";
import { isReady } from "@scalius/shared/readiness";
import { orderPaymentFlow } from "./order-payment";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import type { AppProviders } from "../../integrations/provider-port";
import {
  BUILT_IN_PAYMENT_PROVIDERS,
  COD_LABEL,
  COD_PAYMENT_METHOD,
  type GatewaySettings,
  NET_TERMS_LABEL,
  NET_TERMS_PAYMENT_METHOD,
  getPaymentGatewaySettingsSnapshot,
  type PaymentProvidersSource,
  publicAmountLimits,
} from "../payments";
import { isCheckoutGatewayUsableForFlow } from "./flow";
import {
    CHECKOUT_READINESS_PUBLIC_UNAVAILABLE_MESSAGE,
    type CheckoutReadiness,
} from "@scalius/shared/checkout-readiness";
import { getCheckoutReadinessAlongside } from "./readiness";
import { getOfferedCustomerIdentity } from "../customers";
import {
  acceptedCustomerCountries,
  checkoutDocument,
  currencyDocument,
  customerAuthDocument,
  customerCountriesDocument,
  marketingConsentDocument,
  paymentMethodsDocument,
  stripeDocument,
  selectDocumentsWithSellingCountries,
} from "../settings";
import type { SettingsDocumentRow } from "../../settings-store";
import { readPresenceMarketWithDocuments, type PresenceMarket } from "../markets";
import { NotFoundError } from "../../errors";
import { applyTranslation, readTranslationChains, translationScope } from "../translations";

export interface CheckoutConfig {
    /** The methods that pay in this page's currency (its cart may still go to another market). */
    gateways: Array<Record<string, unknown>>;
    /** Every method the store takes, in any currency: a quote's `allowedPaymentMethods` names the ones that pay its order. */
    storeGateways: Array<Record<string, unknown>>;
    activeDefaultMethod?: string;
    guestCheckoutEnabled: boolean;
    /** Customer accounts settings; `channels` lists only chosen channels that can send now. */
    customerIdentity: CustomerIdentitySettings;
    checkoutMode: string;
    partialPaymentEnabled: boolean;
    partialPaymentAmount: number;
    /** Settings → Checkout: every order asks for a full billing address (Shopify's option). */
    requireFullBillingAddress: boolean;
    /** Settings → Checkout: the buyer ticks "I agree to the terms" before the order is placed (the commit refuses without it). */
    requireTermsAcceptance: boolean;
    /**
     * The phone countries checkout accepts: the merchant's customer-country
     * policy united with every country an active market sells to
     * (`acceptedPhoneCountryPolicy`). An empty list accepts every country.
     */
    allowedCountries: string[];
    allowedCountriesMode: "include" | "exclude";
    currency: {
        code: string;
        symbol: string;
        decimalPlaces: number;
    };
    checkoutReadiness: CheckoutReadiness;
    unavailable: boolean;
    unavailableMessage?: string;
    /**
     * The marketing consent checkbox (Customers & marketing): shown unchecked,
     * never required, with the merchant's label per language. `channels`
     * says which channels a tick subscribes (those the order has a contact for).
     */
    marketingConsent: {
        enabled: boolean;
        channels: Array<"email" | "sms" | "whatsapp">;
        label: { en: string; bn: string };
    };
    /** The market of the requested presence (MARKETS-DESIGN D4); absent when none was asked for. */
    market?: PresenceMarket;
    /**
     * Whether the store holds a live gift card (active, unexpired, with a
     * balance, in the shop's or a market's currency). A store that lists no gateway
     * (every enabled method is the built-in cash or the invoice) offers a guest
     * cash alone or nothing: a live card is their other way to pay. Read only
     * there; false on any other store.
     */
    giftCardsLive: boolean;
    /**
     * Whether a buyer could use some discount code now, in any market: a code
     * of the store's that is on, within its discount's dates and not used up,
     * or one of an active app (an app that gives discounts may give out codes
     * the store does not know). A code for some customers only counts.
     */
    discountCodesLive: boolean;
}

/**
 * Until when a live gift card exists (active, a balance above zero, not
 * expired, in a currency of the store): null when none does, 0 when one never
 * expires, else the latest expiry among the live cards, the instant the answer
 * turns false with no write. Both probes walk only the live cards' partial
 * index (`gift_cards_live_idx`, 0228), one currency at a time. The currencies
 * come from the markets the settings statement already read, so a store
 * without a live card reads no row here. The `gc` key follows a card's issue,
 * removal, status, expiry and balance reaching or leaving zero, and a currency
 * a market starts or stops selling in. A card pays in any market's page (`giftCardUsability`);
 * its rate's freshness is left to the step that accepts the code.
 */
function giftCardsLiveUntilSql(nowSeconds: number, currencyCodes: readonly string[]): SQL<number | null> {
    // CROSS JOIN keeps the currencies first: the other way round SQLite reads every active card.
    const live = sql`${currencyCodes.length === 1
        ? sql`${giftCards} AS card WHERE card.currency_code = ${currencyCodes[0]}`
        : sql`json_each(${JSON.stringify(currencyCodes)}) AS store_currency CROSS JOIN ${giftCards} AS card WHERE card.currency_code = CAST(store_currency.value AS TEXT)`
    } AND card.status = 'active' AND card.balance_minor > 0`;
    return sql<number | null>`CASE WHEN EXISTS (SELECT 1 FROM ${live} AND card.expires_at IS NULL) THEN 0
        ELSE (SELECT MAX(card.expires_at) FROM ${live} AND card.expires_at > ${nowSeconds}) END`;
}

/**
 * Until when some discount code can be used, `giftCardsLiveUntilSql`'s way:
 * 0 with no end known (one never ends, or an active app gives discounts),
 * else the latest end among the codes on now. When none is, the negated next
 * start, the instant the answer turns true with no write; null when none is
 * planned. The codes on now are sought from the last end backwards
 * (`promotions_automatic_live_idx`), the next one by its start
 * (`promotions_evaluation_idx`), so ended discounts are never walked. `promo:*`
 * follows every edit of a discount and the use that spends a code (0310),
 * `plg:*` the active apps. Only the evaluator says what a code gives a cart.
 */
function discountCodesLiveUntilSql(nowSeconds: number): SQL<number | null> {
    // A discount given by code, turned on, with a code that is on and uses and budget left.
    const usable = sql`${promotions} AS promo WHERE promo.method = 'code' AND promo.status = 'active' AND promo.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM ${promotionCodes} AS own_code WHERE own_code.promotion_id = promo.id AND own_code.is_active = 1)
        AND (promo.max_redemptions IS NULL OR promo.max_redemptions >
            coalesce((SELECT sum(used.uses) FROM ${promotionUsage} AS used WHERE used.promotion_id = promo.id), 0))
        AND (promo.max_discount_spend_minor IS NULL OR promo.max_discount_spend_minor >
            coalesce((SELECT used.discount_minor FROM ${promotionUsage} AS used WHERE used.promotion_id = promo.id AND used.currency_code = promo.budget_currency_code), 0))`;
    const started = sql`(promo.starts_at IS NULL OR promo.starts_at <= ${nowSeconds})`;
    return sql<number | null>`CASE
        WHEN EXISTS (SELECT 1 FROM ${usable} AND ${started} AND promo.ends_at IS NULL) THEN 0
        WHEN EXISTS (SELECT 1 FROM ${pluginRegistrations} AS app_function JOIN ${pluginInstallations} AS app ON app.plugin_id = app_function.plugin_id
            WHERE app_function.kind = 'function' AND app_function.name = 'checkout.discounts' AND app.status = 'active') THEN 0
        ELSE coalesce(
            (SELECT promo.ends_at FROM ${usable} AND ${started} AND promo.ends_at > ${nowSeconds} ORDER BY promo.ends_at DESC LIMIT 1),
            (SELECT -promo.starts_at FROM ${usable} AND promo.starts_at > ${nowSeconds} ORDER BY promo.starts_at LIMIT 1)) END`;
}

function liveUntilOf(value: unknown): number | null {
    return value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
}

/**
 * Every method the merchant enabled is the built-in cash method or the
 * invoice (no saved methods: cash alone, the default). The only stores whose
 * pages read gift card liveness: some buyer is left with cash alone or with
 * nothing (a guest is never offered the invoice), and a gift card is their
 * other way to pay. Elsewhere a gateway anyone can use is listed, and nothing
 * reads or depends on whether a card is live.
 */
async function enablesNoGateway(rows: readonly SettingsDocumentRow[]): Promise<boolean> {
    const read = await paymentMethodsDocument.fromRows(rows);
    if (read.invalid) return false;
    const enabled = read.value.enabledMethods ?? [COD_PAYMENT_METHOD];
    return enabled.length > 0 && enabled.every((method) => method === COD_PAYMENT_METHOD || method === NET_TERMS_PAYMENT_METHOD);
}

/**
 * Assemble the full checkout configuration for the storefront.
 * Reads site settings, currency, allowed countries, and resolves enabled payment gateways.
 */
export async function getCheckoutConfig(
    db: Database,
    encryptionKey?: string,
    runtimeEnv?: Record<string, unknown>,
    /**
     * The request's gateways (built-in and active app providers), asked for
     * only when the merchant enabled an app's method; built-in ones alone by default.
     */
    paymentProviders?: PaymentProvidersSource,
    /** The app providers a saved SMS or email choice may name (customer sign-in channels). */
    appProviders?: AppProviders,
    /**
     * The page's presence (`''` is the root). Its market is read in the same
     * statement as the settings documents (the market row joined with them).
     */
    presence?: string,
): Promise<CheckoutConfig> {
    const documents = [
        checkoutDocument,
        currencyDocument,
        customerAuthDocument,
        customerCountriesDocument,
        marketingConsentDocument,
        // Payment readiness uses this same request snapshot, without a third read wave.
        paymentMethodsDocument,
        stripeDocument,
    ];
    let rows: SettingsDocumentRow[];
    let sellingCountries: string[];
    let marketCurrencies: string[];
    let market: PresenceMarket | undefined;
    if (presence === undefined) {
        ({ rows, sellingCountries, marketCurrencies } = await selectDocumentsWithSellingCountries(db, documents));
    } else {
        const read = await readPresenceMarketWithDocuments(db, presence, documents);
        // No active market holds the presence: a 404, and nothing else is read.
        if (!read.market) throw new NotFoundError("Market not found");
        rows = read.documentRows;
        sellingCountries = read.sellingCountries;
        marketCurrencies = read.marketCurrencies;
        market = read.market;
    }
    const [checkout, currency, customerAuth, merchantCountries, marketing] = await Promise.all([
        checkoutDocument.fromRows(rows).then((result) => result.value),
        currencyDocument.fromRows(rows).then((result) => result.value),
        customerAuthDocument.fromRows(rows).then((result) => result.value),
        customerCountriesDocument.fromRows(rows).then((result) => result.value),
        marketingConsentDocument.fromRows(rows).then((result) => result.value),
    ]);
    // What the storefront's phone field and sign-in dialog apply: the merchant's
    // policy and the countries the markets sell to, as one list.
    const allowedCountriesConfig = acceptedCustomerCountries(merchantCountries, sellingCountries);
    const marketingConsent = {
        enabled: marketing.checkout.enabled,
        channels: [...marketing.checkout.channels],
        label: { ...marketing.checkout.label },
    };

    // A presence of a market in its own currency checks out in it
    // (MARKETS-DESIGN step 6): its symbol and places, only the methods that
    // charge it, and no advance (a deposit is a shop-currency amount).
    const foreignCurrency = market?.currencyCode && market.currencyCode !== currency.currencyCode
        ? market.currencyCode
        : null;
    const localCurrencyCode = foreignCurrency ?? currency.currencyCode;
    const localCurrencySymbol = foreignCurrency ? currencySymbol(foreignCurrency) : currency.currencySymbol;
    const currencyDecimalPlaces = getDecimalPlaces(localCurrencyCode);
    const { checkoutMode, partialPaymentAmount } = checkout;
    const { partialPaymentEnabled } = orderPaymentFlow(checkout, { currencyCode: localCurrencyCode, shopCurrencyCode: currency.currencyCode, paymentCountryCode: null });
    // Whether a discount code works now rides the same statement on every store.
    // Gift card liveness, only on a store whose every method is cash or the
    // invoice (the one case a page uses it): read beside readiness, in the wave
    // it already waits for, and declared (`gc`) only there. A store with a gateway
    // neither reads nor depends on it, so a gift card sale there invalidates no page.
    const noGateway = await enablesNoGateway(rows);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const [customerIdentity, { readiness: checkoutReadiness, alongside: live }] = await Promise.all([
        getOfferedCustomerIdentity(db, customerAuth, { encryptionKey, runtimeEnv, appProviders }),
        // This projection has no cart. Physical carts validate their chosen
        // option and destination in delivery preflight, for both quote and order.
        // The live codes and gift cards ride its shipping statement: no D1 call of their own.
        getCheckoutReadinessAlongside(db, { encryptionKey, runtimeEnv, appProviders, requireDeliverySetup: false }, {
            discountCodes: discountCodesLiveUntilSql(nowSeconds),
            ...(noGateway ? { giftCards: giftCardsLiveUntilSql(nowSeconds, [...new Set([currency.currencyCode, ...marketCurrencies])]) } : {}),
        }),
    ]);
    deps.anyPromotion();
    deps.anyPlugin();
    const codesUntil = liveUntilOf(live.discountCodes);
    const discountCodesLive = codesUntil !== null && codesUntil >= 0;
    // The last code's end and the next one's start pass with no write either.
    if (codesUntil) deps.validUntil(Math.abs(codesUntil) * 1000);
    const liveUntil = liveUntilOf(live.giftCards);
    if (noGateway) deps.giftCardsLive();
    const giftCardsLive = liveUntil !== null;
    // The last live card's expiry passes with no write: the answer is never served at or after it.
    if (liveUntil !== null && liveUntil > 0) deps.validUntil(liveUntil * 1000);

    if (!isReady(checkoutReadiness)) {
        return {
            gateways: [],
            storeGateways: [],
            guestCheckoutEnabled: checkout.guestCheckoutEnabled,
            customerIdentity,
            checkoutMode,
            partialPaymentEnabled,
            partialPaymentAmount,
            requireFullBillingAddress: checkout.requireFullBillingAddress,
            requireTermsAcceptance: checkout.requireTermsAcceptance,
            allowedCountries: allowedCountriesConfig.allowedCountries,
            allowedCountriesMode: allowedCountriesConfig.allowedCountriesMode,
            currency: {
                code: localCurrencyCode,
                symbol: localCurrencySymbol,
                decimalPlaces: currencyDecimalPlaces,
            },
            checkoutReadiness,
            unavailable: true,
            unavailableMessage: CHECKOUT_READINESS_PUBLIC_UNAVAILABLE_MESSAGE,
            marketingConsent,
            ...(market === undefined ? {} : { market }),
            giftCardsLive,
            discountCodesLive,
        };
    }

    const gatewaySnapshot = await getPaymentGatewaySettingsSnapshot(db, encryptionKey, paymentProviders, rows);
    const activePaymentMethods = gatewaySnapshot.activePaymentMethods;
    const providers = gatewaySnapshot.providers ?? BUILT_IN_PAYMENT_PROVIDERS;
    const savedGatewaySettings = gatewaySnapshot.settings as unknown as Record<string, GatewaySettings | null | undefined>;
    // The merchant's saved order is both the allowlist and the buyer-visible
    // presentation order. Each method must still be ready right now.
    // `gateways` can pay in this page's currency; `storeGateways` is every method
    // the store takes: an order is in its delivery country's currency, and its
    // quote names the methods that pay it (`allowedPaymentMethods`).
    const gateways: Array<Record<string, unknown>> = [];
    const storeGateways: Array<Record<string, unknown>> = [];
    const paysIn = (methodId: string, currencyCode: string) => providers.currencyIssue(methodId, currencyCode) === null
        && isCheckoutGatewayUsableForFlow({ ...orderPaymentFlow(checkout, { currencyCode, shopCurrencyCode: currency.currencyCode, paymentCountryCode: null }), gatewayId: methodId });
    for (const methodId of activePaymentMethods.enabledMethods) {
        // The checkout mode holds in every currency; the advance only in the shop's.
        if (!isCheckoutGatewayUsableForFlow({ checkoutMode, partialPaymentAmount, partialPaymentEnabled: false, gatewayId: methodId })) continue;
        const add = (gateway: Record<string, unknown>, amountLimits?: ReturnType<typeof publicAmountLimits>) => {
            storeGateways.push(gateway);
            if (paysIn(methodId, localCurrencyCode)) gateways.push({ ...gateway, currencies: [localCurrencyCode], ...(amountLimits ? { amountLimits } : {}) });
        };
        // A method that serves only some shipping countries says which:
        // checkout hides it for a delivery elsewhere (cash on delivery: BD).
        const countries = providers.countries(methodId);
        const served = countries === "any" ? {} : { countries: [...countries] };
        if (methodId === COD_PAYMENT_METHOD) {
            add({ id: methodId, name: COD_LABEL, flow: "cod", paymentKind: "cash_on_delivery", ...served });
            continue;
        }
        // The invoice is listed with its terms; a buyer's quote says whether
        // it reaches them (signed-in and eligible only, payment-terms.ts).
        if (methodId === NET_TERMS_PAYMENT_METHOD) {
            add({
                id: methodId,
                name: NET_TERMS_LABEL,
                flow: "deferred",
                paymentKind: "invoice",
                dueInDays: activePaymentMethods.netTerms.dueInDays,
            });
            continue;
        }
        const gateway = providers.get(methodId);
        // Built-in settings come with the snapshot; an active app method's gateway loads its own.
        const settings = savedGatewaySettings[methodId] ?? (gateway && isQualifiedProviderId(methodId)
            ? await gateway.loadSettings(db, encryptionKey)
            : null);
        if (!gateway || !settings || !gateway.readiness(settings).usable) continue;
        add({
            id: gateway.id,
            name: gateway.checkoutName,
            ...gateway.buyer,
            flow: gateway.flow,
            paymentKind: providers.paymentKind(gateway.id) ?? "online",
            ...(gateway.flow === "deferred" && gateway.dueInDays ? { dueInDays: gateway.dueInDays } : {}),
            ...served,
            ...gateway.publicConfig?.(settings),
        }, publicAmountLimits(gateway, localCurrencyCode));
    }

    // A presence's payment method names in its language (MARKETS-DESIGN D9):
    // one more statement there, none at the root.
    const translation = translationScope(presence);
    if (translation) {
        const chains = await readTranslationChains(db, translation, "payment_method", storeGateways.map((gateway) => String(gateway.id)));
        for (const list of [gateways, storeGateways]) for (const [index, gateway] of list.entries()) {
            const translated = applyTranslation(gateway, chains.get(String(gateway.id)) ?? [], { name: "name" });
            // The merchant's own name for the method stands before the app's words for it.
            list[index] = translated.name === gateway.name ? translated : { ...translated, words: undefined };
        }
    }

    // A page nothing pays for is still open while the shop's own orders can be paid: its cart may go there.
    const unavailable = gateways.length === 0 && !storeGateways.some((gateway) => paysIn(String(gateway.id), currency.currencyCode));
    const activeDefaultMethod = gateways.some((gateway) => gateway.id === activePaymentMethods.defaultMethod)
        ? activePaymentMethods.defaultMethod
        : undefined;

    return {
        gateways,
        storeGateways,
        activeDefaultMethod,
        guestCheckoutEnabled: checkout.guestCheckoutEnabled,
        customerIdentity,
        checkoutMode,
        partialPaymentEnabled,
        partialPaymentAmount,
        requireFullBillingAddress: checkout.requireFullBillingAddress,
        requireTermsAcceptance: checkout.requireTermsAcceptance,
        allowedCountries: allowedCountriesConfig.allowedCountries,
        allowedCountriesMode: allowedCountriesConfig.allowedCountriesMode,
        currency: {
            code: localCurrencyCode,
            symbol: localCurrencySymbol,
            decimalPlaces: currencyDecimalPlaces,
        },
        checkoutReadiness,
        unavailable,
        unavailableMessage: unavailable
            ? "Checkout is temporarily unavailable while the merchant finishes payment setup."
            : undefined,
        marketingConsent,
        ...(market === undefined ? {} : { market }),
        giftCardsLive,
        discountCodesLive,
    };
}
