// Saved payment methods and payments without the buyer in the stable app API
// (operation-registry/README.md), mounted at /admin/resources: what a
// subscriptions or B2B app needs from core, and nothing of its own logic.
//
// - `payment_methods.list` / `payment_methods.delete`: a customer's methods
//   kept by their providers. The provider's reference never leaves the store:
//   an app sees the method id, the provider, brand, last four digits, expiry
//   and label, and only the methods kept for its own purchase options.
// - Every operation here needs the Sensitive `write_payment_methods`
//   (orders.charge_saved_methods), not `write_payments` (security audit N3);
//   an app charges only a method it owns.
// - `payments.charge`: charges a saved method for an order with money due,
//   off-session; `capture: "manual"` only authorizes.
// - `payments.capture` / `payments.void`: settle or release an authorization;
//   an app only what its own charges hold.
//
// Every write is financial and takes the required Idempotency-Key: the core
// command (payments/saved-method-charges.ts) claims locally before the
// provider call, passes a key derived from it as the provider's idempotency
// key and records the outcome, so a repeat answers the first outcome and
// never charges twice. A decline is 422 `payment_declined`; a lost provider
// answer is 503 `payment_outcome_unknown` (repeat the same request).
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import { and, eq, isNull } from "drizzle-orm";
import { customers } from "@scalius/database/schema";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import {
  CUSTOMER_PAYMENT_METHODS_LIST_LIMIT,
  captureAuthorizedPayment,
  chargeSavedPaymentMethod,
  listCustomerPaymentMethods,
  removeCustomerPaymentMethod,
  voidAuthorizedPayment,
  type ApplyProviderPaymentEvent,
  type ChargeSavedPaymentMethodInput,
  type CustomerPaymentMethodView,
  type PaymentProvidersSource,
  type PaymentCommandActor,
  type SavedMethodPaymentOutcome,
} from "@scalius/core/modules/payments";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { AppError, NotFoundError } from "../../utils/api-error";
import { created, ok } from "../../utils/api-response";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import {
  errorResponses,
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  successEnvelope,
} from "../../schemas/responses";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import { readPaymentRepresentation } from "../../events/representations";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import { claimAndApplyPaymentEventNow } from "../payment/payment-events";
import { executionContextOf } from "../../background/after-response";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "./idempotency";
import { optionalOrderRevisionSchema } from "./order-resource";
import { minorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
});

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const isoTimestamp = z.string().openapi({ format: "date-time" });
const PaymentResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.payment, "PaymentResource");

const PaymentMethodResource = z.object({
  id: z.string().openapi({ description: "The saved method (`cpm_…`): pass it as `paymentMethodId` to charge it." }),
  customerId: z.string(),
  providerId: z.string().openapi({ description: "The payment provider that keeps it (`<app id>:<provider id>`)." }),
  brand: z.string().nullable().openapi({ description: "The card network or wallet, lower case (`visa`)." }),
  last4: z.string().nullable().openapi({ description: "The last four digits; the full number never reaches the store." }),
  expiryMonth: z.number().int().nullable(),
  expiryYear: z.number().int().nullable(),
  label: z.string().nullable(),
  status: z.enum(["active", "removed"]),
  sourceOrderId: z.string().nullable().openapi({ description: "The order whose payment kept it." }),
  ownerAppId: z.string().nullable().openapi({ description: "The app whose purchase option the buyer kept it for: the only app that may charge it (null: only staff may). An app lists and charges only its own." }),
  purchaseOptionId: z.string().nullable().openapi({ description: "That purchase option (`<app id>.<key>`), when the order named exactly one." }),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
}).openapi("PaymentMethodResource");

/**
 * A charge, capture or void answers the order payment (`{ payment }`, null
 * while the provider has not answered) with the attempt's outcome beside it
 * (audit L1: a write answers its resource).
 */
