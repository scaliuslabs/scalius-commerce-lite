import { trimTrailingCharacter } from "@scalius/shared/text-scan";
// src/server/routes/admin/dashboard.ts
// Admin OpenAPI routes for the Home summary and daily activity.
//
// Home is open to `dashboard.view`, but money is not: every revenue value is
// null unless the caller also holds `dashboard.analytics` ("View sales
// numbers"), and the recent-order feed (customer names and order totals) is
// empty unless they hold `orders.view`. The projection happens here, at the
// boundary, so no client can read what the role excludes.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
    getDashboardHomeSummary,
    getDailyActivityData,
} from "@scalius/core/modules/analytics";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { readHomeOrders } from "@scalius/core/modules/orders";
import { getCheckoutConfig } from "@scalius/core/modules/checkout";
import { getSetupGuideFacts, getStoreSetupStatus } from "@scalius/core/modules/onboarding";
import { getPaymentGatewaySettingsSnapshot } from "@scalius/core/modules/payments";
import { FUNCTION_FAILURES, listPluginsNamingCountries, listRefusingFunctions, pluginNeedsApproval, type FunctionFailure, type PluginInstallation } from "@scalius/core/modules/plugins";
import { dismissSetupGuide, readSetupGuideDismissed, showSetupGuide } from "@scalius/core/modules/settings";
import { getEmailProviderReadiness } from "@scalius/core/integrations/email";
import { stoppedEmailRow } from "@scalius/core/modules/notifications";
import { withScopedReads } from "@scalius/core/settings-store";
import { EMAIL_ROWS } from "@scalius/shared/email-purposes";
import { isReady } from "@scalius/shared/readiness";

import { PLUGIN_CATALOG } from "../../plugins/catalog.gen";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import { openPaymentMethods } from "@scalius/shared/open-payment";
import { PLACE_ADDRESS_COUNTRY } from "@scalius/shared/places";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { nameOldRates } from "../../plugins/providers/fx";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { readDatabaseRoom } from "../../scheduled/database-size";
import { ok } from "../../utils/api-response";
import { jsonResponse, successEnvelope } from "../../schemas/responses";
import { protectedField as pii } from "../../schemas/protected";
import { nullableIsoTimestampSchema, timestampSchema } from "../../schemas/timestamps";
import { majorMoney } from "@scalius/shared/money-field";
import { storeTimeZoneOf } from "../../utils/store-time-zone";
import { requireStaffId } from "./request-actor";

const app = adminRouter();
const DASHBOARD_RECENT_ORDER_LIMIT = 11;
const DASHBOARD_ORDER_ID_MAX_LENGTH = 128;
const DASHBOARD_CUSTOMER_NAME_MAX_LENGTH = 256;
const DASHBOARD_ORDER_STATUS_MAX_LENGTH = 64;

function boundedText(value: unknown, maximumLength: number): string {
    return typeof value === "string" ? value.slice(0, maximumLength) : "";
}

/** At most this many apps made for the store's country are named. */
const COUNTRY_APPS_MAX = 10;

const countryAppsSchema = z.array(z.object({
    id: z.string(),
    name: z.string(),
    tagline: z.string().nullable(),
    translations: z.record(z.string(), z.object({ name: z.string().optional(), tagline: z.string().optional() })),
    status: z.enum(["active", "off", "available"]).openapi({ description: "off: installed, not turned on (or waiting for approval); available: a deploy adds it." }),
})).openapi({ description: "The apps made for the store's country (`countries` in their manifest), whoever made them; empty when the store has no country." });

