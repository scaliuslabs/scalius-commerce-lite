// A payment recorded against an invoice (net terms) order (resources.ts):
// money received by hand, no provider called. The payment row's id is derived
// from the required Idempotency-Key, so a repeat records nothing more.
import { z } from "@hono/zod-openapi";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { buildAppPaymentReviewHoldInsert, buildOrderEventInsert, orderEventIdForRequest } from "@scalius/core/modules/orders";
import { prepareOrderPayment, type RecordOrderPaymentInput } from "@scalius/core/modules/payments";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { fromMinor, MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";
import { RECORDED_PAYMENT_VIAS } from "@scalius/shared/payment-terms";
import { conflictResponse, errorResponses, namedSharedSchema, successEnvelope } from "../../../schemas/responses";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "../../../routes/admin/idempotency";
import { optionalOrderRevisionSchema } from "../../../routes/admin/order-resource";
import { requestStaffId } from "../../../routes/admin/request-actor";
import { defineOperation } from "../define";

/** A payment as the app API (and the webhook) represents it. */
export const PaymentResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.payment, "PaymentResource");

const recordPaymentBody = z.object({
  amountMinor: minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT), "order").openapi({
    description: "What was received, in minor units of the order's `currency`; at most its `balanceDueMinor`.",
  }),
  via: z.enum(RECORDED_PAYMENT_VIAS).openapi({ description: "How it was received." }),
  reference: z.string().trim().max(120).nullable().optional().openapi({ description: "The bank, cheque or transfer reference." }),
  note: z.string().trim().max(500).nullable().optional(),
  expectedRevision: optionalOrderRevisionSchema,
  allowOpenAttempt: z.boolean().optional().openapi({
    description: "Record it, for the amount given, even though the buyer has a payment page open for the order that could still be paid: the order's open payment pages are cancelled at their provider in the same write, whether or not one was open when you read the order. If the buyer still pays on one, that payment is applied to what the order then owes when it is exactly that; on an order already paid in full it is refunded automatically (a late payment, with a timeline line; the order shows it as received until the refund lands); any other amount is left on the order for staff to reconcile, never counted. Without it, an open page (one the buyer touched within the last 24 hours, or a provider still processing a payment on one), or a payment being set up or charged right now, refuses the payment with 409 `payment_in_progress` (`details.paymentAttemptId`, `details.status`); one being set up or charged is refused either way.",
  }),
}).strict();

export const RECORD_PAYMENT = defineOperation({
  mount: "/admin/resources",
  route: {
    operationId: "dashboard.resources.payments.create",
    method: "post",
    path: "/orders/{id}/payments",
    tags: ["App API - Orders"],
    summary: "Record a payment against an invoice order",
    description: "Records money received for a deferred (net terms) order: a bank transfer, cheque or cash against its invoice. No provider is called. The order's paid amount and payment status advance in the same write, `payment.updated` (and `order.paid` once nothing is due) follow, and a refund of it is a manual settlement. When an app records it on an order with gift cards or downloads still owed, the order is held for staff review in the same write: they are handed over once staff release the hold. Send an Idempotency-Key: a repeat returns the first payment.",
    request: {
      params: z.object({ id: z.string().min(1).max(128) }),
      headers: z.object({
        "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
          description: "Required: one key records one payment; a repeat returns the first result.",
        }),
      }),
      body: { required: true, content: { "application/json": { schema: recordPaymentBody } } },
    },
    responses: {
      201: { description: "The recorded payment", content: { "application/json": { schema: successEnvelope(z.object({ payment: PaymentResource })) } } },
      ...errorResponses,
      409: conflictResponse,
    },
  },
  // Recording money received over a gift card or download still owed hands
  // them over (an app's word holds them for staff), so it has its own
  // sensitive permission.
  permission: { permission: PERMISSIONS.ORDERS_RECORD_PAYMENT },
  agent: { risk: "financial", idempotency: "required", revision: "optional", batch: "forbidden", uncurated: true },
  when: "Use when recording money received against an invoice (net terms) order: a bank transfer, cheque or cash, in minor units.",
  input: async (c, db, { param, json: body, header }: { param: { id: string }; json: z.infer<typeof recordPaymentBody>; header: { "idempotency-key": string } }): Promise<RecordOrderPaymentInput> => {
    const orderId = param.id;
    const appPrincipal = c.get("pluginPrincipal");
    const actingStaffId = requestStaffId(c);
    const recordedBy = appPrincipal ? `app:${appPrincipal.pluginId}` : `staff:${actingStaffId ?? "unknown"}`;
    return {
      orderId,
      amountMinor: body.amountMinor,
      via: body.via,
      reference: body.reference ?? null,
      note: body.note ?? null,
      recordedBy,
      requestKey: await scopedRequestKey(c, "dashboard.resources.payments.create", header["idempotency-key"]),
      ...(body.expectedRevision !== undefined ? { expectedVersion: body.expectedRevision } : {}),
      ...(body.allowOpenAttempt ? { allowOpenAttempt: true } : {}),
      // The timeline line commits with the payment, once per payment: in the
      // order's currency (the dashboard words it, like a cash collection).
      timelineLine: async ({ paymentId, currency, landed }) => ({ statement: buildOrderEventInsert(db, {
        id: await orderEventIdForRequest(orderId, "payment_recorded", paymentId),
        orderId,
        kind: "payment_recorded",
        actorId: actingStaffId,
        data: {
          amount: fromMinor(body.amountMinor, currency.decimalPlaces),
          via: body.via,
          reference: body.reference ?? null,
          ...(appPrincipal ? { appId: appPrincipal.pluginId } : {}),
        },
      }, landed) }),
      // An app's word moves no money: gift cards and downloads wait for staff.
      ...(appPrincipal ? {
        reviewHold: ({ paymentId, landed }) => buildAppPaymentReviewHoldInsert(db, {
          orderId,
          paymentId,
          pluginId: appPrincipal.pluginId,
          appName: appPrincipal.pluginName,
          landed,
        }),
      } : {}),
    };
  },
  prepare: (_c, db, input) => prepareOrderPayment(db, input),
});
