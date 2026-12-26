// The two refund operations: the dashboard's (orders-refund.ts) and the app
// API's twin (resources-refunds.ts). Both run `executeOrderRefund`; each is
// prepared with `prepareRefund` before an agent's refund is put to the owner.
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Database } from "@scalius/database/client";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import {
  isPaymentMethodId,
  prepareRefund,
  type RefundCaller,
  type RefundRequest,
} from "@scalius/core/modules/payments";
import { GIFT_CARD_PAYMENT_METHOD } from "@scalius/core/modules/gift-cards";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";
import { NAMED_UNITS_AFTER_REFUND } from "@scalius/shared/refund-line-value";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import { namedSharedSchema, successEnvelope } from "../../../schemas/responses";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "../../../routes/admin/idempotency";
import { requiredRequestKey } from "../../../routes/admin/idempotency-key";
import { requestStaffId } from "../../../routes/admin/request-actor";
import { defineOperation } from "../define";

/** Where a refund goes: back to the original payments, or one new gift card. */
const REFUND_SETTLEMENTS = ["original", "store_credit"] as const satisfies ReadonlyArray<NonNullable<RefundRequest["settlement"]>>;

/** Who asks comes from the request's principal, never from the body: an app or agent may not turn a COD or recorded payment into store credit. */
export function refundCallerOf(c: Context): RefundCaller {
  return c.get("pluginPrincipal") ? "app" : c.get("agentPrincipal") ? "agent" : "staff";
}

/** The durable key also seals a store-credit card's code (fails closed when missing). */
export function refundEncryptionKey(c: Context): string | undefined {
  return getCredentialEncryptionKey(c.env as Record<string, unknown>);
}

/** Every read and refusal of the refund `executeOrderRefund` would make, writing nothing. */
async function prepareOrderRefund(c: Context, db: Database, request: RefundRequest): Promise<void> {
  await prepareRefund(db, { ...request, caller: refundCallerOf(c) }, refundEncryptionKey(c));
}

/** The order lines a refund is for: quantities only, the amount stays the money (`refund.*` events carry them). */
const refundLinesSchema = z.array(z.object({
  orderItemId: z.string().min(1).max(180),
  quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
}).strict()).min(1).max(MAX_ORDER_LINES).openapi({
  description: "Which order lines (and how many units of each) the refund is for; each at most its quantity less what earlier refunds took off the order. They set no amount. Units not sent yet stay in the store when the refund gives back what they cost the buyer; when it gives less it only lowers their price, and they are still sent. They say what the refund's documents show, not what the order owes: money for units that have not come back settles no returned goods, any other refund does unless it is marked `goodwill`.",
});

const refundResultSchema = z.object({
  success: z.boolean(),
  gateway: z.string(),
  orderRefundId: z.string().optional().openapi({ description: "The refund record (dashboard.resources.refunds.list)." }),
  refundId: z.string().optional(),
  amountMinor: minorMoney(z.number().int(), "order").openapi({ description: "What the refund gives back, in minor units of the order's currency." }),
  processingAmountMinor: minorMoney(z.number().int(), "order").optional().openapi({
    description: "Of amountMinor, what the provider accepted and is still completing (a refund waiting on the merchant's balance or the buyer's bank details). It counts as paid until the provider reports it done; absent when none.",
  }),
  isFullRefund: z.boolean(),
  unsentUnits: z.enum(NAMED_UNITS_AFTER_REFUND).optional().openapi({
    description: "What becomes of the named units not sent yet. kept_back: the refund gave back what they cost the buyer, so they stay in the store. still_sent: it gave less, so it only lowered their price.",
  }),
  manualSettlementRecorded: z.boolean().optional(),
  replayed: z.boolean().optional(),
  settlement: z.enum(REFUND_SETTLEMENTS).optional(),
  storeCredit: z.object({
    giftCardId: z.string(),
    last4: z.string(),
    amountMinor: minorMoney(z.number().int(), "order"),
  }).optional().openapi({
    description: "The store-credit gift card this refund issued (last 4 only; the code is sent to the customer).",
  }),
  notificationCount: z.number(),
  sideEffectErrors: z.number(),
  error: z.string().optional(),
}).passthrough();

/** Money for no item, said so (`goodwill`): never together with lines. */
const goodwillSchema = z.boolean().optional().openapi({
  description: "True for money given for no item (a late delivery): items that come back later are still owed in full. Without it, a refund settles what the order owes for returned goods, now or later. Not together with lines.",
});