/** The apps made for a country: installed ones, then those a deploy can add. An app for every country is none country's own. */
function countryAppsOf(country: string, installations: readonly PluginInstallation[]): z.infer<typeof countryAppsSchema> {
    const entry = (id: string, status: "active" | "off" | "available", listing: Pick<PluginInstallation["manifest"], "name" | "tagline"> & { translations?: Record<string, { name?: string; tagline?: string }> }) => ({
        id, status, name: listing.name, tagline: listing.tagline ?? null,
        translations: Object.fromEntries(Object.entries(listing.translations ?? {}).map(([tag, { name, tagline }]) => [tag, { name, tagline }])),
    });
    const installed = new Set(installations.map((installation) => installation.pluginId));
    return [
        ...installations.filter(({ manifest }) => manifest.countries?.includes(country))
            .map((installation) => entry(installation.pluginId, installation.status === "active" && !pluginNeedsApproval(installation) ? "active" : "off", installation.manifest)),
        ...PLUGIN_CATALOG.filter(({ id, listing }) => !installed.has(id) && listing.countries?.includes(country))
            .map(({ id, listing }) => entry(id, "available", listing)),
    ].slice(0, COUNTRY_APPS_MAX);
}

/** The installed app whose feature loads a country's delivery places: a running one first. */
function placesAppOf(country: string, installations: readonly PluginInstallation[]) {
    return installations.flatMap(({ pluginId, status, declaredManifest }) => declaredManifest.features
        .filter((feature) => feature.deliveryPlaces?.includes(country))
        .map((feature) => ({ id: pluginId, name: declaredManifest.name, active: status === "active", feature: { id: feature.id, name: feature.name } })))
        .sort((a, b) => Number(b.active) - Number(a.active))[0] ?? null;
}

/** What this caller may see on Home beyond counts. */
function homeAccess(c: Context) {
    const permissions: ReadonlySet<string> = c.get("adminPermissions") ?? new Set();
    return {
        sales: permissions.has(PERMISSIONS.DASHBOARD_ANALYTICS),
        orders: permissions.has(PERMISSIONS.ORDERS_VIEW),
    };
}

/** Revenue only for callers who may see sales numbers. */
const money = (value: number, sales: boolean) => (sales ? value : null);
/** Order counts only for callers who may see orders. */
const counted = <T>(value: T, orders: boolean): T | null => (orders ? value : null);

// ─── Response schemas ──

const dashboardStatsSchema = z.object({
    /** Orders and revenue are the Analytics overview's sales orders and total sales. */
    currentMonth: z.object({
        /** Null without the "View orders" permission. */
        orders: z.number().nullable(),
        /** Null without the "View sales numbers" permission. */
        revenue: majorMoney(z.number().nullable()),
        orderGrowth: z.number().nullable(),
        revenueGrowth: z.number().nullable(),
    }),
    lastMonth: z.object({
        orders: z.number().nullable(),
        revenue: majorMoney(z.number().nullable()),
    }),
});

const recentOrderSchema = z.object({
    id: z.string().max(DASHBOARD_ORDER_ID_MAX_LENGTH),
    orderNumber: z.number().int().nullable(),
    customerName: pii("name", z.string().max(DASHBOARD_CUSTOMER_NAME_MAX_LENGTH)),
    /** In the order's own currency (`currencyCode`). */
    totalAmount: z.number(),
    currencyCode: z.string(),
    status: z.string().max(DASHBOARD_ORDER_STATUS_MAX_LENGTH),
    paymentStatus: z.string().max(DASHBOARD_ORDER_STATUS_MAX_LENGTH),
    createdAt: timestampSchema,
});

const boundedRecentOrder = (order: { id: string; orderNumber: number | null; customerName: string; totalAmount: number; currencyCode: string; status: string; paymentStatus: string; createdAt: Date }) => ({
    id: boundedText(order.id, DASHBOARD_ORDER_ID_MAX_LENGTH),
    orderNumber: order.orderNumber,
    customerName: boundedText(order.customerName, DASHBOARD_CUSTOMER_NAME_MAX_LENGTH),
    totalAmount: order.totalAmount,
    currencyCode: order.currencyCode,
    status: boundedText(order.status, DASHBOARD_ORDER_STATUS_MAX_LENGTH),
    paymentStatus: boundedText(order.paymentStatus, DASHBOARD_ORDER_STATUS_MAX_LENGTH),
    createdAt: order.createdAt,
});

