import { ONLINE_STORE_CHANNEL_ID } from "@scalius/shared/sales-channels";
import type { Database } from "@scalius/database/client";
import {
    CHECKOUT_FENCE_PRODUCT_PREFIX,
    CHECKOUT_FENCE_SETTINGS_PREFIX,
    CHECKOUT_FENCE_STORE_SCOPES,
    checkoutFences,
} from "@scalius/database/schema";
import { sql } from "drizzle-orm";
import { ValidationError } from "@scalius/core/errors";
import {
  type AppPaymentUsability,
  type GatewaySettingsStoredRow,
  type PaymentMethodsConfig,
  resolveActivePaymentMethodsFromRows,
} from "../payments";
import {
  acceptedCustomerCountries,
  checkoutDocument,
  currencyDocument,
  type CurrencySettings,
  customerAuthDocument,
  type CustomerCountries,
  customerCountriesDocument,
  firebaseAccountStored,
  firebaseDocument,
  metaConversionsDocument,
  paymentMethodsDocument,
  stripeDocument,
} from "../settings";
import type { CheckoutContactFieldSettings } from "./contact-fields";
import type { AppLineInputs } from "@scalius/shared/line-properties";
import { selectSettingsDocuments } from "../../settings-store";
import { notificationsDocument } from "../notifications";
import {
  type ProductBundleRow,
  type ProductMediaProjectionRow,
  resolveProductMediaProjectionRows,
  selectActiveProductBundleRows,
  selectCheckoutProductMediaProjectionRows,
} from "../products";
import {
    cartItemsWithKitComponents,
    resolveStorefrontCartLines,
    selectStorefrontCartProductRows,
    selectStorefrontCartVariantRows,
    type StorefrontCartProductRow,
    type StorefrontCartValidationItem,
    type StorefrontCartValidationResult,
    type StorefrontCartVariantRow,
} from "./cart-validation";
import {
    resolveStorefrontDeliveryPreflightWithRates,
    type StorefrontDeliveryPreflightResult,
} from "./prepare";
import {
  type ActiveDeliveryLocationRow,
  type DeliveryRateRow,
  type CalculatedRateOptions,
  normalizeDeliveryDestination,
  selectActiveDeliveryLocationRowsByIds,
  selectDeliveryRateRowsByIds,
} from "../delivery";
import { createStorefrontTaxAuthorityReadPlan, type StorefrontTaxAuthoritySnapshot } from "../tax";
import { resolveCheckoutPriceScope, type CheckoutMarketAuthority } from "../price-lists";
import type { AppLinePricer } from "./app-line-prices";
import { presentTransformedCart, type CartTransformer } from "./cart-transform";
import { orderBuyerRead, translateCartRows } from "../products";
import {
  ga4MeasurementDocument,
  ga4ServerEnabled,
  tiktokEventsDocument,
  tiktokServerEnabled,
  trackingConsentDocument,
  TRACKING_SETTINGS_DOCUMENTS,
} from "../../integrations/tracking/settings";
import type { TrackingConsentSettings } from "@scalius/shared/tracking-consent";
import { backupPriceIncrementSql, sellingCountriesFromSql, sellingCountriesSql, storeCurrencyOf } from "../markets";

/** Settings documents every checkout snapshot reads in its first statement. */
const CHECKOUT_SETTINGS_DOCUMENTS = [
    currencyDocument,
    customerAuthDocument,
    customerCountriesDocument,
    notificationsDocument,
    metaConversionsDocument,
    paymentMethodsDocument,
    stripeDocument,
    // Tracking consent, GA4 Measurement Protocol and TikTok Events API (audit spec S4).
    ...TRACKING_SETTINGS_DOCUMENTS,
    // Whether the staff push can have a Firebase device; a store that never set it up has no row here.
    firebaseDocument,
];

/**
 * The server analytics destinations (Meta CAPI, GA4, TikTok) and Firebase: read
 * with the rest, but not fenced. An order's claims are decided at its read, and each
 * sender re-reads its settings before it sends, so a destination switched on
 * during a checkout starts with the next order and one switched off sends
 * nothing; saving them never sends a buyer back to the cart.
 */
