import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
    archivePromotionDraft,
    activatePromotion,
    createPromotionDraft,
    getPromotionAggregate,
    getPromotionOrderUsage,
    listPromotionPage,
    PROMOTION_LIST_SORTS,
    PROMOTION_LIST_VIEWS,
    previewPersistedPromotion,
    pausePromotion,
    updatePromotionDraft,
} from "@scalius/core/modules/promotions";
import { promotionEvaluationCartSchema } from "@scalius/core/modules/promotions/browser";

import { readStoreCurrency } from "@scalius/core/modules/markets";
import { NotFoundError } from "../../utils/api-error";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../schemas/timestamps";
import { created, ok } from "../../utils/api-response";
import type { Database } from "@scalius/database/client";
import { createDiscountBody, serviceRule, serviceUpdate, updateDiscountBody, wireRule, withWireRefusals } from "./discount-wire";

import {
  cappedPaginationSchema,
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../schemas/responses";
import { minorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

// The one discount engine: code and automatic discounts (promotions tables).
const app = adminRouter();
const TAG = "Admin - Discounts";
const idParam = z.object({ id: z.string().trim().min(1).max(180) });
const expectedRevisionField = z.number().int().positive().openapi({
    description: "The discount's `revision` you read; a discount changed since is refused with 409 and nothing changes.",
});
const revisionBody = z.object({ expectedRevision: expectedRevisionField }).strict();

const discountShape = {
    id: z.string(),
    revision: z.number().int().positive(),
    name: z.string(),
    title: z.string().nullable(),
    method: z.enum(["automatic", "code"]),
    status: z.enum(["draft", "active", "paused", "archived"]),
    priority: z.number().int(),
    conflictPolicy: z.literal("best"),
    combinesWith: z.object({ product: z.boolean(), order: z.boolean(), shipping: z.boolean() }),
    startsAt: nullableIsoTimestampSchema,
    endsAt: nullableIsoTimestampSchema,
    timeZone: z.string().openapi({ description: "The schedule's IANA time zone." }),
    maxRedemptions: z.number().int().positive().nullable(),
    maxRedemptionsPerCustomer: z.number().int().positive().nullable(),
    /** The store currency: rule amounts and the spend are in its minor units. */
    currency: z.string().length(3).openapi({ description: "The store currency: rule amounts (amountMinor) and the spend are integer minor units of it." }),
    maxDiscountSpendMinor: minorMoney(z.number().int().positive()).nullable(),
    budgetCurrency: z.string().nullable().openapi({ description: "The spend budget's currency, with maxDiscountSpendMinor." }),
    redemptionCount: z.number().int().nonnegative().openapi({ description: "Orders that used this discount." }),
    customerRedemptionCount: z.number().int().nonnegative(),
    discountSpendMinor: z.number().int().nonnegative().openapi({ description: "Total savings given, in minor units." }),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
    deletedAt: nullableIsoTimestampSchema,
    codes: z.array(z.object({ code: z.string(), isActive: z.boolean() })),
    conditions: z.array(z.object({
        id: z.string(),
        kind: z.enum(["minimum_merchandise_subtotal", "minimum_item_quantity"]),
        config: z.record(z.string(), z.unknown()).openapi({ description: "As `discounts.create` takes it: an amount beside its `currency`." }),
    })),
    effects: z.array(z.object({
        id: z.string(),
        kind: z.enum(["percentage_off", "fixed_amount_off", "free"]),
        target: z.enum(["line", "order", "shipping"]),
        allocation: z.enum(["across", "once"]),
        config: z.record(z.string(), z.unknown()).openapi({ description: "As `discounts.create` takes it: an amount beside its `currency`." }),
    })),
    customerSegmentIds: z.union([z.literal("all"), z.array(z.string())]).openapi({
        description: "Only signed-in customers in any of these customer segments get this discount, or `all`: every customer.",
    }),
};

/** A discount as `discounts.get` reads it; every discount write answers it too (`{ discount }`). */
const DiscountResource = z.object(discountShape).openapi("DiscountResource");
const discountEnvelope = successEnvelope(z.object({ discount: DiscountResource }));

type StoredDiscount = Awaited<ReturnType<typeof getPromotionAggregate>> & object;
const isoOf = (seconds: number | null | undefined) => (typeof seconds === "number" && Number.isFinite(seconds) ? new Date(seconds * 1_000).toISOString() : null);

/** A stored discount as the HTTP contract carries it: every instant ISO 8601, one spelling per field (discount-wire.ts). */
function discountWire<T extends Pick<StoredDiscount, "startsAtEpochSeconds" | "endsAtEpochSeconds" | "createdAtEpochSeconds" | "updatedAtEpochSeconds" | "deletedAtEpochSeconds" | "timezone" | "budgetCurrencyCode" | "conditions" | "effects" | "customerSegmentIds">>(discount: T) {
    const { startsAtEpochSeconds, endsAtEpochSeconds, createdAtEpochSeconds, updatedAtEpochSeconds, deletedAtEpochSeconds, ...rest } = discount;
    return {
        ...wireRule(rest),
        startsAt: isoOf(startsAtEpochSeconds),
        endsAt: isoOf(endsAtEpochSeconds),
        createdAt: isoOf(createdAtEpochSeconds)!,
        updatedAt: isoOf(updatedAtEpochSeconds)!,
        deletedAt: isoOf(deletedAtEpochSeconds),
    };
}

/** The discount as it is now, with its usage; an archived one too. */
async function readDiscount(db: Database, id: string) {
    const discount = await getPromotionAggregate(db, id, { includeDeleted: true });
    if (!discount) throw new NotFoundError("Discount not found");
    const [usage, currency] = await Promise.all([getPromotionOrderUsage(db, discount.id), readStoreCurrency(db)]);
    return { ...discountWire(discount), currency: currency.code, ...usage };
}

const mutationResponse = (description: string) => (jsonResponse(description, discountEnvelope));

app.openapi(createRoute({
    operationId: "dashboard.discounts.list",
    // =============================================
    // Discounts API (SENSITIVE)
    // =============================================
    permission: PERMISSIONS.DISCOUNTS_VIEW,
    // Page-numbered (dashboard-shaped): beta until a cursor list joins the stable API.
    when: "Use when listing or searching discounts and coupon codes, active, scheduled or expired.",
    method: "get",
    path: "/",
    tags: [TAG],
    summary: "List code and automatic discounts",
    description: "One page of discounts, searched (name, title, or a code from its start), filtered by view and sorted on the server. Each row carries its first code only, with `codeCount` for the rest.",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).default(1).openapi({ description: "Page number; reaches the first rows only, as many as `total` counts exactly." }),
            limit: z.coerce.number().int().min(1).max(90).default(50),
            search: z.string().trim().max(120).optional().openapi({ description: "Matches the name or title anywhere, or a code from its start." }),
            view: z.enum(PROMOTION_LIST_VIEWS).optional().openapi({ description: "active: on and started; scheduled: on, starts later; expired: its end has passed." }),
            sort: z.enum(PROMOTION_LIST_SORTS).optional().default("updated"),
            includeDeleted: z.string().optional(),
        }),
    },
    responses: {
        200: jsonResponse("Discounts, most recently updated first unless sorted", successEnvelope(z.object({
            discounts: z.array(z.object(discountShape).extend({
                codeCount: z.number().int().nonnegative().openapi({ description: "Codes the discount has; `codes` holds the first only." }),
            })),
            pagination: cappedPaginationSchema,
        }))),
        ...errorResponses,
    },
}), async (c) => {
    const query = c.req.valid("query");
    const db = c.get("db");
    const [result, currency] = await Promise.all([listPromotionPage(db, {
        page: query.page,
        limit: query.limit,
        search: query.search || undefined,
        view: query.view,
        sort: query.sort,
        includeDeleted: query.includeDeleted === "true",
    }), readStoreCurrency(db)]);
    return ok(c, { ...result, discounts: result.discounts.map((discount) => ({ ...discountWire(discount), currency: currency.code })) });
});