const dailyActivitySchema = z.object({
    date: z.string().max(10),
    /** Null without the "View orders" permission. */
    orders: z.number().nullable(),
    /** Null without the "View sales numbers" permission. */
    revenue: majorMoney(z.number().nullable()),
    /** Customers whose first sales order was that day. */
    newCustomers: z.number().nullable(),
});

const dashboardHomeSummaryResponseSchema = successEnvelope(z.object({
    stats: dashboardStatsSchema,
    recentOrders: z.array(recentOrderSchema).max(DASHBOARD_RECENT_ORDER_LIMIT),
}));

/** An orders tab's total: exact up to the count cap, "at least" past it. */
const orderWorkSchema = z.object({ count: z.number().int().min(0), atLeast: z.boolean() });

const dashboardHomeOrdersResponseSchema = successEnvelope(z.object({
    recentOrders: z.array(recentOrderSchema).max(DASHBOARD_RECENT_ORDER_LIMIT),
    toFulfil: orderWorkSchema,
    overdueInvoices: orderWorkSchema,
    moneyToReturn: orderWorkSchema,
    refundsToResolve: orderWorkSchema,
    parcelsToCheck: orderWorkSchema,
    disputes: z.object({ awaitingResponse: z.number().int().min(0), nextEvidenceDueAt: nullableIsoTimestampSchema }),
}));

const dashboardActivityResponseSchema = successEnvelope(z.object({
    dailyActivityData: z.array(dailyActivitySchema).max(90),
}));

// ── Home summary ──

const dashboardHomeSummaryRoute = createRoute({
    method: "get",
    path: "/home-summary",
    tags: ["Admin - Dashboard"],
    summary: "Get dashboard home metrics and recent orders",
    description: "Answer current-month order-count and recent-order questions. Revenue values are null unless the caller may view sales numbers; order counts are null and recent orders empty unless the caller may view orders.",
    operationId: "dashboard.home.summary",
    permission: PERMISSIONS.DASHBOARD_VIEW,
    agent: { limits: { request: 16_384 } },
    when: "Use when asked for this month's order and customer counts and the most recent orders.",
    responses: { 200: jsonResponse("Dashboard home summary data", dashboardHomeSummaryResponseSchema) },
    onlyErrors: [],
});

app.openapi(dashboardHomeSummaryRoute, async (c) => {
    const access = homeAccess(c);
    const { stats, recentOrders } = await getDashboardHomeSummary(
        c.get("db"),
        access.orders ? DASHBOARD_RECENT_ORDER_LIMIT : 0,
        storeTimeZoneOf(c.env),
    );
    return ok(c, {
        stats: {
            ...stats,
            currentMonth: {
                ...stats.currentMonth,
                orders: counted(stats.currentMonth.orders, access.orders),
                orderGrowth: counted(stats.currentMonth.orderGrowth, access.orders),
                revenue: money(stats.currentMonth.revenue, access.sales),
                revenueGrowth: access.sales ? stats.currentMonth.revenueGrowth : null,
            },
            lastMonth: {
                ...stats.lastMonth,
                orders: counted(stats.lastMonth.orders, access.orders),
                revenue: money(stats.lastMonth.revenue, access.sales),
            },
        },
        recentOrders: recentOrders.map(boundedRecentOrder),
    });
});

// ── Home orders ──

const dashboardHomeOrdersRoute = createRoute({
    method: "get",
    path: "/home-orders",
    tags: ["Admin - Dashboard"],
    summary: "Get the newest orders and the order work waiting",
    description: "The newest orders, and how many orders wait to be fulfilled, are past their invoice due date, have money to return, or have a refund that needs staff, with the disputes awaiting an answer and their nearest deadline. Each count is the total of the orders list's matching view; `atLeast` says it stopped at the count cap.",
    operationId: "dashboard.home.orders",
    permission: PERMISSIONS.ORDERS_VIEW,
    agent: { limits: { request: 16_384 } },
    when: "Use when asked what order work is waiting: orders to fulfil, overdue invoices, money to return, stuck refunds and open disputes.",
    responses: { 200: jsonResponse("Newest orders and waiting order work", dashboardHomeOrdersResponseSchema) },
});