const CHECKOUT_UNFENCED_DOCUMENTS: ReadonlySet<{ key: string }> = new Set([
    metaConversionsDocument,
    ga4MeasurementDocument,
    tiktokEventsDocument,
    firebaseDocument,
]);

/** The settings documents whose change can move a quote, a payment, a contact rule, consent or a buyer message. */
const CHECKOUT_FENCED_SETTINGS_SCOPES = [...CHECKOUT_SETTINGS_DOCUMENTS, checkoutDocument]
    .filter((document) => !CHECKOUT_UNFENCED_DOCUMENTS.has(document))
    .map((document) => `${CHECKOUT_FENCE_SETTINGS_PREFIX}${document.key}`);

/**
 * What a checkout's commit re-checks: the fence rows of everything it priced
 * against (`checkout_fences`), as read with its facts. The commit refuses when
 * `revision`, the sum of their revisions, moved (each only rises). A staff
 * edit of another product, a push token or an analytics setting is outside
 * the scopes and never refuses it.
 */
export interface CheckoutFence {
    /** The store-wide scopes, the fenced settings documents and the cart's products. */
    scopes: readonly string[];
    /** The scopes' revisions summed (a scope with no row is 0). */
    revision: number;
    /** Each scope's revision, for comparing two reads of one checkout. */
    revisions: Readonly<Record<string, number>>;
}

/** The fence scopes of a checkout of these products. */
export function checkoutFenceScopes(productIds: readonly (string | null | undefined)[]): string[] {
    return [
        ...CHECKOUT_FENCE_STORE_SCOPES,
        ...CHECKOUT_FENCED_SETTINGS_SCOPES,
        ...uniqueNonEmpty(productIds).sort().map((id) => `${CHECKOUT_FENCE_PRODUCT_PREFIX}${id}`),
    ];
}

interface CheckoutFenceRow {
    scope: string;
    revision: number;
}

function selectCheckoutFenceRows(db: Database, scopes: readonly string[]) {
    return db.select({ scope: checkoutFences.scope, revision: checkoutFences.revision })
        .from(checkoutFences)
        .where(sql`${checkoutFences.scope} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(scopes)}))`);
}

/**
 * The scopes' fence rows as one JSON array, a column of a row the read
 * already runs; with the cart's SKUs, the products of its kits' components
 * too (checkout prices a kit from them).
 */
function checkoutFenceRowsJsonSql(scopes: readonly string[], variantIds: readonly string[] = []) {
    return sql<string>`(SELECT COALESCE(json_group_array(json_object('scope', ${checkoutFences.scope}, 'revision', ${checkoutFences.revision})), '[]')
        FROM ${checkoutFences}
        WHERE ${checkoutFences.scope} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(scopes)})
            UNION SELECT ${CHECKOUT_FENCE_PRODUCT_PREFIX} || kit_fence_sku.product_id FROM variant_components AS kit_fence
            JOIN product_variants AS kit_fence_sku ON kit_fence_sku.id = kit_fence.component_variant_id
            WHERE kit_fence.kit_variant_id IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...new Set(variantIds)])}))))`;
}

/**
 * The fence a checkout of these products would commit under now: for a
 * caller that builds a commit payload itself (an operator smoke, a test).
 */
export async function readStorefrontCheckoutFence(
    db: Database,
    productIds: readonly string[],
): Promise<{ scopes: string[]; revision: number }> {
    const scopes = checkoutFenceScopes(productIds);
    const rows = await selectCheckoutFenceRows(db, scopes);
    return { scopes, revision: rows.reduce((total, row) => total + Number(row.revision), 0) };
}

function parseCheckoutFenceRows(value: unknown): CheckoutFenceRow[] {
    let rows: unknown;
    try {
        rows = typeof value === "string" ? JSON.parse(value) : value;
    } catch {
        rows = null;
    }
    if (!Array.isArray(rows)) throw new Error("Checkout fence is unavailable.");
    return rows as CheckoutFenceRow[];
}

function resolveCheckoutFence(scopes: readonly string[], revisions: ReadonlyMap<string, number>): CheckoutFence {
    const byScope: Record<string, number> = {};
    let revision = 0;
    for (const scope of scopes) {
        const value = revisions.get(scope) ?? 0;
        byScope[scope] = value;
        revision += value;
    }
    return { scopes, revision, revisions: byScope };
}