app.openapi(createRoute({
    operationId: "dashboard.discounts.create",
    permission: PERMISSIONS.DISCOUNTS_CREATE,
    agent: { impact: "money" },
    when: "Use when running a sale: percent or taka off, a coupon code or an automatic offer, for a time, some products or some customers. effects [{target order, allocation once, kind percentage_off {basisPoints}}]; code: method code, codes.",
    method: "post",
    path: "/",
    tags: [TAG],
    summary: "Create a draft discount",
    request: { body: jsonBody(createDiscountBody) },
    responses: { 201: mutationResponse("The new draft discount"), 409: conflictResponse, ...errorResponses },
}), async (c) => {
    const db = c.get("db");
    const { id } = await withWireRefusals(() => createPromotionDraft(db, serviceRule(c.req.valid("json"))));
    return created(c, { discount: await readDiscount(db, id) });
});

app.openapi(createRoute({
    operationId: "dashboard.discounts.get",
    permission: PERMISSIONS.DISCOUNTS_VIEW,
    when: "Use when reading one discount's rules, codes and usage.",
    method: "get",
    path: "/{id}",
    tags: [TAG],
    summary: "Get a discount",
    request: { params: idParam },
    responses: { 200: jsonResponse("The discount", discountEnvelope), ...errorResponses },
}), async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    if (!(await getPromotionAggregate(db, id))) throw new NotFoundError("Discount not found");
    return ok(c, { discount: await readDiscount(db, id) });
});