app.openapi(dashboardHomeOrdersRoute, async (c) => {
    const { recentOrders, disputes, ...work } = await readHomeOrders(c.get("db"), DASHBOARD_RECENT_ORDER_LIMIT);
    return ok(c, {
        ...work,
        recentOrders: recentOrders.map(boundedRecentOrder),
        disputes: { awaitingResponse: disputes.count, nextEvidenceDueAt: disputes.nextEvidenceDueAt?.toISOString() ?? null },
    });
});

// ── Daily activity ──

const dashboardActivityRoute = createRoute({
    method: "get",
    path: "/activity",
    tags: ["Admin - Dashboard"],
    summary: "Get dashboard daily activity chart data",
    description: "Answer daily or today's sales, revenue, order-count, and new-customer questions. Request days=1 for today alone, which reads the least; without it the answer covers 90 days. Revenue is null unless the caller may view sales numbers; order counts are null unless the caller may view orders.",
    operationId: "dashboard.home.activity",
    permission: PERMISSIONS.DASHBOARD_VIEW,
    agent: { limits: { request: 16_384, response: 32_768 } },
    when: "Use when asked about today or the last days: sales, revenue, order count, new customers, day by day.",
    request: {
        query: z.object({
            days: z.coerce.number().int().min(1).max(90).optional().default(90)
                .openapi({ description: "Merchant-calendar days ending today; use 1 for today's summary" }),
        }),
    },
    responses: { 200: jsonResponse("Dashboard daily activity data", dashboardActivityResponseSchema) },
    onlyErrors: [],
});

app.openapi(dashboardActivityRoute, async (c) => {
    const { days } = c.req.valid("query");
    const { sales, orders } = homeAccess(c);
    const activity = await getDailyActivityData(c.get("db"), days, storeTimeZoneOf(c.env));

    return ok(c, {
        dailyActivityData: activity.slice(0, 90).map((entry) => ({
            date: boundedText(entry.date, 10),
            orders: counted(entry.orders, orders),
            revenue: money(entry.revenue, sales),
            newCustomers: counted(entry.newCustomers, orders),
        })),
    });
});

// ── Setup guide ──