export interface StorefrontCheckoutAuthorityInput {
    items: StorefrontCartValidationItem[];
    inventoryPool?: string | null;
    /** The shipping country (absent: Bangladesh). A `delivery` rate must be one of its zone's. */
    shippingCountryCode?: string | null;
    /** Needed only for a `delivery` rate in Bangladesh (its City/Thana/Area). */
    city?: string | null;
    zone?: string | null;
    area?: string | null;
    /** Another country's admin area and postal code: shipping zones match on them. */
    shippingAdminArea?: string | null;
    shippingPostalCode?: string | null;
    shippingMethodId?: string | null;
    /** Server-only market selection retained across app transforms. */
    marketAuthority?: CheckoutMarketAuthority;
    beforeTransform?: () => boolean;
    shippingRateToken?: string | null;
    cod?: boolean;
    calculatedRates?: CalculatedRateOptions;
    customerEmail?: string | null;
    customerPhone?: string | null;
    /** The storefront presence the buyer orders on: each line's names there ride its product's and SKU's rows (`orderBuyerRead`). */
    presence?: string | null;
    /** The billed country: the order's market when nothing physical ships (MARKETS-DESIGN D5). */
    billingCountryCode?: string | null;
    /** The signed-in buyer: segment price lists price their members (awaited only when one applies). */
    customerId?: string | null | PromiseLike<string | null>;
    /**
     * The sales channel the order sells from (MARKETS-DESIGN D6): its
     * publications and its locations' stock; absent: the online store.
     * Every input of one batch sells from the same channel, on the same presence.
     */
    salesChannelId?: string;
    /**
     * The apps' `cart.line_prices` (app-line-prices.ts), asked when the
     * cart is priced: after the read, which also says which apps are active.
     */
    linePricer?: () => AppLinePricer | undefined;
    /** Direct authority loads use the same preliminary/final phases as composed checkout reads. */
    transformer?: CartTransformer;
    /** The purchase options the active apps declare (`checkoutPurchaseOptions`), known once the read has answered. */
    purchaseOptions?: () => ReadonlyMap<string, string> | undefined;
    /** The line inputs the active apps declare (`checkoutLineInputs`), known once the read has answered. */
    lineInputs?: () => readonly AppLineInputs[] | undefined;
    /**
     * True while `cart.transform` is still to rewrite the lines: the
     * buyer's prices are checked after it (reads.ts), not here.
     */
    deferSubmittedPriceCheck?: () => boolean;
}

export interface StorefrontCheckoutSettingsAuthority {
    guestCheckoutEnabled: boolean;
    checkoutMode: "guest_cod_only" | "gateways_only" | "all";
    partialPaymentEnabled: boolean;
    partialPaymentAmount: number;
    /** Settings → Checkout: every order asks for a full billing address. */
    requireFullBillingAddress: boolean;
    /** Settings → Checkout: the buyer must agree to the terms before the order is placed. */
    requireTermsAcceptance: boolean;
}

/** The shop currency document and the backup market's price increment every checkout prices at. */
export type CheckoutCurrency = CurrencySettings & { priceIncrementMinor: number };

export interface StorefrontCheckoutAuthoritySnapshot {
    /** What the commit re-checks: the fence of everything this snapshot priced against. */
    authorityFence: CheckoutFence;
    currency: CheckoutCurrency;
    cartValidation: StorefrontCartValidationResult;
    deliveryPreflight: StorefrontDeliveryPreflightResult;
    checkoutSettings: StorefrontCheckoutSettingsAuthority;
    /** The phone countries checkout accepts: the merchant's policy united with `shippingCountries`. */
    allowedCountries: CustomerCountries;
    /** The countries the active markets sell to, sorted: checkout ships only there. */
    shippingCountries: string[];
    /** Settings → Customer accounts: which contact fields checkout collects. */
    contactFields: CheckoutContactFieldSettings;
    activePaymentMethods: PaymentMethodsConfig;
    taxAuthority: StorefrontTaxAuthoritySnapshot;
    sideEffects: {
        orderCreatedNotification: boolean;
        metaPurchase: boolean;
        /** Server tracking destinations and the consent banner setting (audit spec S4). */
        tracking: {
            ga4: boolean;
            tiktok: boolean;
            consent: TrackingConsentSettings;
        };
    };
}