/** The order's charges a refund gives back (`charges` of the order), all that is left of each. */
const refundChargesSchema = z.array(z.object({
  appId: z.string().min(1).max(128),
  key: z.string().min(1).max(40),
}).strict()).min(1).max(50).openapi({
  description: "Which of the order's charges (a cash on delivery fee, a gift box) go back, as the order's `charges` name them: all that is left of each (`totalMinor - refundedMinor`). They set no amount: `amountMinor` holds that beside what the lines cost, and with charges alone is exactly theirs. Goods refunded without naming a charge leave it with the store; refunding everything paid gives every charge back unnamed. Not together with `goodwill`.",
});

const refundOrderBodySchema = z.object({
  // Always named: `lines` never sets it, so a refund of one line cannot become a refund of everything.
  amountMinor: minorMoney(z.number({ error: "Say how much goes back, in minor units of the order's currency (dashboard.orders.payments shows what was paid)." }).int().min(1).max(MAX_MINOR_AMOUNT), "order").openapi({
    description: "What goes back, in minor units of the order's currency; at most what was paid less what was refunded. Lines never set it.",
  }),
  reason: z.string().optional(),
  gateway: z.string().max(160)
    .refine((method) => method === GIFT_CARD_PAYMENT_METHOD || isPaymentMethodId(method), "Unsupported payment method")
    .optional().openapi({
      description: "Refund only payments taken by this method (`cod`, a gateway id, an app provider's `<plugin id>:<provider id>`, or gift_card: only the gift-card tenders).",
    }),
  manualSettlementConfirmed: z.boolean().optional(),
  returnLatePaymentByHand: z.boolean().optional().openapi({
    description: "Pay back by hand a late payment whose automatic refund failed (a refund source with returnableByHand) instead of through its provider. Needs manualSettlementConfirmed; recorded on the order as the staff member's decision.",
  }),
  settlement: z.enum(REFUND_SETTLEMENTS).optional().openapi({
    description: "original (default): back to the payments it came from. store_credit: one new gift card for the whole amount, sent to the order contact; no cash or provider refund.",
  }),
  requestKey: z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/).optional().openapi({
    description: "One key per refund (per dialog opening). Repeating it returns the first refund. Required unless the Idempotency-Key header carries it.",
  }),
  lines: refundLinesSchema.optional(),
  goodwill: goodwillSchema,
  charges: refundChargesSchema.optional(),
// A field it does not know is refused, never dropped: an amount sent under
// another name must not become a refund of everything.
}).strict();

/** The dashboard refund: staff (or an agent on their grant) give money back on an order. */
export const ORDER_REFUND = defineOperation({
  route: {
    operationId: "dashboard.orders.refund",
    method: "post",
    path: "/{id}/refund",
    tags: ["Admin - Orders"],
    summary: "Process order refund",
    request: {
      params: z.object({ id: z.string() }),
      headers: z.object({
        "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].openapi({
          description: "One key per refund: a repeat returns the first refund instead of refunding again. Send it here or as body.requestKey (which wins when both are sent); one of them is required.",
        }),
      }),
      body: { content: { "application/json": { schema: refundOrderBodySchema } } },
    },
    responses: {
      200: { description: "Refund processed", content: { "application/json": { schema: successEnvelope(refundResultSchema) } } },
    },
    onlyErrors: [400, 401, 403, 404, 409, 503],
  },
  permission: { permission: PERMISSIONS.ORDERS_REFUND },
  // Money that leaves through a gateway can't be taken back: one key per refund.
  agent: { risk: "financial", openWorld: true, idempotency: "required", batch: "forbidden" },
  when: "Use when giving a buyer money back on an order: all of it, half or part, for one item, to the card or wallet they paid with or as cash.",
  input: async (c, _db, { param, json, header }: { param: { id: string }; json: z.infer<typeof refundOrderBodySchema>; header: { "idempotency-key"?: string } }) => {
    const orderId = param.id;
    // A refund with no key is refused: its retry would refund again.
    const requestKey = await requiredRequestKey(c, "dashboard.orders.refund", header["idempotency-key"], json.requestKey, "requestKey");
    return {
      orderId,
      amountMinor: json.amountMinor,
      reason: json.reason ?? "Refund requested",
      gateway: json.gateway,
      manualSettlementConfirmed: json.manualSettlementConfirmed,
      ...(json.returnLatePaymentByHand ? { returnLatePaymentByHand: true } : {}),
      requestKey,
      settlement: json.settlement,
      actorUserId: requestStaffId(c),
      ...(json.lines ? { lines: json.lines } : {}),
      ...(json.goodwill ? { goodwill: true } : {}),
      ...(json.charges ? { charges: json.charges } : {}),
    } satisfies RefundRequest & { requestKey: string };
  },
  prepare: prepareOrderRefund,
});