const setupGuideSchema = z.object({
    dismissed: z.boolean().openapi({ description: "This staff member dismissed the guide." }),
    countryCode: z.string().length(2).openapi({ description: "The store's country; the guide shows country-specific steps for it." }),
    setupNeeded: z.boolean().openapi({ description: "The new-store setup step (name, country, currency, time zone) still applies." }),
    steps: z.object({
        product: z.boolean().openapi({ description: "A live product of the merchant's own exists: active, outside the trash and not a sample product." }),
        details: z.boolean().openapi({ description: "The store has a name, and a phone or an email buyers can reach." }),
        theme: z.boolean().openapi({ description: "The theme was published from the editor." }),
        payments: z.boolean().openapi({ description: "Checkout offers a payment method that is ready, in the store's currency and for its country." }),
        shipping: z.boolean().openapi({ description: "A buyer can be reached: local pickup is on, or a live delivery rate serves a place a buyer can enter (in Bangladesh, a City and Thana exist to choose)." }),
        policy: z.boolean().openapi({ description: "A page is linked as the return and refund policy." }),
        domain: z.boolean().openapi({ description: "The storefront web address is set." }),
        order: z.boolean().openapi({ description: "A buyer placed an order through the storefront's checkout." }),
    }),
    drafts: z.object({
        count: z.number().int().min(0).openapi({ description: "Draft products outside the trash (counted up to 1,000)." }),
        newestId: z.string().nullable().openapi({ description: "The newest draft product, or null when there is none." }),
    }).openapi({ description: "Drafts, which the product step asks the merchant to make active." }),
    sampleProducts: z.number().int().min(0).openapi({
        description: "Sample products store setup's sample import created and the merchant has not edited, outside the trash, counted up to 1,000. They are not for sale and do not finish the product step; an edited one is the merchant's own.",
    }),
    testOrderUrl: z.string().nullable().openapi({
        description: "A storefront link that puts a live product in the cart and opens checkout; null until the store has a web address and a live product.",
    }),
    shippingNeedsPlaces: z.boolean().openapi({
        description: "A live delivery rate serves Bangladesh but buyers there have no City and Thana to choose: load Bangladesh's places.",
    }),
    countryApps: countryAppsSchema,
    onlinePayment: z.object({
        ready: z.boolean().nullable().openapi({
            description: "Checkout offers a card or hosted payment method right now. False when it offers only cash on delivery; null when checkout is unavailable for another reason.",
        }),
        blockedProducts: z.number().int().min(0).openapi({
            description: "Active gift cards and all-digital products, which only an online payment can pay for (counted up to 1,000).",
        }),
    }).openapi({ description: "Whether buyers can pay for the products cash on delivery can't take." }),
    waitingScripts: z.number().int().min(0).openapi({
        description: "The store's own tracking code that runs only for visitors who allow marketing, because nobody said what it is for.",
    }),
    emailStopped: z.enum(EMAIL_ROWS).nullable().openapi({
        description: "The store's own email (`store`) or its marketing is refused by the service that sends it, so its messages wait (Settings → Notifications → Email).",
    }),
    emailWaitedForBy: z.enum(["customers", "staff"]).nullable().openapi({
        description: "Email cannot be sent yet (Settings → Notifications) and somebody waits for it: a customer's order messages (`customers`), else only the staff who are to get new orders by email (`staff`). They go out once email works.",
    }),
    refusingApps: z.array(z.object({
        appId: z.string(),
        name: z.string(),
        reason: z.string().nullable().openapi({ description: "The app's words to the buyer for the latest refusal; null for a failing function (see failure)." }),
        since: z.string().openapi({ description: "When it began refusing every checkout (ISO 8601)." }),
        failing: z.boolean().optional().openapi({ description: "True when a function the store approved as blocking is failing (checkout refuses every order that needs it); absent or false: its cart rule refuses by its answer." }),
        point: z.string().optional().openapi({ description: "The function point that refuses (`cart.validate`, `cart.line_prices`, …)." }),
        failure: z.enum(FUNCTION_FAILURES).optional().openapi({ description: "How a failing function failed, in the platform's words (never the app's text)." }),
    })).openapi({ description: "Active apps keeping checkout from taking orders: a function approved as blocking that is failing, or a cart rule refusing every recent checkout (a delivery-slot app with no open slot); empty otherwise. One per app, a failing function first." }),
    oldRates: z.array(z.object({
        marketId: z.string(),
        market: z.string(),
        appId: z.string(),
        app: z.string(),
        asOf: z.string().nullable().openapi({ description: "When its app last gave a rate (ISO 8601); null when it never did." }),
        stopped: z.boolean().openapi({ description: "Buyers there cannot order any more: the rate is older than a day." }),
    })).openapi({ description: "Active markets whose app has given no new exchange rate for half a day or more; empty otherwise." }),
    databaseStorage: z.object({
        usedBytes: z.number().int().min(0),
        capBytes: z.number().int().min(0).openapi({ description: "The largest D1 database the deployment's capacity allows." }),
        state: z.enum(["ok", "warning", "critical"]).openapi({ description: "warning from 70% of the cap or with less than six months of room, critical from 90%. At the cap D1 refuses writes, orders included." }),
        roomUntil: z.string().nullable().openapi({ description: "The day (YYYY-MM-DD) the cap is reached at the last month's pace; null when that is over ten years away or the pace is not known yet." }),
        paceKnown: z.boolean().openapi({ description: "Whether the size was saved on enough days (14) to know the pace." }),
    }).nullable().openapi({ description: "The D1 database's size against the store's cap; null on Turso and PostgreSQL, or when D1 reports no size." }),
});