interface CheckoutStoreRow {
    /** The backup market's stored price increment (MARKETS-DESIGN D1), read in this row. */
    backupPriceIncrementMinor: number | null;
    /** The countries the active markets sell to (comma-separated), read in this row. */
    sellingCountries: string | null;
    /** Whether a staff browser is subscribed to Web Push (1 or 0); not fenced. */
    hasStaffPushDevice: number;
    /** The read scopes' `checkout_fences` rows as a JSON array of `{ scope, revision }`. */
    fenceRows: string | null;
}

/**
 * `appPayments`: which app payment providers can take a payment now
 * (`resolveAppPaymentUsability`); app methods missing from it are not offered.
 */
export interface StorefrontCheckoutAuthorityReadPlan {
    statements: unknown[];
    resolve(
        results: readonly unknown[],
        credentialEncryptionKey?: string,
        appPayments?: AppPaymentUsability,
    ): Promise<StorefrontCheckoutAuthoritySnapshot>;
}

export interface StorefrontCheckoutAuthorityBatchReadPlan {
    statements: unknown[];
    resolveSettled(
        results: readonly unknown[],
        credentialEncryptionKey?: string,
        appPayments?: AppPaymentUsability,
    ): Promise<StorefrontCheckoutAuthorityResolution[]>;
    resolve(
        results: readonly unknown[],
        credentialEncryptionKey?: string,
        appPayments?: AppPaymentUsability,
    ): Promise<StorefrontCheckoutAuthoritySnapshot[]>;
}

export type StorefrontCheckoutAuthorityResolution =
    | { ok: true; snapshot: StorefrontCheckoutAuthoritySnapshot }
    | { ok: false; error: unknown };

export const STOREFRONT_CHECKOUT_AUTHORITY_MAX_BATCH = 280;
export const STOREFRONT_CHECKOUT_AUTHORITY_HARD_MAX_BATCH = 2_000;

function uniqueNonEmpty(values: readonly (string | null | undefined)[]): string[] {
    return [...new Set(values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean))];
}

function resolveCheckoutAuthorityStage<T>(code: string, resolve: () => T): T {
    try {
        return resolve();
    } catch (error) {
        if (error instanceof Error && !("code" in error)) {
            Object.defineProperty(error, "code", {
                configurable: true,
                enumerable: false,
                value: code,
            });
        }
        throw error;
    }
}

/**
 * Builds one shared authority read for a coordinator microbatch. Store-wide
 * settings and tax policy are read once, while catalog, media, delivery, and
 * shipping rows are selected from the union of all requested identities. Each
 * checkout is then resolved independently from the same consistent snapshot.
 */
