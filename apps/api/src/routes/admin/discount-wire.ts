// A discount on the wire (audit L6): one spelling per concept. Amounts sit
// beside `currency` (the budget's beside `budgetCurrency`) and the schedule's
// zone is `timeZone`; an omitted zone is the store's, applied when the rule is
// saved (the promotions service), so no schema emits a default zone. The
// promotions service and its stored rules keep their own names
// (`currencyCode`, `budgetCurrencyCode`, `timezone`): this module renames at
// the edge, both ways, and maps a refusal's field paths to the wire names.
import { z } from "@hono/zod-openapi";
import {
  PROMOTION_CUSTOMER_SEGMENT_LIMIT,
  PROMOTION_SCOPE_LIMIT,
  createPromotionDraftSchema,
  hasScope,
  updatePromotionDraftSchema,
  type CreatePromotionDraftInput,
  type UpdatePromotionDraftInput,
} from "@scalius/core/modules/promotions";
import { ValidationError } from "../../utils/api-error";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";

type MissingMessage = { error?: (issue: { input?: unknown }) => string | undefined };
const currencyOf = (missing: MissingMessage = {}) => z.string(missing).regex(/^[A-Z]{3}$/u);
const positiveMinorOf = (missing: MissingMessage = {}) => minorMoney(z.number(missing).int().positive().max(MAX_MINOR_AMOUNT), "named");
const currencySchema = currencyOf().openapi({ description: "ISO 4217, the store currency." });
const positiveMinorSchema = positiveMinorOf();
const scopeIdsSchema = z.array(z.string().trim().min(1).max(160)).max(PROMOTION_SCOPE_LIMIT);
const scopeShape = {
  productIds: scopeIdsSchema.optional(),
  collectionIds: scopeIdsSchema.optional(),
};

const codeInput = z.object({
  code: z.string().trim().min(3).max(50).regex(/^[A-Za-z0-9_-]+$/u, "Codes may contain letters, numbers, underscores, and hyphens only.")
    .openapi({ description: "Saved upper-case." }),
  isActive: z.boolean().default(true),
}).strict();

const conditionInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("minimum_merchandise_subtotal"),
    config: z.object({
      amountMinor: positiveMinorSchema,
      currency: currencySchema,
      ...scopeShape,
      shippingOnly: z.boolean().optional().openapi({ description: "The minimum for the discount's bundled free shipping, after its savings." }),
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

const effectInput = z.discriminatedUnion("kind", [
  z.object({
    ...effectBaseShape,
    kind: z.literal("percentage_off"),
    config: z.object({
      basisPoints: z.number().int().min(1).max(10_000),
      ...scopeShape,
      buy: z.object({
        quantity: z.number().int().positive().max(10_000).optional(),
        amountMinor: positiveMinorSchema.optional(),
        currency: currencySchema.optional(),
        ...scopeShape,
      }).strict().optional().openapi({ description: "Buy X get Y: what the customer buys, a quantity or an amount (with its currency)." }),
      getQuantity: z.number().int().positive().max(10_000).optional(),
      maxUsesPerOrder: z.number().int().positive().max(10_000).optional(),
    }).strict(),
  }).strict(),
  z.object({
    ...effectBaseShape,
    kind: z.literal("fixed_amount_off"),
    config: z.object({
      amountMinor: positiveMinorSchema,
      currency: currencySchema,
      ...scopeShape,
      eachItem: z.boolean().optional(),
    }).strict(),
  }).strict(),
  z.object({
    kind: z.literal("free"),
    target: z.literal("shipping"),
    allocation: z.literal("once"),
    config: z.object({
      maxRateMinor: minorMoney(z.number().int().positive().max(Number.MAX_SAFE_INTEGER), "named").optional(),
      excludedProfileIds: z.array(z.string().trim().min(1).max(128)).max(20).optional().openapi({
        description: "Shipping profiles (ids) whose share of the delivery charge stays charged: free shipping covers every other profile's.",
      }),
    }).strict(),
  }).strict(),
]);

const WHOM = "Say whom the discount is for: `customerSegmentIds` lists customer segments, or is \"all\" for every customer. Leaving it out, or an empty list, meant \"all\" before 2.0.0.";
/** Whom the discount is for, always said: an empty or missing list would open it to every customer. */
const customerSegmentIdsInput = z.union([
  z.literal("all"),
  z.array(z.string().trim().min(1).max(40)).min(1, { error: WHOM }).max(PROMOTION_CUSTOMER_SEGMENT_LIMIT),
], { error: WHOM }).openapi({
  description: "Only signed-in customers in any of these customer segments get this discount, or `all`: every customer.",
});

const ruleShape = {
  name: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(200).nullable().optional(),
  method: z.enum(["automatic", "code"]),
  priority: z.number().int().min(0).max(10_000).default(100),
  conflictPolicy: z.literal("best").default("best"),
  combinesWith: z.object({
    product: z.boolean(),
    order: z.boolean(),
    shipping: z.boolean(),
  }).strict().default({ product: false, order: false, shipping: false })
    .openapi({ description: "Which other discount classes may apply to the same order (both sides must allow it)." }),
  timeZone: z.string().trim().min(1).max(80).optional()
    .openapi({ description: "The schedule's IANA time zone, such as Europe/London. Omit it for the store's zone (Settings → Store details)." }),
  codes: z.array(codeInput).max(90).default([]),
  effects: z.array(effectInput).min(1).max(2).openapi({
    description: "One value; a product or order value may add free shipping as a second effect. A product value (`target: line`) names its `productIds` or `collectionIds`; one for everything in the order is `target: order`.",
  }),
  customerSegmentIds: customerSegmentIdsInput,
};

/** What holds a discount back: its dates, its caps and its minimums. */
function limitShape(missing: (field: string) => MissingMessage) {
  return {
    startsAt: z.iso.datetime({ offset: true, ...missing("startsAt") }).nullable().openapi({ description: "When it starts; null: now." }),
    endsAt: z.iso.datetime({ offset: true, ...missing("endsAt") }).nullable().openapi({ description: "When it ends; null: never." }),
    maxRedemptions: z.number(missing("maxRedemptions")).int().positive().nullable().openapi({ description: "Orders that may use it in all; null: no cap." }),
    maxRedemptionsPerCustomer: z.number(missing("maxRedemptionsPerCustomer")).int().positive().nullable().openapi({ description: "Orders of one customer that may use it; null: no cap." }),
    maxDiscountSpendMinor: positiveMinorOf(missing("maxDiscountSpendMinor")).nullable().openapi({ description: "The most it may give away in all; null: no cap." }),
    budgetCurrency: currencyOf(missing("budgetCurrency")).nullable().openapi({ description: "The spend budget's currency (ISO 4217), with maxDiscountSpendMinor." }),
    conditions: z.array(conditionInput, missing("conditions")).max(20).openapi({ description: "Minimums the order must reach; [] for none." }),
  };
}

const newLimits = limitShape(() => ({}));
/** An update replaces the whole rule, so a limit left out would be a limit taken off: each is sent, as `discounts.get` reads it. */
const replacedLimits = limitShape((field) => ({
  error: (issue) => (issue.input === undefined ? `An update replaces the whole rule: send \`${field}\` as discounts.get reads it. Leaving it out took it off before 2.0.0.` : undefined),
}));

/** A product value without products would reach every one in the store. */
function refuseUnscopedProductValue(rule: { effects: Array<z.output<typeof effectInput>> }, context: z.RefinementCtx) {
  rule.effects.forEach((effect, index) => {
    if (effect.kind === "free" || effect.target !== "line" || hasScope(effect.config)) return;
    context.addIssue({
      code: "custom", path: ["effects", index, "config"],
      message: "Name the products or collections it is for (`productIds`, `collectionIds`). For everything in the order, use `target: \"order\"`.",
    });
  });
}

export const createDiscountBody = z.object({
  ...ruleShape,
  startsAt: newLimits.startsAt.default(null),
  endsAt: newLimits.endsAt.default(null),
  maxRedemptions: newLimits.maxRedemptions.default(null),
  maxRedemptionsPerCustomer: newLimits.maxRedemptionsPerCustomer.default(null),
  maxDiscountSpendMinor: newLimits.maxDiscountSpendMinor.default(null),
  budgetCurrency: newLimits.budgetCurrency.default(null),
  conditions: newLimits.conditions.default([]),
}).strict().superRefine(refuseUnscopedProductValue);
export const updateDiscountBody = z.object({
  expectedRevision: z.number().int().positive().openapi({ description: "The discount's `revision` you read; a discount changed since is refused with 409 and nothing changes." }),
  ...ruleShape,
  ...replacedLimits,
}).strict().superRefine(refuseUnscopedProductValue);

type WireRule = z.output<typeof createDiscountBody>;

/** Renames one key of a plain object, keeping the others. */
function renameKey(value: unknown, from: string, to: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || !(from in value)) return value;
  const { [from]: moved, ...rest } = value as Record<string, unknown>;
  return { ...rest, [to]: moved };
}

/** A condition's or effect's config with its currency key renamed, `buy` included. */
function renameConfigCurrency(config: unknown, from: string, to: string): unknown {
  const renamed = renameKey(config, from, to);
  if (!renamed || typeof renamed !== "object" || !("buy" in renamed)) return renamed;
  const record = renamed as Record<string, unknown>;
  return { ...record, buy: renameKey(record.buy, from, to) };
}

function renameRuleParts<T extends { config: unknown }>(parts: readonly T[], from: string, to: string): T[] {
  return parts.map((part) => ({ ...part, config: renameConfigCurrency(part.config, from, to) }));
}

/** A wire rule renamed to the promotions service's fields. */
function renamedRule(rule: WireRule): CreatePromotionDraftInput {
  const { timeZone, budgetCurrency, conditions, effects, customerSegmentIds, ...rest } = rule;
  return {
    ...rest,
    customerSegmentIds: customerSegmentIds === "all" ? [] : customerSegmentIds,
    ...(timeZone === undefined ? {} : { timezone: timeZone }),
    budgetCurrencyCode: budgetCurrency,
    conditions: renameRuleParts(conditions, "currency", "currencyCode"),
    effects: renameRuleParts(effects, "currency", "currencyCode"),
  } as CreatePromotionDraftInput;
}

/**
 * A create body as the promotions service takes it, checked against the
 * service's rules here (one currency, a valid zone, codes only on code
 * discounts...), so a refusal is a 400 naming the wire fields. An omitted
 * zone becomes the store's.
 */
export function serviceRule(body: WireRule): CreatePromotionDraftInput {
  const parsed = createPromotionDraftSchema.safeParse(renamedRule(body));
  if (!parsed.success) throw wireRefusal(parsed.error);
  return parsed.data;
}

/** An update body as the promotions service takes it (see {@link serviceRule}). */
export function serviceUpdate(body: z.output<typeof updateDiscountBody>): UpdatePromotionDraftInput {
  const { expectedRevision, ...rule } = body;
  const parsed = updatePromotionDraftSchema.safeParse({ expectedRevision, ...renamedRule(rule) });
  if (!parsed.success) throw wireRefusal(parsed.error);
  return parsed.data;
}

/** A stored discount's rule fields as the wire names them. */
export function wireRule<T extends { timezone: string; budgetCurrencyCode: string | null; conditions: readonly { config: unknown }[]; effects: readonly { config: unknown }[]; customerSegmentIds: string[] }>(discount: T) {
  const { timezone, budgetCurrencyCode, conditions, effects, customerSegmentIds, ...rest } = discount;
  return {
    ...rest,
    customerSegmentIds: customerSegmentIds.length === 0 ? "all" as const : customerSegmentIds,
    timeZone: timezone,
    budgetCurrency: budgetCurrencyCode,
    conditions: renameRuleParts(conditions, "currencyCode", "currency") as unknown as T["conditions"],
    effects: renameRuleParts(effects, "currencyCode", "currency") as unknown as T["effects"],
  };
}

const WIRE_PATH: Record<string, string> = { timezone: "timeZone", budgetCurrencyCode: "budgetCurrency", currencyCode: "currency" };

/**
 * Runs a promotions write; a rule it refuses (its own checks: one currency,
 * a valid zone, the schedule's order...) is a 400 naming the wire fields.
 */
export async function withWireRefusals<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof z.ZodError) throw wireRefusal(error);
    throw error;
  }
}

function wireRefusal(error: z.ZodError): ValidationError {
  const issues = error.issues.map((issue) => ({
    path: issue.path.flatMap<string | number>((segment) => (typeof segment === "string" ? [WIRE_PATH[segment] ?? segment] : typeof segment === "number" ? [segment] : [])),
    message: issue.message,
  }));
  return new ValidationError(issues[0]?.message ?? "Check the discount.", { issues });
}