const setupGuideRoute = createRoute({
    method: "get",
    path: "/setup-guide",
    tags: ["Admin - Dashboard"],
    summary: "Get Home's setup guide",
    description: "Which of the store's first steps are done (each read from the store's own data) and whether this staff member dismissed the guide.",
    operationId: "dashboard.home.setup_guide",
    permission: PERMISSIONS.DASHBOARD_VIEW,
    agent: {
      exposure: "excluded",
      reason: "The setup guide is the signed-in staff member's own Home card; its dismissal is a personal preference, and the facts it shows are available through the settings, catalog and order operations.",
    },
    responses: { 200: jsonResponse("Setup guide", successEnvelope(setupGuideSchema)) },
    onlyErrors: [],
});

/** The store's own first-step facts: Home's guide and the store-wide checklist read the same. */
async function readSetupSteps(c: Context<{ Bindings: Env }>) {
    const db = c.get("db");
    const encryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    // The store's setup carries its currency and web address: no read of their own.
    const settingsReads = withScopedReads(db);
    const [facts, setup, providers, installations] = await Promise.all([
        getSetupGuideFacts(db),
        getStoreSetupStatus(settingsReads),
        requestPaymentProviders(c),
        listPluginsNamingCountries(db),
    ]);
    // A store whose primary market names no country sells everywhere: it gets no country's own steps.
    const countryCode = setup.countryConfigured ? setup.current.countryCode : "ZZ";
    const [snapshot, checkout] = await Promise.all([
        getPaymentGatewaySettingsSnapshot(db, encryptionKey, providers),
        // The root market's checkout exactly as buyers get it: digital items
        // and gift cards need one of its methods to be online.
        getCheckoutConfig(db, encryptionKey, c.env as unknown as Record<string, unknown>, providers, requestAppProviders(c))
            .catch(() => null),
    ]);
    const onlinePaymentReady = checkout === null || checkout.unavailable
        ? null
        : openPaymentMethods(checkout.gateways).some((gateway) => gateway.id !== "cod" && gateway.flow !== "cod");
    // Ready means an ordinary buyer at home can pay: an invoice for chosen customers doesn't open the shop.
    const open = openPaymentMethods(
        providers.filterForCurrency(snapshot.activePaymentMethods.enabledMethods, setup.current.currencyCode)
            .map((id) => ({ id, flow: providers.get(id)?.flow, countries: providers.countries(id) })),
        setup.current.countryCode,
    );
    // The documents the setup read, so the shared readiness reads nothing again.
    const emailWantedBy = facts.customerEmailsWait ? "customers" as const : setup.emailsNewOrders ? "staff" as const : null;
    const emailWaitedForBy = emailWantedBy && !isReady(await getEmailProviderReadiness({
        db: settingsReads, env: c.env as unknown as Record<string, unknown>, encryptionKey, appProviders: requestAppProviders(c),
    })) ? emailWantedBy : null;
    const emailStopped = emailWaitedForBy ? null : await stoppedEmailRow(settingsReads);
    const storefrontOrigin = trimTrailingCharacter(setup.storefrontUrl, "/");
    return {
        countryCode,
        setupNeeded: setup.needed,
        drafts: { count: facts.draftProducts, newestId: facts.newestDraftProductId },
        sampleProducts: facts.sampleProducts,
        testOrderUrl: /^https?:\/\//.test(storefrontOrigin) && facts.testOrderProductSlug
            ? `${storefrontOrigin}/buy/${encodeURIComponent(facts.testOrderProductSlug)}`
            : null,
        steps: {
            product: facts.hasProducts,
            details: setup.current.storeName.trim() !== "" && setup.contactSet,
            theme: facts.themePublished,
            payments: open.length > 0,
            shipping: facts.shippingReady,
            policy: setup.refundPolicySet,
            domain: setup.storefrontUrl !== "",
            order: facts.hasOrders,
        },
        shippingNeedsPlaces: facts.shippingNeedsPlaces,
        countryApps: countryAppsOf(countryCode, installations),
        placesApp: placesAppOf(PLACE_ADDRESS_COUNTRY, installations),
        onlinePayment: { ready: onlinePaymentReady, blockedProducts: onlinePaymentReady === false ? facts.onlinePaidProducts : 0 },
        waitingScripts: facts.waitingScripts,
        emailStopped,
        emailWaitedForBy,
        oldRates: await nameOldRates(db, facts.oldAppRates),
    };
}