/** A refund as the app API (and the webhook) represents it. */
export const RefundResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.refund, "RefundResource");

const refundCreateBody = z.object({
  amountMinor: minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT), "order").openapi({
    description: "What goes back, in minor units of the order's `currency`; at most what was paid less what was refunded.",
  }),
  lines: refundLinesSchema.optional(),
  goodwill: goodwillSchema,
  charges: refundChargesSchema.optional(),
  reason: z.string().trim().min(1).max(300).openapi({ description: "Why, for the order timeline (staff read it)." }),
  settlement: z.enum(REFUND_SETTLEMENTS).default("original").openapi({
    description: "`original`: back to the payments it came from. `store_credit`: one new gift card for the whole amount, sent to the order contact. An app or agent may give store credit only for money a provider captured (or gift-card value); over a cash-on-delivery or recorded payment it is refused with reason `store_credit_needs_staff`.",
  }),
  gateway: z.string().trim().min(1).max(160).optional().openapi({
    description: "Refund only payments taken by this method (`cod`, a gateway id or an app provider's `<plugin id>:<provider id>`).",
  }),
  manualSettlementConfirmed: z.boolean().optional().openapi({
    description: "Required true when part of it goes back to a cash-on-delivery or recorded payment: the buyer already got that money by hand.",
  }),
}).strict();

/**
 * The app API's refund (stable): the dashboard's command in minor units with
 * the order lines it is for, claimed before any provider call, one refund per
 * required Idempotency-Key. An app needs the Sensitive `write_refunds`.
 */
export const APP_REFUND = defineOperation({
  route: {
    operationId: "dashboard.resources.refunds.create",
    method: "post",
    path: "/orders/{id}/refunds",
    tags: ["App API - Orders"],
    summary: "Refund an order",
    description: "Gives money back on an order, through the payments it came from (or as one store-credit gift card), and records the order lines it is for. The refund is claimed before any provider is called: a repeat with the same Idempotency-Key returns the first refund, and a provider whose answer is unknown leaves it pending for reconciliation instead of refunding twice. `refund.created` and `refund.updated` carry its lines; `order.refunded` reports each payment it settles.",
    request: {
      params: z.object({ id: z.string().min(1).max(128) }),
      headers: z.object({
        "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
          description: "Required: one key makes one refund; a repeat returns the first.",
        }),
      }),
      body: { required: true, content: { "application/json": { schema: refundCreateBody } } },
    },
    responses: {
      201: { description: "The refund", content: { "application/json": { schema: successEnvelope(z.object({ refund: RefundResource })) } } },
    },
    errors: [409, 503],
  },
  permission: { permission: PERMISSIONS.ORDERS_REFUND },
  agent: { risk: "financial", openWorld: true, idempotency: "required", batch: "forbidden" },
  when: "Use when an app gives money back on an order, in minor units, naming the order lines it is for.",
  input: async (c, _db, { param, json, header }: { param: { id: string }; json: z.infer<typeof refundCreateBody>; header: { "idempotency-key": string } }) => ({
    orderId: param.id,
    amountMinor: json.amountMinor,
    reason: json.reason,
    settlement: json.settlement,
    ...(json.gateway ? { gateway: json.gateway } : {}),
    ...(json.manualSettlementConfirmed !== undefined ? { manualSettlementConfirmed: json.manualSettlementConfirmed } : {}),
    ...(json.lines ? { lines: json.lines } : {}),
    ...(json.goodwill ? { goodwill: true } : {}),
    ...(json.charges ? { charges: json.charges } : {}),
    requestKey: await scopedRequestKey(c, "dashboard.resources.refunds.create", header["idempotency-key"]),
    actorUserId: requestStaffId(c),
  }) satisfies RefundRequest & { requestKey: string },
  prepare: prepareOrderRefund,
});