app.openapi(createRoute({
    operationId: "dashboard.discounts.update",
    permission: PERMISSIONS.DISCOUNTS_EDIT,
    agent: { impact: "money", revision: "required" },
    when: "Use when changing a discount: its value, end date, minimum, products, or whether it combines with others such as free shipping.",
    method: "put",
    path: "/{id}",
    tags: [TAG],
    summary: "Change a discount's rules (revision-checked)",
    description: "Send only what changes: a field left out stays as it is, null or an empty list clears it. A list sent (effects, conditions, codes, segments) replaces the stored one.",
    request: { params: idParam, body: jsonBody(updateDiscountBody) },
    responses: { 200: mutationResponse("The discount as updated"), 409: conflictResponse, ...errorResponses },
}), async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await withWireRefusals(() => updatePromotionDraft(db, id, serviceUpdate(c.req.valid("json"))));
    return ok(c, { discount: await readDiscount(db, id) });
});

app.openapi(createRoute({
    operationId: "dashboard.discounts.preview",
    permission: PERMISSIONS.DISCOUNTS_VIEW,
    agent: { risk: "read", revision: "required" },
    when: "Use when testing what a saved discount gives a sample cart before relying on it.",
    method: "post",
    path: "/{id}/preview",
    tags: [TAG],
    summary: "Preview a saved discount against a cart",
    request: {
        params: idParam,
        body: jsonBody(z.object({
            expectedRevision: expectedRevisionField,
            customerId: z.string().trim().min(1).max(180).nullable().optional().openapi({
                description: "Preview as this customer, signed in: their usage and customer segments. Without one, a discount limited to segments does not apply.",
            }),
            cart: promotionEvaluationCartSchema,
        }).strict()),
    },
    responses: {
        200: jsonResponse("Deterministic evaluation", successEnvelope(z.object({
            evaluatorVersion: z.number().int().positive(),
            applied: z.unknown().nullable(),
            rejected: z.array(z.unknown()),
            unmatchedCodes: z.array(z.string()),
            assumedActive: z.boolean(),
            promotionRevision: z.number().int().positive(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
}), async (c) => {
    const body = c.req.valid("json");
    return ok(c, await previewPersistedPromotion(c.get("db"), {
        promotionId: c.req.valid("param").id,
        expectedRevision: body.expectedRevision,
        customerId: body.customerId ?? null,
        cart: body.cart,
    }));
});

for (const [command, summary, agent, when, run] of [
    ["activate", "Activate a discount", { impact: "money", revision: "required" }, "Use when turning a draft or paused discount or coupon code on.", activatePromotion],
    ["pause", "Deactivate a discount", { revision: "required" }, "Use when turning an active discount or coupon code off.", pausePromotion],
] as const) {
    app.openapi(createRoute({
        operationId: `dashboard.discounts.${command}`,
        permission: PERMISSIONS.DISCOUNTS_TOGGLE_STATUS,
        agent,
        when,
        method: "post",
        path: `/{id}/${command}`,
        tags: [TAG],
        summary,
        request: { params: idParam, body: jsonBody(revisionBody) },
        responses: { 200: mutationResponse(summary), 409: conflictResponse, ...errorResponses },
    }), async (c) => {
        const db = c.get("db");
        const { id } = c.req.valid("param");
        await run(db, id, c.req.valid("json").expectedRevision);
        return ok(c, { discount: await readDiscount(db, id) });
    });
}

app.openapi(createRoute({
    operationId: "dashboard.discounts.archive",
    permission: PERMISSIONS.DISCOUNTS_DELETE,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when deleting a discount or coupon code (orders keep their history).",
    method: "delete",
    path: "/{id}",
    tags: [TAG],
    summary: "Archive a discount (kept for order history)",
    description: "The discount stops applying and leaves the list; orders that used it keep it. Answers the archived discount.",
    request: {
        params: idParam,
        query: z.object({ expectedRevision: z.coerce.number().int().positive().openapi({ description: "The discount's `revision` you read; a discount changed since is refused with 409 and nothing changes." }) }),
    },
    responses: { 200: mutationResponse("The archived discount"), 409: conflictResponse, ...errorResponses },
}), async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await archivePromotionDraft(db, id, c.req.valid("query").expectedRevision);
    return ok(c, { discount: await readDiscount(db, id) });
});

export { app as adminDiscountRoutes };