app.openapi(setupGuideRoute, async (c) => {
    const db = c.get("db");
    const [facts, dismissed, refusing, databaseStorage] = await Promise.all([
        readSetupSteps(c),
        readSetupGuideDismissed(db, requireStaffId(c, "Sign in again.")),
        listRefusingFunctions(db),
        readDatabaseRoom(db, c.env).catch(() => null),
    ]);
    // One per app: the first listed (a failing function before a refusing rule).
    const refusingApps = [...refusing.reduce((apps, entry) => apps.has(entry.pluginId) ? apps : apps.set(entry.pluginId, {
        appId: entry.pluginId,
        name: entry.name,
        reason: entry.reason,
        since: new Date(entry.since * 1000).toISOString(),
        failing: entry.failing,
        point: entry.point,
        ...(entry.failure ? { failure: entry.failure } : {}),
    }), new Map<string, { appId: string; name: string; reason: string | null; since: string; failing: boolean; point: string; failure?: FunctionFailure }>()).values()];
    const { placesApp: _placesApp, ...guide } = facts;
    return ok(c, { dismissed, ...guide, refusingApps, databaseStorage });
});

// ── Store setup checklist (agents) ──
//
// The same facts as Home's guide, store-wide (no staff member's dismissal),
// as an ordered list: each open step names the operation that finishes it.

const SETUP_CHECKLIST_STEPS = [
    { id: "details", title: "Name the store, choose its country and currency, and add a phone or an email", operationId: "dashboard.settings.store_setup_apply" },
    { id: "product", title: "Add a product of your own and make it active (sample products do not count)", operationId: "dashboard.products.create" },
    { id: "payments", title: "Offer a payment method every buyer in the store's country can use (an invoice reaches only the customers you choose)", operationId: "dashboard.payments.methods_update" },
    { id: "shipping", title: "Set delivery rates or local pickup", operationId: "dashboard.resources.shipping_zones.create" },
    { id: "theme", title: "Publish the theme", operationId: "dashboard.theme.publish" },
    { id: "policy", title: "Link a return and refund policy page", operationId: "dashboard.policies.update" },
    { id: "domain", title: "Set the storefront web address", operationId: "dashboard.settings.platform_update" },
    { id: "order", title: "Place a test order through the storefront's checkout", operationId: "dashboard.resources.orders.create" },
] as const;

/** The shipping step while only Bangladesh's places are missing: an installed app that supplies them loads them, else the store imports its own. */
function bangladeshPlacesStep(app: ReturnType<typeof placesAppOf>) {
    const why = "so buyers there can choose a City and Thana";
    return app
        ? { title: `Load Bangladesh's delivery places (turn on "${app.feature.name}" of the app ${app.name}, ${app.id} feature ${app.feature.id}) ${why}`, operationId: "dashboard.apps.feature_enable" }
        : { title: `Import Bangladesh's delivery places ${why}`, operationId: "dashboard.delivery_locations.import" };
}