const paymentOutcomeSchema = z.object({
  outcome: z.enum(["succeeded", "authorized", "pending", "voided"]).openapi({
    description: "`succeeded`: captured and credited to the order. `authorized`: held, capture it with payments.capture. `pending`: the provider answers later by webhook; read the order. `voided`: the hold was released.",
  }),
  orderId: z.string(),
  providerId: z.string(),
  amountMinor: minorMoney(z.number().int(), "named").openapi({ description: "In minor units of `currency`." }),
  currency: z.string().length(3),
  payment: PaymentResource.nullable().openapi({ description: "The order payment, once the provider's answer landed." }),
  replayed: z.boolean().openapi({ description: "True when this answers a request already handled (the same Idempotency-Key, or an authorization already settled)." }),
});

function methodResource(method: CustomerPaymentMethodView): z.infer<typeof PaymentMethodResource> {
  return {
    id: method.id,
    customerId: method.customerId,
    providerId: method.providerId,
    brand: method.brand,
    last4: method.last4,
    expiryMonth: method.expiryMonth,
    expiryYear: method.expiryYear,
    label: method.label,
    status: method.status,
    sourceOrderId: method.sourceOrderId,
    ownerAppId: method.ownerPluginId,
    purchaseOptionId: method.purchaseOptionId,
    createdAt: iso(method.createdAt),
    updatedAt: iso(method.updatedAt),
  };
}

const requiredKeyHeaders = z.object({
  "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
    description: "Required: one key is one payment attempt; a repeat answers its first outcome and never charges twice.",
  }),
});

const writeResponses = {
  422: jsonResponse("Declined by the provider (`payment_declined`), or a key reused for another request", errorResponses[400].content["application/json"].schema),
};

/**
 * Who asks, from the request's principal (security audit N3): an app reaches
 * only the methods kept for its own purchase options and the money its own
 * charges hold; staff and agents acting for them reach everything.
 */
function actorOf(c: Context<{ Bindings: Env }>): PaymentCommandActor {
  const plugin = c.get("pluginPrincipal");
  return plugin ? { kind: "app", pluginId: plugin.pluginId } : { kind: "staff" };
}

/** The command's dependencies: the request's gateways, credentials and the one event claim. */
function deps(c: Context<{ Bindings: Env }>): { providers: PaymentProvidersSource; encryptionKey: string | undefined; applyEvent: ApplyProviderPaymentEvent } {
  const db = c.get("db");
  return {
    providers: () => requestPaymentProviders(c),
    encryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
    applyEvent: ({ provider, event, source }) =>
      claimAndApplyPaymentEventNow({ db, env: c.env, ctx: executionContextOf(c), provider, event, source }),
  };
}

