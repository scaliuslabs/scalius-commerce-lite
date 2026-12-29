// Manual order quotes, creation and COD amendments.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import type { Context } from "hono";
import {
    buildAppPaymentReviewHoldInsert,
    recordedPaymentLines,
    confirmManualOrderAmendment,
    createManualOrder,
    previewManualOrderAmendment,
    quoteManualOrder,
    quoteManualOrderPlacement,
    type ManualOrderPlacementQuoteInput,
    createOrderObjectSchema,
    quoteManualOrderSchema,
    previewManualOrderAmendmentSchema,
    confirmManualOrderAmendmentObjectSchema,
    refineDeliveryLine,
    listOrderHolds,
    planPointOfSaleTenders,
    type CreateOrderInput,
} from "@scalius/core/modules/orders";
import { ok, created } from "../../../utils/api-response";
import {
  idResponse,
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../../schemas/responses";

import { listActiveCheckoutRegistrations } from "@scalius/core/modules/plugins";
import { createManualOrderAppFunctions, validateCheckoutAttributes } from "@scalius/core/modules/checkout";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { unitsLeftSql } from "@scalius/core/modules/order-kernel";
import { CHECKOUT_ATTRIBUTE_TYPES, checkoutAttributeFields } from "@scalius/shared/plugins/buyer-ui";
import { offeredChoices } from "@scalius/shared/plugins/checkout-attribute-values";
import { localizedAppName, pluginTextChain } from "@scalius/shared/plugins/manifest-text";
import { storefrontUiSlotsOn } from "@scalius/shared/plugins/storefront-protocol";
import type { Database } from "@scalius/database/client";
import { orderItems, orders } from "@scalius/database/schema";
import type { RecordedPaymentVia } from "@scalius/shared/payment-terms";
import { recordOrderPayment } from "@scalius/core/modules/payments";
import { minorMoney } from "@scalius/shared/money-field";
import { eq } from "drizzle-orm";
import { autoFulfilAfterResponse } from "../../../background/auto-fulfil";
import { notificationSender } from "../../../background/notification-sender";
import { sendOrderNotification } from "../../../utils/order-notifications";
import { deliveryChangeSchema } from "./delivery-change";
import { resolveCanonicalIdempotencyKey } from "../idempotency-key";
import { createCheckoutAppFunctions } from "../../../plugins/checkout-functions";
import { getOptionalExecutionContext } from "../../../utils/execution-context";
import { requestAppProviders } from "../../../plugins/providers/app-providers";
import { requestCourierProviders } from "../../../plugins/providers/courier";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { readMasterSecret } from "@scalius/shared/runtime-secrets";
import { workerCacheHint } from "@scalius/shared/worker-cache-hint";
import { requestActorId, requestStaffId, requireActorId, requireRecordPayment } from "../request-actor";
import { handOverOrderLines } from "./fulfilments";
import { ValidationError } from "../../../utils/api-error";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

/**
 * The apps' checkout functions for a staff order (channel "admin"): one
 * indexed registration read (functions and payment providers, so a payment
 * app's purchase options are offered as at checkout); none active means no
 * app work.
 */
async function manualOrderApps(env: Env, ctx: ExecutionContext | undefined, db: Database, language?: string | null, registrations?: Awaited<ReturnType<typeof listActiveCheckoutRegistrations>>) {
    return createCheckoutAppFunctions({ env, ctx, db, registrations: registrations ?? await listActiveCheckoutRegistrations(db), buyerRequest: null, ...(language ? { language } : {}) });
}

const manualOrderRequestKeySchema = z.uuid("A valid manual-order request key is required");
const manualOrderIdempotencyHeadersSchema = z.object({
    "idempotency-key": manualOrderRequestKeySchema.optional().openapi({
        description: "Standard retry key. May replace body.requestKey; if both are sent they must match.",
    }),
});
/** When a past order was placed; both order creates take it, and no buyer's route does. */
export const pastOrderDateSchema = z.string().datetime({ offset: true }).optional().openapi({
    description: "A past order, from another shop: when it was placed, at most ten years ago. It counts on that day, takes no stock and its buyer is not written to. No downloads, gift cards or in-person sale.",
});
// Staff orders are channel "admin"; only the app API attributes an order to an app.
const createOrderRequestSchema = createOrderObjectSchema.omit({ channel: true }).extend({
    requestKey: manualOrderRequestKeySchema.optional(),
    placedAt: pastOrderDateSchema,
    notifyCustomer: z.boolean().optional().openapi({ description: "Send the customer the confirmed order (order_confirmed): what they bought, what is paid and what is due. Default false." }),
}).superRefine(refineDeliveryLine);

// ─── POST / (Create) ────────────────────────────────────────────────────────

/** An amount the quote returns: integer minor units of its `currencyCode`. */
const quoteMinor = (description?: string) => {
    const amount = minorMoney(z.number().int().nonnegative(), "named");
    return description ? amount.openapi({ description }) : amount;
};

const manualOrderQuoteSchema = z.object({
    currencyCode: z.string(),
    decimalPlaces: z.number().int().min(0).max(3),
    subtotalMinor: quoteMinor(),
    shippingMinor: quoteMinor(),
    discountMinor: quoteMinor("The staff discount and the apps' discounts."),
    taxMinor: quoteMinor(),
    totalMinor: quoteMinor("Send it as dashboard.orders.create's expectedTotalMinor so a total that moved since is refused."),
    taxLabel: z.string(),
    pricesIncludeTax: z.boolean(),
    taxEnabled: z.boolean(),
    settingsVersion: z.number().int().nonnegative(),
    lines: z.array(z.object({
        index: z.number().int().nonnegative(),
        productId: z.string(),
        variantId: z.string(),
        quantity: z.number().int().positive(),
        unitPriceMinor: quoteMinor(),
        lineSubtotalMinor: quoteMinor("The line's gross amount: units times price."),
    })),
    appDiscounts: z.array(z.object({
        appId: z.string(),
        appName: z.string(),
        title: z.string(),
        amountMinor: quoteMinor("Off the items."),
        shippingMinor: quoteMinor("Off delivery."),
    })).optional().openapi({
        description: "Installed apps' discounts (checkout functions), applied after the staff discount and included in discountMinor. Amendment previews carry none.",
    }),
    charges: z.array(z.object({
        appId: z.string(),
        key: z.string(),
        title: z.string(),
        amountMinor: quoteMinor("As charged: with its tax where prices include tax."),
        taxMinor: quoteMinor(),
    })).openapi({ description: "Installed apps' charges (a cash fee, a gift box), each in totalMinor and a row of its own; no discount reaches them. An amendment keeps the ones the order has." }),
});

const manualOrderAmendmentPreviewSchema = manualOrderQuoteSchema.extend({
    orderId: z.string(),
    expectedVersion: z.number().int().min(1),
    resultingVersion: z.number().int().min(2),
    balanceDueMinor: quoteMinor("What is left to collect once amended."),
    deliveryChange: deliveryChangeSchema.nullable(),
    quoteFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

const manualOrderAmendmentResultSchema = z.object({
    id: z.string(),
    version: z.number().int().min(2),
    totalMinor: minorMoney(z.number().int().nonnegative(), "order"),
    balanceDueMinor: minorMoney(z.number().int().nonnegative(), "order"),
});

const quoteManualOrderRoute = createRoute({
    operationId: "dashboard.orders.quote",
    permission: PERMISSIONS.ORDERS_CREATE,
    agent: { risk: "read" },
    when: "Use when previewing the totals and tax of a manual order before placing it.",
    method: "post",
    path: "/quote",
    tags: ["Admin - Orders"],
    summary: "Preview authoritative money and tax for a manual order",
    request: { body: jsonBody(quoteManualOrderSchema) },
    responses: { 200: jsonResponse("Authoritative manual-order quote", successEnvelope(manualOrderQuoteSchema)) },
    errors: [503],
});

app.openapi(quoteManualOrderRoute, async (c) => {
    const db = c.get("db");
    const apps = await manualOrderApps(c.env, getOptionalExecutionContext(c) as ExecutionContext | undefined, db);
    const data = c.req.valid("json");
    // The apps' answers staff gave, checked against their declarations; the apps' functions see them.
    const attributes = data.attributes ? validateCheckoutAttributes(apps, data.attributes) : undefined;
    const quote = await quoteManualOrder(db, { ...data, ...(attributes ? { attributes } : {}) }, {
        apps: createManualOrderAppFunctions(db, apps),
        appProviders: requestAppProviders(c),
    });
    return ok(c, quote);
});

const appFieldsRoute = createRoute({
    operationId: "dashboard.orders.app_fields",
    permission: PERMISSIONS.ORDERS_CREATE,
    agent: { risk: "read" },
    when: "Use when a manual order needs the installed apps' checkout answers, such as a delivery day and window.",
    method: "post",
    path: "/app-fields",
    tags: ["Admin - Orders"],
    summary: "The active apps' checkout questions for a staff order",
    description: "What the order form asks so the apps' checkout rules can pass on a staff order (their `cart.validate` runs on it, as at checkout): every question an app's checkout block draws, with the choices it computes now (open delivery days and windows), then every required one it declares. Labels in `language`. Reads only.",
    request: {
        body: jsonBody(z.object({
            attributes: z.record(z.string().max(160), z.string().max(500)).optional().openapi({ description: "The answers so far (`<app id>.<key>`): a later question's choices may follow an earlier answer." }),
            language: z.enum(["en", "bn"]).optional().openapi({ description: "The staff member's dashboard language." }),
        }).strict()),
    },
    responses: {
        200: jsonResponse("The apps' questions, in the order checkout draws them", successEnvelope(z.object({
            fields: z.array(z.object({
                appId: z.string(),
                appName: z.string(),
                key: z.string().openapi({ description: "`<app id>.<key>`: the answer's name in `attributes`." }),
                label: z.string(),
                help: z.string().nullable(),
                type: z.enum(CHECKOUT_ATTRIBUTE_TYPES),
                required: z.boolean(),
                maxLength: z.number().int().nullable(),
                choices: z.array(z.object({ value: z.string(), label: z.string() })).openapi({ description: "Declared choices, or those the app computed now; empty for free text." }),
            })),
        }))),
    },
});

app.openapi(appFieldsRoute, async (c) => {
    const db = c.get("db");
    const { attributes = {}, language } = c.req.valid("json");
    const registrations = await listActiveCheckoutRegistrations(db);
    const apps = await manualOrderApps(c.env, getOptionalExecutionContext(c) as ExecutionContext | undefined, db, language ?? null, registrations);
    const declared = apps.attributes ?? [];
    if (declared.every((app) => app.fields.length === 0)) return ok(c, { fields: [] });
    const store = await readStoreCurrency(db);
    // The checkout slots' blocks, run as the buyer's checkout runs them, without a cart: the app computes its choices.
    const blocks = await apps.buyerUi?.({ targets: storefrontUiSlotsOn("checkout"), currency: store.code, cart: null, attributes, ...(language ? { language } : {}) }) ?? [];
    // Each app's name in the staff member's language, as its questions are.
    const words = { locale: apps.language ?? language ?? "en", defaultLocale: registrations[0]?.storeLocale ?? "en" };
    const names = new Map(registrations.map(({ installation }) => [
        installation.pluginId,
        localizedAppName(installation.manifest.name, pluginTextChain(installation.manifest.translations, words)),
    ]));
    const fields = checkoutAttributeFields(blocks, declared).map(({ appId, key, attribute, choices }) => ({
        appId,
        appName: names.get(appId) ?? appId,
        key,
        label: attribute.label,
        help: attribute.help ?? null,
        type: attribute.type,
        required: attribute.required === true,
        maxLength: attribute.maxLength ?? null,
        // Computed days in the staff member's language, a computed choice under its declared label (as at checkout).
        choices: offeredChoices(attribute, choices, apps.language ?? language ?? "en") ?? [...(attribute.choices ?? [])],
    }));
    return ok(c, { fields });
});

const previewManualOrderAmendmentRoute = createRoute({
    operationId: "dashboard.orders.amendment_preview",
    permission: PERMISSIONS.ORDERS_EDIT,
    agent: { risk: "read", revision: "required" },
    when: "Use when changing what is in a placed, unshipped cash on delivery order: add one more item, swap or exchange a size, a quantity, a price. Previews the new totals first.",
    method: "post",
    path: "/{id}/amendments/preview",
    tags: ["Admin - Orders"],
    summary: "Preview a guarded manual COD order amendment",
    request: { params: z.object({ id: z.string() }), body: jsonBody(previewManualOrderAmendmentSchema) },
    responses: { 200: jsonResponse("Authoritative amended money and tax preview", successEnvelope(manualOrderAmendmentPreviewSchema)) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(previewManualOrderAmendmentRoute, async (c) => {
    const result = await previewManualOrderAmendment(
        c.get("db"),
        c.req.valid("param").id,
        c.req.valid("json"),
        { appProviders: requestAppProviders(c) },
    );
    return ok(c, result);
});

const confirmManualOrderAmendmentRoute = createRoute({
    operationId: "dashboard.orders.amendment_confirm",
    permission: PERMISSIONS.ORDERS_EDIT,
    agent: { impact: "money", idempotency: "required", revision: "required" },
    when: "Use when applying a previewed change (items added, swapped or taken out, a price) to a cash on delivery order.",
    method: "post",
    path: "/{id}/amendments",
    tags: ["Admin - Orders"],
    summary: "Confirm an idempotent guarded manual COD order amendment",
    request: {
        params: z.object({ id: z.string() }),
        headers: manualOrderIdempotencyHeadersSchema,
        body: jsonBody(confirmManualOrderAmendmentObjectSchema.partial({ requestKey: true }).extend({
            notifyCustomer: z.boolean().optional().openapi({ description: "Send the customer the updated order (order_updated). Default false." }),
        }).superRefine(refineDeliveryLine)),
    },
    responses: { 200: jsonResponse("Amendment committed or exact idempotent replay", successEnvelope(manualOrderAmendmentResultSchema)) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(confirmManualOrderAmendmentRoute, async (c) => {
    const { requestKey: bodyRequestKey, notifyCustomer, ...payload } = c.req.valid("json");
    const requestKey = resolveCanonicalIdempotencyKey(
        c.req.valid("header")["idempotency-key"],
        bodyRequestKey,
        "requestKey",
    );
    const result = await confirmManualOrderAmendment(
        c.get("db"),
        c.req.valid("param").id,
        { ...payload, requestKey },
        requireActorId(c, "Sign in again to change the order."),
        { appProviders: requestAppProviders(c) },
    );

    // The customer gets the updated order when staff chose to tell them (once per amendment).
    if (notifyCustomer) {
        await sendOrderNotification({
            db: c.get("db"),
            send: notificationSender(c),
            orderId: result.id,
            notificationType: "order_updated",
            dedupeKey: `order_updated:${result.id}:${result.version}`,
            source: "orders-amendment",
        });
    }
    return ok(c, {
        id: result.id,
        version: result.version,
        totalMinor: result.totalMinor,
        balanceDueMinor: result.balanceDueMinor,
    });
});

const createOrderRoute = createRoute({
    operationId: "dashboard.orders.create",
    permission: PERMISSIONS.ORDERS_CREATE,
    agent: { impact: "money", idempotency: "required" },
    when: "Use when staff take a manual order with the dashboard form (decimal prices); prefer dashboard.resources.orders.create for a customer's COD order.",
    method: "post",
    path: "/",
    tags: ["Admin - Orders"],
    summary: "Create a new order (admin)",
    request: { headers: manualOrderIdempotencyHeadersSchema, body: jsonBody(createOrderRequestSchema) },
    responses: {
        201: jsonResponse("Order created", idResponse),
        // Another request owns this creation, or the customer record changed while the order was placed.
    },
    errors: [409, 503],
});

app.openapi(createOrderRoute, async (c) => {
    const { requestKey: bodyRequestKey, notifyCustomer, ...payload } = c.req.valid("json");
    const requestKey = resolveCanonicalIdempotencyKey(
        c.req.valid("header")["idempotency-key"],
        bodyRequestKey,
        "requestKey",
    );
    const { response } = await placeManualOrder(c, { ...payload, requestKey });
    // After its payment, so the message says what is paid; once per order, however often the request is repeated.
    if (notifyCustomer) {
        await sendOrderNotification({
            db: c.get("db"),
            send: notificationSender(c),
            orderId: response.id,
            notificationType: "order_confirmed",
            dedupeKey: `order_confirmed:${response.id}:placed`,
            source: "orders-create",
        });
    }
    return created(c, response);
});

/**
 * Places a staff or app order with the apps' checkout functions, then runs
 * their advisory risk checks after the commit (never on a replay). Shared by
 * `dashboard.orders.create` and `dashboard.resources.orders.create`.
 * `attributes` are checked against the apps' declared checkout fields.
 */
export async function placeManualOrder(c: Context<{ Bindings: Env }>, data: CreateOrderInput) {
    if (data.paid || data.pointOfSale) requireRecordPayment(c);
    const db = c.get("db");
    const actor = requireActorId(c, "Sign in again to place the order.");
    const ctx = getOptionalExecutionContext(c) as ExecutionContext | undefined;
    const apps = await manualOrderApps(c.env, ctx, db);
    const attributes = data.attributes ? validateCheckoutAttributes(apps, data.attributes) : undefined;
    if (data.paid && data.pointOfSale) throw new ValidationError("An in-person sale is paid by its tenders: send pointOfSale without paid.");
    // Mark as paid, or an in-person sale: placed with the payment method
    // `manual` (no invoice, no terms), its payments recorded right after.
    const placed = data.pointOfSale ? { ...data, channel: "pos" as const } : data;
    const { response, committed } = await createManualOrder(db, { ...placed, ...(attributes ? { attributes } : {}) }, actor, {
        apps: createManualOrderAppFunctions(db, apps),
        appProviders: requestAppProviders(c),
        ...(data.shippingMinor === "store" ? { calculatedRates: calculatedRates(c) } : {}),
        // Apps and agents invoice only while the store offers invoices; staff always may.
        automated: Boolean(c.get("pluginPrincipal") || c.get("agentPrincipal")),
    });
    // A replay records it too: the payment's own key makes a second record a no-op.
    if (data.paid) await recordPaidOnPlacement(c, db, response.id, data.requestKey, data.paid);
    // A replay completes a sale a lost response left part-done: every step is keyed.
    if (data.pointOfSale) await completePointOfSale(c, db, response.id, data.requestKey, data.pointOfSale);
    // Apps' risk checks run from the order.created event (ctx.orders), never on this request.
    return { response, committed };
}

/** The courier apps that price an option themselves, as checkout asks them: for the store's own delivery price. */
const calculatedRates = (c: Context<{ Bindings: Env }>) => ({
    couriers: requestCourierProviders(c),
    masterSecret: readMasterSecret(c.env) ?? undefined,
    cache: workerCacheHint(c.env, "courier-rates", 600) ?? undefined,
    credentialEncryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
});

/**
 * Prices an order as `placeManualOrder` would place it now, with the same
 * apps and providers, and writes nothing (the stable `orders.quote`).
 */
export async function quoteManualOrderPlacementOfRequest(c: Context<{ Bindings: Env }>, data: ManualOrderPlacementQuoteInput) {
    const db = c.get("db");
    const apps = await manualOrderApps(c.env, getOptionalExecutionContext(c) as ExecutionContext | undefined, db);
    const attributes = data.attributes ? validateCheckoutAttributes(apps, data.attributes) : undefined;
    return quoteManualOrderPlacement(db, { ...data, ...(attributes ? { attributes } : {}) }, {
        apps: createManualOrderAppFunctions(db, apps),
        appProviders: requestAppProviders(c),
        ...(data.shippingMinor === "store" ? { calculatedRates: calculatedRates(c) } : {}),
    });
}

/** Records one payment received as the order was placed, with its timeline line (and an app's review hold) in its batch. */
async function recordPlacementPayment(
    c: Context<{ Bindings: Env }>,
    db: Database,
    orderId: string,
    payment: { requestKey: string; amountMinor: number; via: RecordedPaymentVia; reference: string | null },
) {
    const appPrincipal = c.get("pluginPrincipal");
    const actingStaffId = requestStaffId(c);
    return recordOrderPayment(db, {
        orderId,
        amountMinor: payment.amountMinor,
        via: payment.via,
        reference: payment.reference,
        note: null,
        recordedBy: appPrincipal ? `app:${appPrincipal.pluginId}` : `staff:${actingStaffId ?? "unknown"}`,
        requestKey: payment.requestKey,
        // The order stands already: a transaction that paid another one too never leaves this one unpaid.
        allowReusedReference: true,
        timelineLines: (line) => recordedPaymentLines(db, {
            orderId,
            // An app's line names the app (app:<id>), never its approving admin.
            actorId: requestActorId(c),
            amountMinor: payment.amountMinor,
            via: payment.via,
            reference: payment.reference,
            ...(appPrincipal ? { appId: appPrincipal.pluginId } : {}),
        }, line),
        ...(appPrincipal ? {
            reviewHold: ({ paymentId, landed }) => buildAppPaymentReviewHoldInsert(db, {
                orderId,
                paymentId,
                pluginId: appPrincipal.pluginId,
                appName: appPrincipal.pluginName,
                landed,
            }),
        } : {}),
    });
}

/**
 * Records the payment of an order placed as paid: its whole balance, keyed by
 * the order's request key, with its timeline line in the same batch; then
 * hands over its downloads and gift cards. An app's word moves no money, so
 * an app-placed order waits for staff review before they go out.
 */
async function recordPaidOnPlacement(
    c: Context<{ Bindings: Env }>,
    db: Database,
    orderId: string,
    requestKey: string,
    paid: NonNullable<CreateOrderInput["paid"]>,
): Promise<void> {
    const order = await db.select({ balanceDueMinor: orders.balanceDueMinor }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) return;
    const result = await recordPlacementPayment(c, db, orderId, {
        requestKey: `${requestKey}:paid`,
        // A replay after the payment landed: the key returns the first record, whatever is due now.
        amountMinor: Math.max(order.balanceDueMinor, 1),
        via: paid.via,
        reference: paid.reference ?? null,
    }).catch((error: unknown) => {
        // Already paid (a replay whose first payment used another amount): nothing more to record.
        if (order.balanceDueMinor <= 0) return null;
        throw error;
    });
    if (result && !result.replayed && result.paymentStatus === "paid") await autoFulfilAfterResponse(c, db, orderId, "paid-manual-order");
}

/**
 * Completes an in-person sale its create committed: records each tender (less
 * the change) as a payment of its `via`, keyed by the sale's request key and
 * the tender's position, then hands every picked-up and performed line over
 * at the sale's counter, which delivers the order and deducts its stock at
 * that location (ledger v2). Every step is keyed, so a replay after a lost
 * response finishes what is left and repeats nothing. An order an app's
 * payment put on review (gift cards or downloads still owed) waits for staff
 * before anything is handed over.
 */
async function completePointOfSale(
    c: Context<{ Bindings: Env }>,
    db: Database,
    orderId: string,
    requestKey: string,
    sale: NonNullable<CreateOrderInput["pointOfSale"]>,
): Promise<void> {
    const order = await db.select({ totalAmountMinor: orders.totalAmountMinor }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) return;
    // The plan the create checked, from the order's committed total.
    for (const payment of planPointOfSaleTenders(sale, order.totalAmountMinor).payments) {
        await recordPlacementPayment(c, db, orderId, {
            requestKey: `${requestKey}:pos:tender:${payment.index}`,
            amountMinor: payment.amountMinor,
            via: payment.via,
            reference: payment.reference,
        });
    }
    const holds = (await listOrderHolds(db, [orderId])).get(orderId) ?? [];
    if (holds.some((hold) => hold.releasedAt === null)) return;
    const lines = await db.select({ type: orderItems.fulfillmentType, left: unitsLeftSql() })
        .from(orderItems).where(eq(orderItems.orderId, orderId)).all();
    for (const kind of ["pickup", "service"] as const) {
        if (!lines.some((line) => line.type === kind && line.left > 0)) continue;
        await handOverOrderLines(c, orderId, { requestKey: `${requestKey}:pos:${kind}`, kind });
    }
    // Gift cards and downloads of a settled sale go out now.
    await autoFulfilAfterResponse(c, db, orderId, "pos-sale");
}

export { app as adminOrderCreateRoutes };
