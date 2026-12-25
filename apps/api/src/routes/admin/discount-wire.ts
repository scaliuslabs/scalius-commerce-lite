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
  PROMOTION_BUY_LIMIT_FIELDS,
  PROMOTION_LIMIT_FIELDS,
  PROMOTION_SCOPE_LIMIT,
  createPromotionDraftSchema,
  type CreatePromotionDraftInput,
  type UpdatePromotionDraftInput,
  withoutNullLimits,
} from "@scalius/core/modules/promotions";
import { ValidationError } from "../../utils/api-error";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";

const currencySchema = z.string().regex(/^[A-Z]{3}$/u).openapi({ description: "ISO 4217, the store currency." });
const positiveMinorSchema = minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "named");
const scopeIdsSchema = z.array(z.string().trim().min(1).max(160)).max(PROMOTION_SCOPE_LIMIT);
const scopeShape = { productIds: scopeIdsSchema, collectionIds: scopeIdsSchema };

/** Limits exactly as their list names them, each optional, and null for none: a new one is added to the list first. */
function limited<Field extends string, Shape extends Record<Field, z.ZodType>>(
  _fields: readonly Field[],
  shape: Shape & Record<Exclude<keyof Shape, Field>, never>,
): { [Key in keyof Shape]: z.ZodOptional<z.ZodNullable<Shape[Key]>> } {
  return Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, (field as z.ZodType).nullable().optional()])) as never;
}

const codeInput = z.object({
  code: z.string().trim().min(3).max(50).regex(/^[A-Za-z0-9_-]+$/u, "Codes may contain letters, numbers, underscores, and hyphens only.")
    .openapi({ description: "Saved upper-case." }),
  isActive: z.boolean().default(true).openapi({ description: "Whether buyers can use it." }),
}).strict();
/** A code in an edit: `isActive` left out keeps the one a code the discount has holds. */
const codeEdit = codeInput.extend({
  isActive: z.boolean().optional().openapi({ description: "Whether buyers can use it. Left out: on for a new code; one the discount has keeps its own." }),
});

const conditionInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("minimum_merchandise_subtotal"),
    config: z.object({
      amountMinor: positiveMinorSchema,
      currency: currencySchema,
      ...limited(PROMOTION_LIMIT_FIELDS.minimum_merchandise_subtotal, scopeShape),
      shippingOnly: z.boolean().optional().openapi({ description: "The minimum for the discount's bundled free shipping, after its savings." }),
    }).strict(),
  }).strict(),
  z.object({
    kind: z.literal("minimum_item_quantity"),
    config: z.object({ quantity: z.number().int().positive().max(1_000_000), ...limited(PROMOTION_LIMIT_FIELDS.minimum_item_quantity, scopeShape) }).strict(),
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
      ...limited(PROMOTION_LIMIT_FIELDS.percentage_off, {
        ...scopeShape,
        buy: z.object({
          quantity: z.number().int().positive().max(10_000).optional(),
          amountMinor: positiveMinorSchema.optional(),
          currency: currencySchema.optional(),
          ...limited(PROMOTION_BUY_LIMIT_FIELDS, scopeShape),
        }).strict().openapi({ description: "Buy X get Y: what the customer buys, a quantity or an amount (with its currency)." }),
        getQuantity: z.number().int().positive().max(10_000),
        maxUsesPerOrder: z.number().int().positive().max(10_000),
      }),
    }).strict(),
  }).strict(),
  z.object({
    ...effectBaseShape,
    kind: z.literal("fixed_amount_off"),
    config: z.object({
      amountMinor: positiveMinorSchema,
      currency: currencySchema,
      ...limited(PROMOTION_LIMIT_FIELDS.fixed_amount_off, scopeShape),
      eachItem: z.boolean().optional(),
    }).strict(),
  }).strict(),
  z.object({
    kind: z.literal("free"),
    target: z.literal("shipping"),
    allocation: z.literal("once"),
    config: z.object({
      ...limited(PROMOTION_LIMIT_FIELDS.free, {
        maxRateMinor: minorMoney(z.number().int().positive().max(Number.MAX_SAFE_INTEGER), "named").openapi({ description: "The dearest rate it makes free." }),
        excludedProfileIds: z.array(z.string().trim().min(1).max(128)).max(20).openapi({
          description: "Shipping profiles (ids) whose share of the delivery charge stays charged: free shipping covers every other profile's.",
        }),
      }),
    }).strict(),
  }).strict(),
]);

