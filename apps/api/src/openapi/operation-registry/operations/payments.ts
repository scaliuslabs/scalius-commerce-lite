// A payment recorded on any open order that owes it (resources.ts):
// money received by hand, no provider called. The payment row's id is derived
// from the required Idempotency-Key, so a repeat records nothing more.
import { z } from "@hono/zod-openapi";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { buildAppPaymentReviewHoldInsert, recordedPaymentLines } from "@scalius/core/modules/orders";
import { prepareOrderPayment, type RecordOrderPaymentInput } from "@scalius/core/modules/payments";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";
import { RECORDED_PAYMENT_VIAS } from "@scalius/shared/payment-terms";
import { namedSharedSchema, successEnvelope } from "../../../schemas/responses";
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
  reference: z.string().trim().max(120).nullable().optional().openapi({ description: "The transaction, bank or cheque reference, such as a bKash transaction id. One already recorded on another payment is refused with 409 `payment_reference_used` (`details.orderId`, `details.orderNumber`); capitals and spaces do not matter. Not checked for `cash` and `other`." }),
  note: z.string().trim().max(500).nullable().optional(),
  expectedRevision: optionalOrderRevisionSchema,
  allowReusedReference: z.boolean().optional().openapi({
    description: "Record it although its reference is on another recorded payment: one transfer paid for both. Ask staff first.",
  }),
  allowOpenAttempt: z.boolean().optional().openapi({
    description: "Record it, for the amount given, even though the buyer has a payment page open for the order that could still be paid: the order's open payment pages are cancelled at their provider in the same write, whether or not one was open when you read the order. If the buyer still pays on one, that payment is applied to what the order then owes when it is exactly that; on an order already paid in full it is refunded automatically (a late payment, with a timeline line; the order shows it as received until the refund lands); any other amount is left on the order for staff to reconcile, never counted. Without it, an open page (one the buyer touched within the last 24 hours, or a provider still processing a payment on one), or a payment being set up or charged right now, refuses the payment with 409 `payment_in_progress` (`details.paymentAttemptId`, `details.status`); one being set up or charged is refused either way.",
  }),
}).strict();

export const RECORD_PAYMENT = defineOperation({
  route: {
    operationId: "dashboard.resources.payments.create",
    method: "post",
    path: "/orders/{id}/payments",
    tags: ["App API - Orders"],
    summary: "Record money received by hand on an order",
    description: "Records money received by hand on any open order that owes it: a bKash or bank transfer, a cheque or cash, for an invoice, a cash on delivery order or one placed for online payment and never paid there; all of the balance or part of it. No provider is called. Paid in full, the order asks for nothing more: no cash is left to collect and its payment links are turned off. The order's paid amount and payment status advance in the same write, `payment.updated` (and `order.paid` once nothing is due) follow, and a refund of it is a manual settlement. When an app records it on an order with gift cards or downloads still owed, the order is held for staff review in the same write: they are handed over once staff release the hold. Send an Idempotency-Key: a repeat returns the first payment.",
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
    },
    errors: [409],
  },
  // Recording money received over a gift card or download still owed hands
  // them over (an app's word holds them for staff), so it has its own
  // sensitive permission.
  permission: { permission: PERMISSIONS.ORDERS_RECORD_PAYMENT },
  agent: { risk: "financial", idempotency: "required", revision: "optional", batch: "forbidden" },
  when: "Use when money for an order came by hand (a bKash or bank transfer, a cheque, cash) and staff want it written as paid, all or part, in minor units; cash a rider brings back is dashboard.orders.cod_update.",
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
      ...(body.allowReusedReference ? { allowReusedReference: true } : {}),
      // The timeline lines commit with the payment, once per payment: in the
      // order's currency (the dashboard words them, like a cash collection).
      timelineLines: (line) => recordedPaymentLines(db, {
        orderId,
        actorId: actingStaffId,
        amountMinor: body.amountMinor,
        via: body.via,
        reference: body.reference ?? null,
        ...(appPrincipal ? { appId: appPrincipal.pluginId } : {}),
      }, line),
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
