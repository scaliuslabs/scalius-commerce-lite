// Whether an order can be paid online now, sending the buyer a private link to
// do it, and turning its links off (routes/admin/orders/payment-link.ts).
import { z } from "@hono/zod-openapi";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { PAYMENT_REFUSAL_CODES } from "@scalius/shared/buyer-order-view";
import { successEnvelope, serviceUnavailableResponse } from "../../../schemas/responses";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../../schemas/timestamps";
import { idempotencyKeyHeaderSchema } from "../../../routes/admin/idempotency";
import { adminOrderResourceMutationErrorResponses } from "../../../routes/admin/orders/shared";
import { defineOperation } from "../define";

const paramsSchema = z.object({ id: z.string() });
const PAYMENT_LINK_VIAS = ["copy", "email", "sms"] as const;
type PaymentLinkVia = (typeof PAYMENT_LINK_VIAS)[number];

export const paymentLinkSchema = z.object({
  payable: z.boolean().openapi({ description: "The order can be paid online now; when false, `refusal` says why." }),
  refusal: z.enum(PAYMENT_REFUSAL_CODES).nullable().openapi({
    description: "Why a link would not take a payment: `not_payable` (paid, cancelled or refunded), `no_online_method` (the store has no online payment method turned on), `checkout_expired` (an unpaid checkout ran out: place the order again), `payment_in_progress` and `order_busy` (try again soon), `method_unavailable` and `method_not_accepted` (no turned-on method can take this order).",
  }),
  amountDue: z.number().openapi({ description: "What the buyer pays now, in the order's currency: all of it, a deposit, or the rest." }),
  currency: z.string(),
  paymentType: z.enum(["full", "deposit", "balance"]).nullable(),
  methods: z.array(z.string()).openapi({ description: "The online payment methods the buyer can choose from." }),
  sendTo: z.object({
    email: z.string().nullable(),
    sms: z.string().nullable(),
  }).openapi({ description: "Where a message would go, masked; null when the order has no such contact, the store cannot send by it, or its notification rule is off." }),
  activeLinks: z.number().int().openapi({ description: "Links already sent or copied that still open the order." }),
  expiresAt: nullableIsoTimestampSchema.openapi({ description: "When the last active link stops working." }),
  courier: z.string().nullable().openapi({
    description: "The courier that has the parcel and was told what cash to collect. Paying online does not change that: ask the courier to collect less.",
  }),
}).openapi("OrderPaymentLink");

const errors = { ...adminOrderResourceMutationErrorResponses, 503: serviceUnavailableResponse };
const response = (description: string) => ({
  200: { description, content: { "application/json": { schema: successEnvelope(paymentLinkSchema) } } },
  ...errors,
});

export const PAYMENT_LINK_GET = defineOperation({
  mount: "/admin/orders",
  route: {
    operationId: "dashboard.orders.payment_link_get",
    method: "get",
    path: "/{id}/payment-link",
    tags: ["Admin - Orders"],
    summary: "Check whether an order can be paid online and how a payment link would be sent",
    request: { params: paramsSchema },
    responses: response("Whether a payment link would work, the amount, and where it can be sent"),
  },
  permission: { permission: PERMISSIONS.ORDERS_VIEW },
  agent: {},
  when: "Use when checking whether an order can be paid online now, how much it owes, or why not, before sending a payment link.",
  input: async (_c, _db, { param }: { param: { id: string } }) => ({ orderId: param.id }),
});

export const PAYMENT_LINK_SEND = defineOperation({
  mount: "/admin/orders",
  route: {
    operationId: "dashboard.orders.payment_link_send",
    method: "post",
    path: "/{id}/payment-link",
    tags: ["Admin - Orders"],
    summary: "Send the buyer a private link to pay what the order owes, or return one to copy",
    description: "Works for any order that owes money: an unpaid or failed online payment, cash on delivery the buyer wants to prepay, an unpaid invoice, or the rest after a deposit. The link shows the order without the buyer's full address or phone, takes any online method the store has on, and works for 30 days or until it is turned off. The order keeps its payment method until the money arrives.",
    request: {
      params: paramsSchema,
      headers: idempotencyKeyHeaderSchema,
      body: {
        required: true,
        content: {
          "application/json": {
            schema: z.object({
              via: z.enum(PAYMENT_LINK_VIAS).openapi({
                description: "`copy` returns the link once, to paste in a chat; `email` and `sms` send it to the order's own contact.",
              }),
            }).strict(),
          },
        },
      },
    },
    responses: {
      200: {
        description: "The link, or where it was sent",
        content: {
          "application/json": {
            schema: successEnvelope(z.object({
              url: z.string().url().nullable().openapi({ description: "The private link, returned once and only for `copy`. Anyone who has it can pay the order." }),
              sentTo: z.string().nullable().openapi({ description: "The masked contact the message goes to." }),
              expiresAt: isoTimestampSchema.nullable().openapi({ description: "When the copied link stops working." }),
            })),
          },
        },
      },
      ...errors,
    },
  },
  permission: { permission: PERMISSIONS.ORDERS_EDIT },
  // It asks the buyer for money and may answer with the private link: approved like any money action.
  agent: { risk: "financial", openWorld: true, idempotency: "supported", batch: "forbidden" },
  when: "Use when a buyer should pay an order online: an unpaid or failed payment, cash on delivery they want to prepay, an invoice, or the rest after a deposit.",
  input: async (_c, _db, { param, json, header }: { param: { id: string }; json: { via: PaymentLinkVia }; header: { "idempotency-key"?: string } }) => ({ orderId: param.id, via: json.via, idempotencyKey: header["idempotency-key"] }),
});

export const PAYMENT_LINK_TURN_OFF = defineOperation({
  mount: "/admin/orders",
  route: {
    operationId: "dashboard.orders.payment_link_turn_off",
    method: "delete",
    path: "/{id}/payment-link",
    tags: ["Admin - Orders"],
    summary: "Turn off every payment link of an order",
    description: "The links stop opening the order at once. A payment the buyer already started still lands on the order.",
    request: { params: paramsSchema },
    responses: response("The order's payment link state, with no active links"),
  },
  permission: { permission: PERMISSIONS.ORDERS_EDIT },
  agent: { batch: "forbidden" },
  when: "Use when an order's payment links must stop working, such as one sent to the wrong person.",
  input: async (_c, _db, { param }: { param: { id: string } }) => ({ orderId: param.id }),
});