export function createStorefrontCheckoutAuthorityBatchReadPlan(
    db: Database,
    inputs: readonly StorefrontCheckoutAuthorityInput[],
    maxBatch = STOREFRONT_CHECKOUT_AUTHORITY_MAX_BATCH,
): StorefrontCheckoutAuthorityBatchReadPlan {
    if (
        !Number.isSafeInteger(maxBatch)
        || maxBatch < 1
        || maxBatch > STOREFRONT_CHECKOUT_AUTHORITY_HARD_MAX_BATCH
        || inputs.length < 1
        || inputs.length > maxBatch
    ) {
        throw new Error(
            `Checkout authority batch must contain between 1 and ${maxBatch} inputs.`,
        );
    }

    const salesChannelId = inputs[0]!.salesChannelId ?? ONLINE_STORE_CHANNEL_ID;
    if (inputs.some((input) => (input.salesChannelId ?? ONLINE_STORE_CHANNEL_ID) !== salesChannelId)) {
        throw new Error("Checkout authority batch inputs must sell from one sales channel.");
    }
    const buyerRead = orderBuyerRead(inputs[0]!.presence);
    const allItems = inputs.flatMap((input) => input.items);
    const productIds = uniqueNonEmpty(allItems.map((item) => item.productId));
    const variantIds = uniqueNonEmpty(allItems.map((item) => item.variantId));
    const destinations = inputs.map((input) => normalizeDeliveryDestination({
        countryCode: input.shippingCountryCode,
        city: input.city,
        zone: input.zone,
        area: input.area,
    }));
    const locationIds = uniqueNonEmpty(destinations.flatMap((destination) => [
        destination.city,
        destination.zone,
        destination.area,
    ]));
    // The zone regions that can match each destination ride on the rate rows.
    const regionDestinations = inputs.map((input, index) => ({
        ...destinations[index]!,
        adminArea: input.shippingAdminArea ?? null,
        postalCode: input.shippingPostalCode ?? null,
    }));
    const shippingMethodIds = uniqueNonEmpty(
        inputs.map((input) => input.shippingMethodId),
    );
    // Tax regions are read for the countries an order can be taxed in: the
    // shipping country, the billing country (an order that ships nothing is
    // taxed there); the store's own (pickup, no address) rides on the statement.
    const taxPlan = createStorefrontTaxAuthorityReadPlan(db, [
        ...destinations.map((destination) => destination.countryCode),
        ...inputs.map((input) => input.billingCountryCode),
    ]);
    const fenceScopes = inputs.map((input) => checkoutFenceScopes(input.items.map((item) => item.productId)));
    const allFenceScopes = [...new Set(fenceScopes.flat())];
    const statements = [
        selectSettingsDocuments(db, CHECKOUT_SETTINGS_DOCUMENTS),
        selectSettingsDocuments(db, [checkoutDocument]),
        selectStorefrontCartProductRows(db, productIds, salesChannelId, undefined, variantIds, buyerRead),
        selectStorefrontCartVariantRows(db, variantIds, salesChannelId, buyerRead),
        selectCheckoutProductMediaProjectionRows(db, productIds, variantIds),
        selectActiveDeliveryLocationRowsByIds(db, locationIds),
        selectDeliveryRateRowsByIds(db, shippingMethodIds, regionDestinations),
        // Quantity bundle tiers price the cart; any change moves its product's fence.
        selectActiveProductBundleRows(db, productIds),
        db.select({
            // The price increment every checkout prices at.
            backupPriceIncrementMinor: backupPriceIncrementSql(),
            // The countries checkout ships to, in the same row.
            sellingCountries: sellingCountriesSql(),
            // A store with no staff browser and no Firebase account pays no push outbox row.
            // Not fenced: a browser subscribed mid-checkout misses that one order's push.
            hasStaffPushDevice: sql<number>`EXISTS(SELECT 1 FROM push_subscriptions WHERE audience = 'staff')`,
            // The fence rows of every checkout of the batch, read with its facts
            // in this row (no statement of their own).
            fenceRows: checkoutFenceRowsJsonSql(allFenceScopes, variantIds),
        })
            .from(sql`(SELECT 1) AS checkout_store_source`),
        ...taxPlan.statements,
    ];
    const taxStatementsStart = 9;

    return {
        statements,
        async resolveSettled(results, credentialEncryptionKey, appPayments) {
            if (results.length !== statements.length) {
                throw new Error("Checkout authority read returned an unexpected result count.");
            }
            const genericRows = Array.isArray(results[0])
                ? results[0] as GatewaySettingsStoredRow[]
                : [];
            const documentContext = { encryptionKey: credentialEncryptionKey };
            const [currencyDocumentRead, countriesRead, notificationsRead, metaRead, checkoutRead, identityRead, consentRead, ga4Read, tiktokRead, firebaseRead] = await Promise.all([
                currencyDocument.fromRows(genericRows, documentContext),
                customerCountriesDocument.fromRows(genericRows, documentContext),
                notificationsDocument.fromRows(genericRows, documentContext),
                metaConversionsDocument.fromRows(genericRows, documentContext),
                checkoutDocument.fromRows(
                    Array.isArray(results[1]) ? results[1] as GatewaySettingsStoredRow[] : [],
                    documentContext,
                ),
                customerAuthDocument.fromRows(genericRows, documentContext),
                trackingConsentDocument.fromRows(genericRows, documentContext),
                ga4MeasurementDocument.fromRows(genericRows, documentContext),
                tiktokEventsDocument.fromRows(genericRows, documentContext),
                firebaseDocument.fromRows(genericRows, documentContext),
            ]);
            const tracking = {
                ga4: ga4ServerEnabled(ga4Read),
                tiktok: tiktokServerEnabled(tiktokRead),
                consent: consentRead.value,
            };
            const storeRows = Array.isArray(results[8])
                ? results[8] as CheckoutStoreRow[]
                : [];
            const storeRow = storeRows[0];
            const currency: CheckoutCurrency = {
                ...currencyDocumentRead.value,
                priceIncrementMinor: storeCurrencyOf(currencyDocumentRead.value, storeRow?.backupPriceIncrementMinor).priceIncrementMinor,
            };
            const site = checkoutRead.value;
            const meta = metaRead.value;
            // A stored token counts even when this isolate cannot decrypt it;
            // the Meta send path performs the strict credential read.
            const metaPurchaseEnabled = meta.isEnabled
                && meta.pixelId.trim().length > 0
                && (meta.accessToken.trim().length > 0 || Boolean(metaRead.secretErrors.accessToken));
            const { productRows, variantRows } = translateCartRows(
                buyerRead,
                Array.isArray(results[2]) ? results[2] as StorefrontCartProductRow[] : [],
                Array.isArray(results[3]) ? results[3] as StorefrontCartVariantRow[] : [],
            );
            const mediaByProduct = resolveCheckoutAuthorityStage(
                "CHECKOUT_MEDIA_PROJECTION",
                () => resolveProductMediaProjectionRows(
                    Array.isArray(results[4]) ? results[4] as ProductMediaProjectionRow[] : [],
                ),
            );
            const locationRows = Array.isArray(results[5])
                ? results[5] as ActiveDeliveryLocationRow[]
                : [];
            const shippingRows = Array.isArray(results[6])
                ? results[6] as DeliveryRateRow[]
                : [];
            const bundleRows = Array.isArray(results[7])
                ? results[7] as ProductBundleRow[]
                : [];
            const orderCreatedChannels = notificationsRead.value.orderChannels.order_created ?? [];
            const adminOrderCreatedChannels = notificationsRead.value.adminChannels.order_created ?? [];
            // Staff order emails go to the notification settings' recipient list.
            const staffEmailRecipients = (notificationsRead.value as { staffEmailRecipients?: unknown[] })
                .staffEmailRecipients ?? [];
            const shippingCountries = sellingCountriesFromSql(storeRow?.sellingCountries);
            // The phone countries checkout accepts: the merchant's list united
            // with the countries the markets sell to (one rule, in settings).
            const allowedCountries = acceptedCustomerCountries(countriesRead.value, shippingCountries);
            let activePaymentMethods: PaymentMethodsConfig;
            try {
                activePaymentMethods = await resolveActivePaymentMethodsFromRows(
                    genericRows,
                    credentialEncryptionKey,
                    appPayments,
                );
            } catch (error) {
                if (error instanceof Error && !("code" in error)) {
                    Object.defineProperty(error, "code", {
                        configurable: true,
                        enumerable: false,
                        value: "CHECKOUT_PAYMENT_SETTINGS",
                    });
                }
                throw error;
            }
            let taxAuthority: StorefrontTaxAuthoritySnapshot;
            try {
                taxAuthority = taxPlan.resolve(results.slice(taxStatementsStart, taxStatementsStart + taxPlan.statements.length));
            } catch (error) {
                if (error instanceof Error && !("code" in error)) {
                    Object.defineProperty(error, "code", {
                        configurable: true,
                        enumerable: false,
                        value: "CHECKOUT_TAX_AUTHORITY",
                    });
                }
                throw error;
            }
            const fenceRows = parseCheckoutFenceRows(storeRow?.fenceRows);
            const fenceRevisions = new Map<string, number>();
            for (const row of fenceRows) {
                const revision = Number(row.revision);
                if (typeof row.scope !== "string" || !Number.isSafeInteger(revision) || revision < 1) {
                    throw new Error("Checkout fence is unavailable.");
                }
                fenceRevisions.set(row.scope, revision);
            }

            // Each checkout's market prices its lines (the order's market rule);
            // segment membership is read only when a segment list applies.
            const priceScopes = await Promise.all(inputs.map((input) => resolveCheckoutPriceScope(db, {
                // A kit ships what its components ship.
                items: cartItemsWithKitComponents(input.items, variantRows),
                productRows,
                variantRows,
                currency: { code: currency.currencyCode, incrementMinor: currency.priceIncrementMinor },
                signals: {
                    placing: true,
                    shippingCountryCode: input.shippingCountryCode,
                    pickup: shippingRows.find((row) => row.id === input.shippingMethodId)?.kind === "pickup",
                    authority: input.marketAuthority,
                    billingCountryCode: input.billingCountryCode,
                    customerId: input.customerId,
                },
            }).catch((error: unknown) => ({ error }))));

            return Promise.all(inputs.map(async (input, inputIndex): Promise<StorefrontCheckoutAuthorityResolution> => {
                try {
                    const priceScope = priceScopes[inputIndex];
                    if (priceScope && "error" in priceScope) throw priceScope.error;
                    // A kit line is sold as its components, priced from these rows (`resolveStorefrontCartLines`).
                    const cartValidation = await resolveStorefrontCartLines(
                        input.items,
                        {
                            inventoryPool: input.inventoryPool,
                            currencyCode: currency.currencyCode,
                            priceIncrementMinor: currency.priceIncrementMinor,
                            priceScope,
                            buyerRead,
                            purchaseOptions: input.purchaseOptions?.(),
                            lineInputs: input.lineInputs?.(),
                            deferSubmittedPriceCheck: input.deferSubmittedPriceCheck?.() ?? false,
                        },
                        { productRows, variantRows, mediaByProduct, bundleRows },
                        input.linePricer?.(),
                        input.beforeTransform?.() ? "before_transform" : "final",
                    );
                    // The buyer's lines: a kit's issues speak for its line, and its price is the one shown.
                    const buyerView = cartValidation.transform
                        ? presentTransformedCart(cartValidation, cartValidation.transform, input.items)
                        : cartValidation;
                    if (!cartValidation.valid || !buyerView.valid) {
                        throw new ValidationError("Some items in your cart need attention.", {
                            itemIssues: buyerView.issues,
                        });
                    }
                    // A transform may remove or add physical components. Only its
                    // final cart can validate delivery or ask a carrier for a rate.
                    const deliveryPreflight = input.beforeTransform?.() ? null : await resolveStorefrontDeliveryPreflightWithRates(
                        db,
                        {
                            shippingCountryCode: input.shippingCountryCode,
                            city: input.city,
                            zone: input.zone,
                            area: input.area,
                            shippingAdminArea: input.shippingAdminArea,
                            shippingPostalCode: input.shippingPostalCode,
                            shippingMethodId: input.shippingMethodId,
                            shippingRateToken: input.shippingRateToken,
                            cod: input.cod,
                        },
                        cartValidation,
                        locationRows,
                        shippingRows,
                        { ...input.calculatedRates, acceptQuotedCod: true },
                    );

                    return {
                        ok: true,
                        snapshot: {
                            // A kit is priced from its components: their products are fenced too.
                            authorityFence: resolveCheckoutFence(checkoutFenceScopes(
                                cartItemsWithKitComponents(input.items, variantRows).map((item) => item.productId),
                            ), fenceRevisions),
                            currency,
                            cartValidation,
                            get deliveryPreflight() {
                                if (!deliveryPreflight) throw new ValidationError("A preliminary checkout cannot be placed before its final delivery check.");
                                return deliveryPreflight;
                            },
                            checkoutSettings: {
                                guestCheckoutEnabled: site.guestCheckoutEnabled,
                                checkoutMode: site.checkoutMode,
                                partialPaymentEnabled: site.partialPaymentEnabled,
                                partialPaymentAmount: site.partialPaymentAmount,
                                requireFullBillingAddress: site.requireFullBillingAddress,
                                requireTermsAcceptance: site.requireTermsAcceptance,
                            },
                            allowedCountries,
                            shippingCountries,
                            contactFields: {
                                email: identityRead.value.email,
                                whatsapp: identityRead.value.whatsapp,
                                phoneOptionalForDigital: identityRead.value.phoneOptionalForDigital,
                            },
                            activePaymentMethods,
                            taxAuthority,
                            sideEffects: {
                                orderCreatedNotification: Boolean(
                                    (input.customerEmail?.trim()
                                        && orderCreatedChannels.includes("email"))
                                    || (input.customerPhone?.trim()
                                        && orderCreatedChannels.some((channel) =>
                                            channel === "sms" || channel === "whatsapp"
                                        ))
                                    // Staff push needs the channel, and a browser or a Firebase account at the read.
                                    || (adminOrderCreatedChannels.includes("push")
                                        && (Number(storeRow?.hasStaffPushDevice) === 1 || firebaseAccountStored(firebaseRead)))
                                    || staffEmailRecipients.length > 0,
                                ),
                                metaPurchase: metaPurchaseEnabled,
                                tracking,
                            },
                        },
                    };
                } catch (error) {
                    if (error instanceof Error && !("code" in error)) {
                        Object.defineProperty(error, "code", {
                            configurable: true,
                            enumerable: false,
                            value: "CHECKOUT_INPUT_RESOLVE",
                        });
                    }
                    return { ok: false, error };
                }
            }));
        },
        async resolve(results, credentialEncryptionKey, appPayments) {
            const resolutions = await this.resolveSettled(results, credentialEncryptionKey, appPayments);
            return resolutions.map((resolution) => {
                if (!resolution.ok) throw resolution.error;
                return resolution.snapshot;
            });
        },
    };
}