async function outcomeBody(c: Context, outcome: SavedMethodPaymentOutcome) {
  if (outcome.outcome === "declined") {
    throw new AppError(422, "payment_declined", outcome.declineReason ?? "The provider declined the payment.", {
      ...(outcome.declineCode ? { declineCode: outcome.declineCode } : {}),
      orderId: outcome.orderId,
    });
  }
  const payment = outcome.paymentId ? await readPaymentRepresentation(c.get("db"), outcome.paymentId) : null;
  return {
    outcome: outcome.outcome,
    orderId: outcome.orderId,
    providerId: outcome.providerId,
    amountMinor: outcome.amountMinor,
    currency: outcome.currency,
    payment: payment ?? null,
    replayed: outcome.replayed,
  };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.payment_methods.list",
  permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS,
  // A customer's saved methods; the provider's reference never leaves the store.
  when: "Use when listing the cards or wallets a customer saved for later charges (brand and last four digits only).",
  method: "get",
  path: "/payment-methods",
  tags: ["App API - Payments"],
  summary: "List a customer's saved payment methods",
  description: "The customer's active payment methods kept by their providers (a card or wallet saved with a subscription's first payment), oldest first, at most 50. An app sees only the methods kept for its own purchase options. The provider's own reference never leaves the store.",
  request: { query: z.object({ customerId: z.string().min(1).max(128), ...boundedPageQuery(CUSTOMER_PAYMENT_METHODS_LIST_LIMIT) }) },
  responses: {
    200: jsonResponse("The saved methods, oldest first", successEnvelope(z.object({ paymentMethods: z.array(PaymentMethodResource), nextCursor: nextCursorSchema }))),
  },
}), async (c) => {
  const db = c.get("db");
  const { customerId } = c.req.valid("query");
  const customer = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.id, customerId), isNull(customers.deletedAt))).get();
  if (!customer) throw new NotFoundError("Customer not found");
  const query = c.req.valid("query");
  const page = boundedPage((await listCustomerPaymentMethods(db, customerId, actorOf(c))).map(methodResource), {
    name: "payment_methods",
    cursor: query.cursor,
    limit: query.limit,
    id: (method) => method.id,
    sort: { kind: "text", value: (method) => method.createdAt },
  });
  return ok(c, { paymentMethods: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.payment_methods.delete",
  permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS,
  agent: { risk: "destructive", openWorld: true, idempotency: "required", batch: "forbidden" },
  when: "Use when removing a customer's saved card or wallet so it is never charged again.",
  method: "delete",
  path: "/payment-methods/{id}",
  tags: ["App API - Payments"],
  summary: "Remove a saved payment method",
  description: "Detaches the method at its provider, then removes it: it can no longer be charged. A repeat returns the removed method. Send an Idempotency-Key.",
  request: { params: z.object({ id: z.string().min(1).max(128) }), headers: requiredKeyHeaders },
  responses: { 200: jsonResponse("The removed method", successEnvelope(z.object({ paymentMethod: PaymentMethodResource }))), ...writeResponses },
  errors: [409, 503],
}), async (c) => {
  const removed = await removeCustomerPaymentMethod(c.get("db"), {
    methodId: c.req.valid("param").id,
    actor: actorOf(c),
    ...deps(c),
  });
  return ok(c, { paymentMethod: methodResource(removed) });
});

const chargeBody = z.object({
  paymentMethodId: z.string().min(1).max(128).openapi({ description: "A saved method of the order's customer (payment_methods.list)." }),
  amountMinor: minorMoney(z.union([
    z.literal("balance"),
    minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT), "order"),
  ], { error: "Say what to charge: `amountMinor` is an amount in minor units of the order's currency, or \"balance\" for all that is due. Leaving it out meant \"balance\" before 2.0.0." }), "order").openapi({
    description: "What to charge: an amount in minor units of the order's `currency` that the order takes (a deposit), or `balance`: its whole `balanceDueMinor`.",
  }),
  capture: z.enum(["automatic", "manual"]).default("automatic").openapi({
    description: "`manual` only authorizes (money held): capture it with payments.capture or release it with payments.void. Needs a provider that authorizes.",
  }),
  expectedRevision: optionalOrderRevisionSchema,
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.payments.charge",
  // Payments without the buyer (a saved method charged, an authorization
  // captured or voided) take a card's money without its owner: their own
  // sensitive permission, separate from recording a payment (an app:
  // write_payment_methods; security audit N3). Reading a customer's
  // saved methods belongs to the same permission: whoever may charge them
  // lists them, and no other scope sees them.
  permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS,
  // Payments without the buyer (routes/admin/resources-payment-methods.ts):
  // a saved method charged off-session, an authorization captured or voided.
  // Each claims locally before the provider call under a key derived from
  // the required Idempotency-Key, so a repeat answers the first outcome.
  agent: { risk: "financial", openWorld: true, idempotency: "required", batch: "forbidden", revision: "optional" },
  when: "Use when charging a customer's saved card or wallet for an order without the buyer (a subscription renewal), in minor units.",
  method: "post",
  path: "/orders/{id}/payments/charge",
  tags: ["App API - Payments"],
  summary: "Charge a customer's saved payment method for an order",
  description: "Charges the order's customer's saved payment method without the buyer (a subscription renewal). An app may charge only a method kept for its own purchase option (`ownerAppId`); any other reads as 404. The order must have money due, not be cancelled, and take a provider payment (its own provider, or an invoice with nothing paid yet, which the payment switches to the provider). The payment lands through the same kernel as a webhook: `payment.updated`, and `order.paid` once nothing is due. A decline is 422 `payment_declined`. When the provider gave no answer, 503 `payment_outcome_unknown`: send the same request again with the same Idempotency-Key; until then the order takes no other charge. Amounts are minor units of the order's currency.",
  request: { params: z.object({ id: z.string().min(1).max(128) }), headers: requiredKeyHeaders, body: jsonBody(chargeBody) },
  responses: { 201: jsonResponse("The outcome", successEnvelope(paymentOutcomeSchema)), ...writeResponses },
  errors: [409, 503],
}), async (c) => {
  const outcome = await chargeSavedPaymentMethod(c.get("db"),
    await savedMethodChargeOf(c, c.req.valid("param").id, c.req.valid("json"), c.req.valid("header")["idempotency-key"]));
  return created(c, await outcomeBody(c, outcome));
});