const setupChecklistSchema = z.object({
    countryCode: z.string().length(2).openapi({ description: "The store's country (ZZ: none chosen yet)." }),
    setupNeeded: z.boolean().openapi({ description: "The new-store setup step (name, country, currency, time zone) still applies." }),
    done: z.number().int().openapi({ description: "Steps finished." }),
    total: z.number().int().openapi({ description: "Steps in the checklist." }),
    steps: z.array(z.object({
        id: z.enum(["details", "product", "payments", "shipping", "theme", "policy", "domain", "order"]),
        title: z.string(),
        done: z.boolean(),
        operationId: z.string().openapi({ description: "The operation that finishes this step." }),
    })),
    countryApps: countryAppsSchema,
});

const setupChecklistRoute = createRoute({
    method: "get",
    path: "/setup-checklist",
    tags: ["Admin - Dashboard"],
    summary: "What is left to set up before launch",
    description: "The store's launch steps in order, each read from the store's own data, with the operation that finishes each open one. Store-wide: no staff member's dismissal applies.",
    operationId: "dashboard.setup.checklist",
    permission: PERMISSIONS.DASHBOARD_VIEW,
    // Store-wide launch steps (Home's guide without the staff dismissal).
    agent: { limits: { request: 16_384 } },
    when: "Use when asked what is left to set up before launch: the store-wide setup checklist and what each open step needs.",
    responses: { 200: jsonResponse("Setup checklist", successEnvelope(setupChecklistSchema)) },
    onlyErrors: [],
});

app.openapi(setupChecklistRoute, async (c) => {
    const facts = await readSetupSteps(c);
    const steps = SETUP_CHECKLIST_STEPS.map((step) => ({
        ...step,
        // Rates that serve Bangladesh are set, but buyers there have no City and Thana to choose.
        ...(step.id === "shipping" && facts.shippingNeedsPlaces ? bangladeshPlacesStep(facts.placesApp) : {}),
        done: facts.steps[step.id],
    }));
    return ok(c, {
        countryCode: facts.countryCode,
        setupNeeded: facts.setupNeeded,
        done: steps.filter((step) => step.done).length,
        total: steps.length,
        steps,
        countryApps: facts.countryApps,
    });
});

const dismissSetupGuideRoute = createRoute({
    method: "post",
    path: "/setup-guide/dismiss",
    tags: ["Admin - Dashboard"],
    summary: "Dismiss Home's setup guide",
    description: "Hides the setup guide for the signed-in staff member only. Saying it again changes nothing.",
    operationId: "dashboard.home.setup_guide_dismiss",
    // Dismissing or showing the setup guide: one staff member's own preference.
    permission: PERMISSIONS.DASHBOARD_VIEW,
    agent: { exposure: "excluded", reason: "Dismissing the setup guide is the signed-in staff member's own Home preference." },
    responses: { 200: jsonResponse("Setup guide dismissed", successEnvelope(z.object({ dismissed: z.literal(true) }))) },
    onlyErrors: [],
});

app.openapi(dismissSetupGuideRoute, async (c) => {
    await dismissSetupGuide(c.get("db"), requireStaffId(c, "Sign in again."));
    return ok(c, { dismissed: true as const });
});

const showSetupGuideRoute = createRoute({
    method: "post",
    path: "/setup-guide/show",
    tags: ["Admin - Dashboard"],
    summary: "Show Home's setup guide again",
    description: "Brings the setup guide back for the signed-in staff member only (Undo after a dismiss, or Home's menu). Saying it again changes nothing.",
    operationId: "dashboard.home.setup_guide_show",
    permission: PERMISSIONS.DASHBOARD_VIEW,
    agent: { exposure: "excluded", reason: "Showing the setup guide again is the signed-in staff member's own Home preference." },
    responses: { 200: jsonResponse("Setup guide shown", successEnvelope(z.object({ dismissed: z.literal(false) }))) },
    onlyErrors: [],
});

app.openapi(showSetupGuideRoute, async (c) => {
    await showSetupGuide(c.get("db"), requireStaffId(c, "Sign in again."));
    return ok(c, { dismissed: false as const });
});

export { app as adminDashboardRoutes };