/**
 * Builds one bounded, consistent checkout read transaction. The normal order
 * path can therefore do one idempotency lookup, one authority read batch, and
 * one atomic commit instead of serial network round trips for each domain.
 */
export function createStorefrontCheckoutAuthorityReadPlan(
    db: Database,
    input: StorefrontCheckoutAuthorityInput,
): StorefrontCheckoutAuthorityReadPlan {
    const batchPlan = createStorefrontCheckoutAuthorityBatchReadPlan(db, [input]);

    return {
        statements: batchPlan.statements,
        async resolve(results, credentialEncryptionKey, appPayments) {
            const snapshots = await batchPlan.resolve(results, credentialEncryptionKey, appPayments);
            return snapshots[0]!;
        },
    };
}

/**
 * Two reads of one checkout (before and after `cart.transform`) agree: every
 * scope both priced against has the same revision. A retained pricing market
 * never crosses a change of its facts; a product only one read priced is
 * checked by the read (and the commit) that priced it.
 */
export function assertStorefrontCheckoutFenceUnchanged(current: CheckoutFence, original: CheckoutFence): void {
    for (const [scope, revision] of Object.entries(original.revisions)) {
        const now = current.revisions[scope];
        if (now !== undefined && now !== revision) {
            throw new ValidationError("Checkout details changed while the order was being placed. Return to your cart to review them and try again.");
        }
    }
}

