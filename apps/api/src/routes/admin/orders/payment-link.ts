// An order's payment link: whether the order can be paid online now, sending
// the buyer a private link to do it, and turning its links off. The check is
// the payment session route's own (`resolvePaymentSessionRecovery`), so staff
// never send a link that would then refuse to pay.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { PAYMENT_REFUSAL_CODES } from "@scalius/shared/buyer-order-view";
import { and, eq, exists, notInArray, or } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Database } from "@scalius/database/client";
import { codTracking, deliveryShipments, orders, paymentPlans } from "@scalius/database/schema";
import { getEmailProviderReadiness } from "@scalius/core/integrations/email";
import { getSmsProviderReadiness } from "@scalius/core/integrations/sms";
import { buyerStorefrontLink, getNotificationChannels, maskEmail, maskPhone, recordAndSendNotification } from "@scalius/core/modules/notifications";
import { allowPayLinks, issuePayLink, payLinksOf, recordOrderEvent, turnOffPayLinks } from "@scalius/core/modules/orders";
import { isReady } from "@scalius/shared/readiness";
import { SETTLED_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { notificationSender } from "../../../background/notification-sender";
import { requestAppProviders } from "../../../plugins/providers/app-providers";
import { successEnvelope } from "../../../schemas/responses";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../../schemas/timestamps";
import { AppError, NotFoundError, ServiceUnavailableError, ValidationError } from "../../../utils/api-error";
import { ok } from "../../../utils/api-response";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { resolvePaymentSessionRecovery } from "../../payment/payment-session-create";
import { adminRouter } from "../admin-router";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "../idempotency";
import { requestActorId } from "../request-actor";

const app = adminRouter();
const paramsSchema = z.object({ id: z.string() });
const PAYMENT_LINK_VIAS = ["copy", "email", "sms"] as const;

const paymentLinkSchema = z.object({
  payable: z.boolean().openapi({ description: "The order can be paid online now; when false, `refusal` says why." }),
  refusal: z.enum(PAYMENT_REFUSAL_CODES).nullable().openapi({
    description: "Why a link would not take a payment: `not_payable` (paid, cancelled or refunded), `no_online_method` (the store has no online payment method turned on), `checkout_expired` (an unpaid checkout ran out: place the order again), `payment_held` (a card is authorized for the order: charge or cancel it first), `payment_in_progress` and `order_busy` (try again soon), `method_unavailable` and `method_not_accepted` (no turned-on method can take this order).",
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
  off: z.boolean().openapi({ description: "Staff turned the order's links off: no order email or message still waiting makes one. Sending a link turns them on again." }),
  courier: z.string().nullable().openapi({
    description: "The courier or the store's own rider that has the parcel and was told what cash to collect; empty when it has no name. Paying online does not change that: ask them to collect less.",
  }),
}).openapi("OrderPaymentLink");

const response = (description: string) => ({
  200: { description, content: { "application/json": { schema: successEnvelope(paymentLinkSchema) } } },
});

type LinkContext = Parameters<typeof resolvePaymentSessionRecovery>[0];

/**
 * Who has an open parcel of the order and was told to collect cash for it, a
 * courier company or the store's own rider: a cash order, or the rest of a
 * plan whose deposit is paid. Their name, empty when staff gave none.
 */
async function courierCollecting(db: Database, orderId: string): Promise<string | null> {
  const parcel = await db.select({ courierName: deliveryShipments.courierName, providerId: deliveryShipments.providerId, providerType: deliveryShipments.providerType })
    .from(deliveryShipments)
    .where(and(
      eq(deliveryShipments.orderId, orderId),
      notInArray(deliveryShipments.status, [...SETTLED_SHIPMENT_STATUSES]),
      or(
        exists(db.select({ id: codTracking.orderId }).from(codTracking).where(eq(codTracking.orderId, orderId))),
        exists(db.select({ id: paymentPlans.id }).from(paymentPlans).where(and(eq(paymentPlans.orderId, orderId), eq(paymentPlans.status, "deposit_paid")))),
      ),
    ))
    .limit(1).get();
  return parcel ? parcel.courierName?.trim() || (parcel.providerId ? parcel.providerType : "") : null;
}

async function readPaymentLink(c: LinkContext, orderId: string): Promise<{ link: z.infer<typeof paymentLinkSchema>; presence: string | null }> {
  const db = c.get("db");
  const env = c.env as unknown as Record<string, unknown>;
  const order = await db.select({
    email: orders.customerEmail,
    phone: orders.customerPhone,
    currency: orders.currencyCode,
    presence: orders.presence,
    deletedAt: orders.deletedAt,
    paymentTermsDays: orders.paymentTermsDays,
  }).from(orders).where(eq(orders.id, orderId)).get();
  if (!order || order.deletedAt) throw new NotFoundError("Order not found");
  // A link's own check: any holder may pay, nobody's card is kept.
  const recovery = await resolvePaymentSessionRecovery(c, { orderId, proof: { kind: "pay_link", token: "staff" } });
  const encryptionKey = getCredentialEncryptionKey(env);
  const appProviders = requestAppProviders(c);
  const rule = (await getNotificationChannels(db)).payment_request ?? [];
  const [emailReady, smsReady, links, courier] = await Promise.all([
    order.email && rule.includes("email") ? getEmailProviderReadiness({ db, encryptionKey, env, appProviders }).then(isReady) : false,
    order.phone && rule.includes("sms") ? getSmsProviderReadiness(db, encryptionKey, appProviders).then(isReady) : false,
    payLinksOf(db, orderId),
    order.paymentTermsDays ? null : courierCollecting(db, orderId),
  ]);
  return {
    presence: order.presence,
    link: {
      payable: recovery.eligible,
      refusal: recovery.refusal,
      amountDue: recovery.amountDue,
      currency: order.currency,
      paymentType: recovery.paymentType,
      methods: recovery.gateways,
      sendTo: { email: emailReady ? maskEmail(order.email!) : null, sms: smsReady ? maskPhone(order.phone!) : null },
      activeLinks: links.count,
      expiresAt: links.expiresAt === null ? null : new Date(links.expiresAt * 1000).toISOString(),
      off: links.off,
      courier,
    },
  };
}

/** Every refusal of sending a link, writing nothing: an agent's is checked before the owner is asked (agent-access/prepare.ts). */
export async function preparePaymentLink(c: LinkContext, orderId: string, via: (typeof PAYMENT_LINK_VIAS)[number]) {
  const { link, presence } = await readPaymentLink(c, orderId);
  if (!link.payable) {
    throw new AppError(409, "payment_link_not_payable", "This order can't be paid online right now.", { refusal: link.refusal });
  }
  if (!buyerStorefrontLink(c.env.STOREFRONT_URL, presence, "/")) throw new ServiceUnavailableError("Storefront URL is not configured.");
  const sentTo = via === "copy" ? null : link.sendTo[via];
  if (via !== "copy" && !sentTo) {
    throw new ValidationError(via === "email"
      ? "This order can't be emailed: it has no email, or email messages are off or not set up."
      : "This order can't be texted: it has no phone, or SMS is off or not set up.");
  }
  return { presence, sentTo };
}

const paymentLinkRoute = createRoute({
  operationId: "dashboard.orders.payment_link_get",
  permission: PERMISSIONS.ORDERS_VIEW,
  when: "Use when checking whether an order can be paid online now, how much it owes, or why not, before sending a payment link.",
  method: "get",
  path: "/{id}/payment-link",
  tags: ["Admin - Orders"],
  summary: "Check whether an order can be paid online and how a payment link would be sent",
  request: { params: paramsSchema },
  responses: response("Whether a payment link would work, the amount, and where it can be sent"),
  errors: [409, 503],
});

app.openapi(paymentLinkRoute, async (c) => ok(c, (await readPaymentLink(c, c.req.valid("param").id)).link));

const sendPaymentLinkRoute = createRoute({
  operationId: "dashboard.orders.payment_link_send",
  permission: PERMISSIONS.ORDERS_EDIT,
  // It asks the buyer for money and may answer with the private link: approved like any money action.
  agent: { risk: "financial", openWorld: true, idempotency: "supported", batch: "forbidden" },
  when: "Use when a buyer should pay an order online: an unpaid or failed payment, cash on delivery they want to prepay, an invoice, or the rest after a deposit.",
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
  },
  errors: [409, 503],
});

app.openapi(sendPaymentLinkRoute, async (c) => {
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const { via } = c.req.valid("json");
  const idempotencyKey = c.req.valid("header")["idempotency-key"];
  const { presence, sentTo } = await preparePaymentLink(c, orderId, via);
  const requestKey = await scopedRequestKey(c, "dashboard.orders.payment_link_send", idempotencyKey ?? nanoid());
  const sent = { orderId, kind: "payment_link" as const, actorId: requestActorId(c), data: { change: "sent", via }, requestKey };

  if (via === "copy") {
    // The token rests nowhere: not in the retry record either.
    c.set("idempotencySecretResponse", true);
    const issued = (await issuePayLink(db, { orderId, for: "staff" }))!;
    await recordOrderEvent(db, sent);
    return ok(c, {
      url: buyerStorefrontLink(c.env.STOREFRONT_URL, presence, issued.path),
      sentTo: null,
      expiresAt: new Date(issued.expiresAt * 1000).toISOString(),
    });
  }

  // The message carries how often the links were off before it: turned off once more, it is not sent.
  const { turnedOff } = await allowPayLinks(db, orderId);
  await recordAndSendNotification({
    db,
    send: notificationSender(c),
    notification: {
      subjectType: "order",
      subjectId: orderId,
      audience: "customer",
      notificationType: "payment_request",
      dedupeKey: `payment_request:${orderId}:${requestKey}`,
      source: "dashboard-payment-link",
      // The link itself is made when the message goes out.
      data: { channel: via, turnedOff },
    },
  });
  await recordOrderEvent(db, sent);
  return ok(c, { url: null, sentTo, expiresAt: null });
});

const turnOffPaymentLinkRoute = createRoute({
  operationId: "dashboard.orders.payment_link_turn_off",
  permission: PERMISSIONS.ORDERS_EDIT,
  agent: { batch: "forbidden" },
  when: "Use when an order's payment links must stop working, such as one sent to the wrong person.",
  method: "delete",
  path: "/{id}/payment-link",
  tags: ["Admin - Orders"],
  summary: "Turn off every payment link of an order",
  description: "The links stop opening the order at once, no order email carries one, and a message with one that is still waiting is not sent, until staff send a new link. A payment the buyer already started still lands on the order.",
  request: { params: paramsSchema },
  responses: response("The order's payment link state, with no active links"),
  errors: [409, 503],
});

app.openapi(turnOffPaymentLinkRoute, async (c) => {
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  if (await turnOffPayLinks(db, orderId)) await recordOrderEvent(db, { orderId, kind: "payment_link", actorId: requestActorId(c), data: { change: "off" } });
  return ok(c, (await readPaymentLink(c, orderId)).link);
});

export { app as adminOrderPaymentLinkRoutes };