const WHOM = "Say whom the discount is for: `customerSegmentIds` lists customer segments, or is \"all\" for every customer. An empty list, or a new discount without it, meant \"all\" before 2.0.0.";
/** Whom the discount is for, always said: an empty list would open it to every customer. */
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
  }).strict()
    .openapi({ description: "Which other discount classes may apply to the same order (both sides must allow it)." }).default({ product: false, order: false, shipping: false }),
  startsAt: z.iso.datetime({ offset: true }).nullable().openapi({ description: "When it starts; null: now." }).default(null),
  endsAt: z.iso.datetime({ offset: true }).nullable().openapi({ description: "When it ends; null: never." }).default(null),
  timeZone: z.string().trim().min(1).max(80).optional()
    .openapi({ description: "The schedule's IANA time zone, such as Europe/London. A new discount without one takes the store's zone (Settings → Store details)." }),
  maxRedemptions: z.number().int().positive().nullable().openapi({ description: "Orders that may use it in all; null: no cap." }).default(null),
  maxRedemptionsPerCustomer: z.number().int().positive().nullable().openapi({ description: "Orders of one customer that may use it; null: no cap." }).default(null),
  maxDiscountSpendMinor: positiveMinorSchema.nullable().openapi({ description: "The most it may give away in all; null: no cap." }).default(null),
  budgetCurrency: currencySchema.nullable().openapi({ description: "The spend budget's currency (ISO 4217), with maxDiscountSpendMinor." }).default(null),
  codes: z.array(codeInput).max(90).default([]),
  conditions: z.array(conditionInput).max(20).openapi({ description: "Minimums the order must reach; [] for none. In an update the list replaces the stored one: a limit left out of an entry is refused, null takes it off." }).default([]),
  effects: z.array(effectInput).min(1).max(2).openapi({
    description: "One value; a product or order value may add free shipping as a second effect. A product value (`target: line`) names its `productIds` or `collectionIds`; one for everything in the order is `target: order`. In an update the list replaces the stored one: a limit left out of an entry (`buy`, `maxRateMinor`...) is refused, null takes it off.",
  }),
  customerSegmentIds: customerSegmentIdsInput,
};

/** The same fields for an edit: every one optional, and none with a default to fall back to. */
type Edited<Shape extends z.ZodRawShape> = { [Key in keyof Shape]: z.ZodOptional<Shape[Key] extends z.ZodDefault<infer Inner> ? Inner : Shape[Key]> };
function edited<Shape extends z.ZodRawShape>(shape: Shape): Edited<Shape> {
  return Object.fromEntries(Object.entries(shape).map(([key, field]) =>
    [key, (field instanceof z.ZodDefault ? field.unwrap() as z.ZodType : field as z.ZodType).optional()])) as unknown as Edited<Shape>;
}

/** A product value without products would reach every one in the store. */
function refuseUnscopedProductValue(rule: { effects?: Array<z.output<typeof effectInput>> }, context: z.RefinementCtx) {
  rule.effects?.forEach((effect, index) => {
    if (effect.kind === "free" || effect.target !== "line" || effect.config.productIds?.length || effect.config.collectionIds?.length) return;
    context.addIssue({
      code: "custom", path: ["effects", index, "config"],
      message: "Name the products or collections it is for (`productIds`, `collectionIds`). For everything in the order, use `target: \"order\"`.",
    });
  });
}

export const createDiscountBody = z.object(ruleShape).strict().superRefine(refuseUnscopedProductValue);
/**
 * An edit names what it changes: a field left out stays as stored; null or an empty list clears it.
 * A list it sends (`conditions`, `effects`, `codes`) replaces the stored one, so a limit of an entry
 * is sent too, or null to take it off (`PROMOTION_LIMIT_FIELDS`).
 */
export const updateDiscountBody = z.object({
  expectedRevision: z.number().int().positive().openapi({ description: "The discount's `revision` you read; a discount changed since is refused with 409 and nothing changes." }),
  ...edited(ruleShape),
  codes: z.array(codeEdit).max(90).optional(),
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

/** A wire rule, whole or the part an edit names, renamed to the promotions service's fields. */
function renamedRule(rule: Partial<WireRule>): Partial<CreatePromotionDraftInput> {
  const { timeZone, budgetCurrency, conditions, effects, customerSegmentIds, ...rest } = rule;
  return {
    ...rest,
    ...(customerSegmentIds === undefined ? {} : { customerSegmentIds: customerSegmentIds === "all" ? [] : customerSegmentIds }),
    ...(timeZone === undefined ? {} : { timezone: timeZone }),
    ...(budgetCurrency === undefined ? {} : { budgetCurrencyCode: budgetCurrency }),
    ...(conditions === undefined ? {} : { conditions: renameRuleParts(conditions, "currency", "currencyCode") }),
    ...(effects === undefined ? {} : { effects: renameRuleParts(effects, "currency", "currencyCode") }),
  } as unknown as Partial<CreatePromotionDraftInput>;
}

/**
 * A create body as the promotions service takes it, checked against the
 * service's rules here (one currency, a valid zone, codes only on code
 * discounts...), so a refusal is a 400 naming the wire fields. An omitted
 * zone becomes the store's.
 */
export function serviceRule(body: WireRule): CreatePromotionDraftInput {
  const parsed = createPromotionDraftSchema.safeParse(renamedRule({ ...body, conditions: withoutNullLimits(body.conditions), effects: withoutNullLimits(body.effects) }));
  if (!parsed.success) throw wireRefusal(parsed.error);
  return parsed.data;
}

/** An update body as the promotions service takes it; the service checks the whole rule the edit leaves (`withWireRefusals` words a refusal). */
export function serviceUpdate(body: z.output<typeof updateDiscountBody>): UpdatePromotionDraftInput {
  const { expectedRevision, ...rule } = body;
  return { expectedRevision, ...renamedRule(rule as Partial<WireRule>) };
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
