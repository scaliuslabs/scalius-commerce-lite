import { z } from "zod";
import { isIncrementMultipleMinor, MAX_MINOR_AMOUNT, priceIncrementMessage } from "@scalius/shared/money";
import { isValidTimeZone } from "@scalius/shared/commerce-time";
import { PROMOTION_CONDITION_CONFIG_MAX_LENGTH, PROMOTION_EFFECT_CONFIG_MAX_LENGTH } from "@scalius/database/schema";
import { currentStoreTimeZone } from "../../utils/store-time-zone";

import { checkPromotionRule, PROMOTION_CUSTOMER_SEGMENT_LIMIT, PROMOTION_SCOPE_LIMIT } from "./promotions.evaluator";
import { minorMoney } from "@scalius/shared/money-field";

const currencyCodeSchema = z.string().regex(/^[A-Z]{3}$/u);
const positiveMinorSchema = minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "named");
const scopeIdsSchema = z.array(z.string().trim().min(1).max(160))
    .max(PROMOTION_SCOPE_LIMIT)
    .transform((ids) => Array.from(new Set(ids)));
/** Limit a product discount (or a requirement) to these products/collections. */
const scopeShape = {
    productIds: scopeIdsSchema.optional(),
    collectionIds: scopeIdsSchema.optional(),
};

export const promotionCodeInputSchema = z.object({
    code: z.string()
        .trim()
        .min(3)
        .max(50)
        .regex(/^[A-Za-z0-9_-]+$/u, "Codes may contain letters, numbers, underscores, and hyphens only.")
        .transform((code) => code.toUpperCase()),
    isActive: z.boolean().default(true),
}).strict();

export const promotionConditionInputSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("minimum_merchandise_subtotal"),
        config: z.object({
            amountMinor: positiveMinorSchema,
            currencyCode: currencyCodeSchema,
            ...scopeShape,
            /** Minimum for the discount's bundled free shipping, after its savings. */
            shippingOnly: z.boolean().optional(),
        }).strict(),
    }).strict(),
    z.object({
        kind: z.literal("minimum_item_quantity"),
        config: z.object({ quantity: z.number().int().positive().max(1_000_000), ...scopeShape }).strict(),
    }).strict(),
]);

const effectBaseShape = {
    target: z.enum(["line", "order", "shipping"]),
    allocation: z.enum(["across", "once"]),
};

export const promotionEffectInputSchema = z.discriminatedUnion("kind", [
    z.object({
        ...effectBaseShape,
        kind: z.literal("percentage_off"),
        config: z.object({
            basisPoints: z.number().int().min(1).max(10_000),
            ...scopeShape,
            buy: z.object({
                quantity: z.number().int().positive().max(10_000).optional(),
                amountMinor: positiveMinorSchema.optional(),
                currencyCode: currencyCodeSchema.optional(),
                ...scopeShape,
            }).strict().refine(
                (buy) => (buy.quantity === undefined) !== (buy.amountMinor === undefined)
                    && (buy.amountMinor === undefined) === (buy.currencyCode === undefined),
                "Set either a quantity or an amount the customer buys.",
            ).optional(),
            getQuantity: z.number().int().positive().max(10_000).optional(),
            maxUsesPerOrder: z.number().int().positive().max(10_000).optional(),
        }).strict(),
    }).strict(),
    z.object({
        ...effectBaseShape,
        kind: z.literal("fixed_amount_off"),
        config: z.object({
            amountMinor: positiveMinorSchema,
            currencyCode: currencyCodeSchema,
            ...scopeShape,
            eachItem: z.boolean().optional(),
        }).strict(),
    }).strict(),
    z.object({
        kind: z.literal("free"),
        target: z.literal("shipping"),
        allocation: z.literal("once"),
        config: z.object({ maxRateMinor: positiveMinorSchema.optional(), excludedProfileIds: z.array(z.string().trim().min(1).max(128)).max(20).optional() }).strict(),
    }).strict(),
]);

const promotionRuleShape = {
    name: z.string().trim().min(1).max(160),
    title: z.string().trim().min(1).max(200).nullable().optional()
        .transform((title) => title ?? null),
    method: z.enum(["automatic", "code"]),
    priority: z.number().int().min(0).max(10_000).default(100),
    conflictPolicy: z.literal("best").default("best"),
    /** Which other discount classes may apply to the same order (both sides must allow it). */
    combinesWith: z.object({
        product: z.boolean(),
        order: z.boolean(),
        shipping: z.boolean(),
    }).strict().default({ product: false, order: false, shipping: false }),
    /** When it starts and ends: ISO 8601 date-times (null: now, never). */
    startsAt: z.iso.datetime({ offset: true }).nullable().default(null),
    endsAt: z.iso.datetime({ offset: true }).nullable().default(null),
    /** The schedule's zone: the store's (Settings → Store details) unless the form sends one. */
    timezone: z.string().trim().min(1).max(80).default(() => currentStoreTimeZone()),
    maxRedemptions: z.number().int().positive().nullable().default(null),
    maxRedemptionsPerCustomer: z.number().int().positive().nullable().default(null),
    maxDiscountSpendMinor: positiveMinorSchema.nullable().default(null),
    budgetCurrencyCode: currencyCodeSchema.nullable().default(null),
    codes: z.array(promotionCodeInputSchema).max(90).default([]),
    conditions: z.array(promotionConditionInputSchema).max(20).default([]),
    /** One value; a product or order value may add free shipping as a second effect. */
    effects: z.array(promotionEffectInputSchema).min(1).max(2),
    /**
     * Only signed-in customers in any of these saved segments (checked when
     * the buyer checks out); empty means every customer.
     */
    customerSegmentIds: z.array(z.string().trim().min(1).max(40))
        .max(PROMOTION_CUSTOMER_SEGMENT_LIMIT)
        .default([]),
} as const;