/** A charge's input, from its validated request (the route and its prepare). */
export async function savedMethodChargeOf(
  c: Context<{ Bindings: Env }>,
  orderId: string,
  body: z.output<typeof chargeBody>,
  headerKey: string | undefined,
): Promise<ChargeSavedPaymentMethodInput> {
  return {
    orderId,
    paymentMethodId: body.paymentMethodId,
    actor: actorOf(c),
    ...(body.amountMinor === "balance" ? {} : { amountMinor: body.amountMinor }),
    capture: body.capture,
    ...(body.expectedRevision !== undefined ? { expectedVersion: body.expectedRevision } : {}),
    requestKey: await scopedRequestKey(c, "dashboard.resources.payments.charge", headerKey),
    ...deps(c),
  };
}

const paymentIdParam = z.object({ id: z.string().min(1).max(128).openapi({ description: "The authorized payment's id (payments.list)." }) });

app.openapi(createRoute({
  operationId: "dashboard.resources.payments.capture",
  permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS,
  agent: { risk: "financial", openWorld: true, idempotency: "required", batch: "forbidden" },
  when: "Use when capturing a payment that was only authorized (authorize at order, capture at shipping).",
  method: "post",
  path: "/payments/{id}/capture",
  tags: ["App API - Payments"],
  summary: "Capture an authorized payment",
  description: "Captures an authorization for what its order still owes, at most what is held (less when goods came back since; `amountMinor` says what was taken): the payment becomes `succeeded` and is credited to its order (`payment.updated`, `order.paid` once nothing is due). When the order owes nothing any more the hold is released instead: `voided`. One capture per authorization whatever the key: a repeat answers the first outcome. An app captures only what its own payments.charge holds; any other payment reads as 404. Send an Idempotency-Key.",
  request: { params: paymentIdParam, headers: requiredKeyHeaders },
  responses: { 200: jsonResponse("The outcome", successEnvelope(paymentOutcomeSchema)), ...writeResponses },
  errors: [409, 503],
}), async (c) => {
  const outcome = await captureAuthorizedPayment(c.get("db"), { paymentId: c.req.valid("param").id, actor: actorOf(c), ...deps(c) });
  return ok(c, await outcomeBody(c, outcome));
});

app.openapi(createRoute({
  operationId: "dashboard.resources.payments.void",
  permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS,
  agent: { risk: "financial", openWorld: true, idempotency: "required", batch: "forbidden" },
  when: "Use when releasing a payment that was only authorized, without charging it.",
  method: "post",
  path: "/payments/{id}/void",
  tags: ["App API - Payments"],
  summary: "Void an authorized payment",
  description: "Releases an authorization at its provider: the payment becomes `cancelled` (`payment.updated`) and the order stays unpaid. A captured payment is refunded instead. An app releases only what its own payments.charge holds; any other payment reads as 404. Send an Idempotency-Key.",
  request: { params: paymentIdParam, headers: requiredKeyHeaders },
  responses: { 200: jsonResponse("The outcome", successEnvelope(paymentOutcomeSchema)), ...writeResponses },
  errors: [409, 503],
}), async (c) => {
  const outcome = await voidAuthorizedPayment(c.get("db"), { paymentId: c.req.valid("param").id, actor: actorOf(c), ...deps(c) });
  return ok(c, await outcomeBody(c, outcome));
});

export { app as adminResourcePaymentMethodRoutes };