export async function loadStorefrontCheckoutAuthority(
    db: Database,
    input: StorefrontCheckoutAuthorityInput,
    credentialEncryptionKey?: string,
    appPayments?: AppPaymentUsability,
): Promise<StorefrontCheckoutAuthoritySnapshot> {
    if (input.transformer) {
        const first = await loadStorefrontCheckoutAuthority(db, {
            ...input, transformer: undefined, linePricer: undefined, beforeTransform: () => true,
        }, credentialEncryptionKey, appPayments);
        const transform = await input.transformer(input.items, first.cartValidation);
        const final = await loadStorefrontCheckoutAuthority(db, {
            ...input, transformer: undefined, beforeTransform: undefined,
            items: transform?.items ?? input.items, marketAuthority: first.cartValidation.marketAuthority,
        }, credentialEncryptionKey, appPayments);
        assertStorefrontCheckoutFenceUnchanged(final.authorityFence, first.authorityFence);
        return final;
    }
    const plan = createStorefrontCheckoutAuthorityReadPlan(db, input);
    let results: unknown[];
    try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle D1 batch tuple limitation.
        results = await db.batch(plan.statements as any) as unknown[];
    } catch (error) {
        if (error instanceof Error && !("code" in error)) {
            Object.defineProperty(error, "code", {
                configurable: true,
                enumerable: false,
                value: "CHECKOUT_AUTHORITY_BATCH",
            });
        }
        throw error;
    }
    try {
        return await plan.resolve(results, credentialEncryptionKey, appPayments);
    } catch (error) {
        if (error instanceof Error && !("code" in error)) {
            Object.defineProperty(error, "code", {
                configurable: true,
                enumerable: false,
                value: "CHECKOUT_AUTHORITY_RESOLVE",
            });
        }
        throw error;
    }
}