export interface PromotionAmountIssue {
    path: (string | number)[];
    message: string;
}

/**
 * Every amount a merchant enters (a fixed discount, a minimum, a Buy X
 * amount, a budget) is a multiple of its currency's price increment (the
 * store's for the store currency; a BDT store's default: whole taka).
 */
export function promotionAmountIssues(
    rule: Parameters<typeof checkPromotionRule>[0],
    priceIncrementFor: (currencyCode: string) => number,
): PromotionAmountIssue[] {
    const issues: PromotionAmountIssue[] = [];
    const check = (amountMinor: number | null | undefined, currencyCode: string | null | undefined, path: (string | number)[]) => {
        if (amountMinor == null || !currencyCode) return;
        const increment = priceIncrementFor(currencyCode);
        if (!isIncrementMultipleMinor(amountMinor, increment)) {
            issues.push({ path, message: priceIncrementMessage(currencyCode, increment) });
        }
    };
    rule.conditions.forEach((condition, index) => {
        if (condition.kind === "minimum_merchandise_subtotal") {
            check(condition.config.amountMinor, condition.config.currencyCode, ["conditions", index, "config", "amountMinor"]);
        }
    });
    rule.effects.forEach((effect, index) => {
        if (effect.kind === "fixed_amount_off") {
            check(effect.config.amountMinor, effect.config.currencyCode, ["effects", index, "config", "amountMinor"]);
        } else if (effect.kind === "percentage_off" && effect.config.buy) {
            check(effect.config.buy.amountMinor, effect.config.buy.currencyCode, ["effects", index, "config", "buy", "amountMinor"]);
        }
    });
    check(rule.maxDiscountSpendMinor, rule.budgetCurrencyCode, ["maxDiscountSpendMinor"]);
    return issues;
}

function refinePromotionRule(
    rule: Parameters<typeof checkPromotionRule>[0] & { startsAt: string | null; endsAt: string | null; timezone: string; customerSegmentIds: string[] },
    context: z.RefinementCtx,
): void {
    checkPromotionRule(rule, context);
    // The stored config's size bound (the row's CHECK): refuse here, never at the database.
    const tooLong = "This discount lists too many products and collections to save. Target a collection instead.";
    rule.conditions.forEach((condition, index) => {
        if (JSON.stringify(condition.config).length > PROMOTION_CONDITION_CONFIG_MAX_LENGTH) {
            context.addIssue({ code: "custom", path: ["conditions", index, "config"], message: tooLong });
        }
    });
    rule.effects.forEach((effect, index) => {
        if (JSON.stringify(effect.config).length > PROMOTION_EFFECT_CONFIG_MAX_LENGTH) {
            context.addIssue({ code: "custom", path: ["effects", index, "config"], message: tooLong });
        }
    });
    if (rule.startsAt !== null && rule.endsAt !== null && Date.parse(rule.endsAt) <= Date.parse(rule.startsAt)) {
        context.addIssue({ code: "custom", path: ["endsAt"], message: "The end date must be after the start date." });
    }
    if (new Set(rule.customerSegmentIds).size !== rule.customerSegmentIds.length) {
        context.addIssue({ code: "custom", path: ["customerSegmentIds"], message: "Choose each customer segment once." });
    }
    if (!isValidTimeZone(rule.timezone)) {
        context.addIssue({ code: "custom", path: ["timezone"], message: "Use a valid time zone, such as Europe/London." });
    }
}

export const createPromotionDraftSchema = z.object(promotionRuleShape)
    .strict()
    .superRefine(refinePromotionRule);

/** A whole rule as an edit leaves it: the stored one under what the request names (`updatePromotionDraft`). */
export const updatePromotionDraftSchema = z.object({
    expectedRevision: z.number().int().positive(),
    ...promotionRuleShape,
}).strict().superRefine(refinePromotionRule);

export type CreatePromotionDraftInput = z.input<typeof createPromotionDraftSchema>;
/** What an edit names: a field left out (or undefined) stays as stored; null or an empty list clears it. */
export type UpdatePromotionDraftInput = Partial<CreatePromotionDraftInput> & { expectedRevision: number };
export type PromotionRule = z.output<typeof createPromotionDraftSchema>;
