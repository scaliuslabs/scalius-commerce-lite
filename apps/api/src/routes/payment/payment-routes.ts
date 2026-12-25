import { presencePath } from "@scalius/shared/markets";
import { trimTrailingCharacter } from "@scalius/shared/text-scan";
// Public payment routes for every gateway, mounted at /payment:
//   POST /{provider}/session    create (or replay) a buyer payment session
//   POST /{provider}/reconcile  ask the provider whether the session was captured
//   GET|POST /{provider}/success|fail|cancel  hosted-gateway buyer returns
//
// `provider` is a built-in gateway id or an app provider's
// `<plugin id>:<provider id>`; both go through the same port.

import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import {
  reconcileHostedPaymentReturn,
  type HostedPaymentReturnResult,
  parsePaymentCorrelationId,
  type GatewayRequest,
  type PaymentGateway,
  type PaymentType,
} from "@scalius/core/modules/payments";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import { isPayLinkToken, readPayLink } from "@scalius/core/modules/orders";
import { validateReceiptToken } from "../../utils/order-receipt-token";
import { conflictResponse, successEnvelope, errorResponses, serviceUnavailableResponse } from "../../schemas/responses";
import { ok } from "../../utils/api-response";
import { NotFoundError } from "../../utils/api-error";
import { createPaymentSession, isPaymentSessionProcessingResult, shownPaymentSchema } from "./payment-session-create";
import { acceptedPaymentSessionProcessing, paymentSessionProcessingResponse } from "./payment-session-response";
import { answerOfReturn } from "./payment-return";
import {
  claimAndApplyPaymentEvent,
  loadCallbackSettings,
  reconcileOrderPayment,
  toGatewayRequest,
} from "./payment-events";

const app = new OpenAPIHono<{ Bindings: Env }>();
const RECEIPT_TOKEN_HEADER = "X-Receipt-Token";
const providerParamSchema = z.object({ provider: z.string().min(1).max(160) });

/** The buyer's proof for paying the order: its receipt, or the pay link staff sent (`order-kernel/pay-links.ts`). */
async function paymentProof(
  c: { req: { header: (name: string) => string | undefined } },
  db: Database,
  body: { orderId: string; receiptToken?: string },
): Promise<{ kind: "receipt"; receiptToken: string } | { kind: "pay_link"; token: string }> {
  const token = body.receiptToken ?? (c.req.header(RECEIPT_TOKEN_HEADER)?.trim() || undefined);
  if (isPayLinkToken(token)) {
    const link = await readPayLink(db, token);
    if (link?.state !== "active" || link.orderId !== body.orderId) throw new NotFoundError("Payment link not found");
    return { kind: "pay_link", token };
  }
  await validateReceiptToken(db, body.orderId, token);
  return { kind: "receipt", receiptToken: token! };
}

// ─── POST /{provider}/session ────────────────────────────────────────────────

const sessionSchema = z.object({
  orderId: z.string().min(1).max(80),
  receiptToken: z.string().min(1).max(2048).optional(),
  paymentType: z.enum(["full", "deposit", "balance"]).optional(),
  depositAmount: z.number().positive().optional(),
  replaceExistingAttempt: z.boolean().optional(),
  shown: shownPaymentSchema,
});

const cardSessionSchema = z.object({
  clientSecret: z.string().optional(),
  paymentIntentId: z.string().optional(),
  publishableKey: z.string(),
  amount: z.number(),
  currency: z.string(),
});

const hostedSessionSchema = z.object({
  gatewayUrl: z.string().optional(),
  sessionKey: z.string().optional(),
});

const createSessionRoute = createRoute({
  agent: {
    exposure: "excluded",
    risk: "financial",
    openWorld: true,
    sensitive: true,
    reason: "Requires raw receipt proof and returns a card client secret or hosted gateway session; use the secure storefront payment continuation.",
  },
  method: "post",
  path: "/{provider}/session",
  tags: ["Payments"],
  summary: "Create a payment session for an order with the given gateway",
  request: {
    params: providerParamSchema,
    body: { content: { "application/json": { schema: sessionSchema } } },
    headers: z.object({ [RECEIPT_TOKEN_HEADER]: z.string().optional() }),
  },
  responses: {
    200: {
      description: "Card flows return a client secret; hosted flows return the provider redirect URL",
      content: { "application/json": { schema: successEnvelope(z.union([cardSessionSchema, hostedSessionSchema])) } },
    },
    202: paymentSessionProcessingResponse,
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
});

app.openapi(createSessionRoute, async (c) => {
  const db = c.get("db");
  const { provider } = c.req.valid("param");
  const body = c.req.valid("json");
  const proof = await paymentProof(c, db, body);

  const result = await createPaymentSession(c, provider, {
    orderId: body.orderId,
    paymentType: body.paymentType,
    depositAmount: body.depositAmount,
    replaceExistingAttempt: body.replaceExistingAttempt,
    shown: body.shown,
    proof,
    returnTarget: { kind: proof.kind },
  });
  if (isPaymentSessionProcessingResult(result)) return acceptedPaymentSessionProcessing(c, result);
  return ok(c, (result.stripe ?? result.hosted)!);
});

// ─── POST /{provider}/reconcile ──────────────────────────────────────────────

const reconcileSchema = z.object({
  orderId: z.string().min(1).max(80),
  receiptToken: z.string().min(1).max(2048).optional(),
});

const reconcileResultSchema = z.object({
  status: z.enum(["pending", "scheduled", "settled"]),
  providerStatus: z.string().nullable(),
});

const reconcileRoute = createRoute({
  agent: {
    exposure: "excluded",
    risk: "financial",
    openWorld: true,
    idempotency: "supported",
    reason: "Provider reconciliation requires raw receipt proof; storefront.payment.status owns context-authorized safe reconciliation.",
  },
  method: "post",
  path: "/{provider}/reconcile",
  tags: ["Payments"],
  summary: "Verify and reconcile a gateway payment for a private order receipt",
  request: {
    params: providerParamSchema,
    body: { content: { "application/json": { schema: reconcileSchema } } },
    headers: z.object({ [RECEIPT_TOKEN_HEADER]: z.string().optional() }),
  },
  responses: {
    200: {
      description: "Payment is pending or already settled",
      content: { "application/json": { schema: successEnvelope(reconcileResultSchema) } },
    },
    202: {
      description: "Confirmed provider payment was scheduled for settlement",
      content: { "application/json": { schema: successEnvelope(reconcileResultSchema) } },
    },
    ...errorResponses,
    503: serviceUnavailableResponse,
  },
});

app.openapi(reconcileRoute, async (c) => {
  const db = c.get("db");
  const { provider } = c.req.valid("param");
  const body = c.req.valid("json");
  await paymentProof(c, db, body);

  const { data, accepted } = await reconcileOrderPayment({
    db,
    env: c.env,
    orderId: body.orderId,
    provider,
    providers: () => requestPaymentProviders(c),
    caller: c,
  });
  return accepted ? c.json({ success: true as const, data }, 202) : ok(c, data);
});

// ─── Hosted buyer returns ────────────────────────────────────────────────────
// The provider sends the buyer's browser back here (POST, sometimes GET).
// Return fields are context, never payment authority: a success is applied
// only after the gateway verifies it server-to-server.

type ReturnContext = Context<{ Bindings: Env }>;

function normalizePaymentType(value: string | undefined): PaymentType | "" {
  return value === "full" || value === "deposit" || value === "balance" ? value : "";
}

function callbackPaymentType(query: Record<string, string>): PaymentType | "" {
  return normalizePaymentType(query.payment_type ?? query.paymentType);
}

function callbackDepositAmount(query: Record<string, string>): string {
  const value = query.deposit_amount ?? query.depositAmount ?? "";
  const amount = Number(value);
  return value && Number.isFinite(amount) && amount > 0 ? value : "";
}

async function buildReturnRedirectUrl(
  c: ReturnContext,
  provider: string,
  request: GatewayRequest,
  orderId: string,
  result?: HostedPaymentReturnResult,
): Promise<string> {
  const storefront = trimTrailingCharacter((c.env?.STOREFRONT_URL || new URL(c.req.url).origin), "/");
  const order = orderId
    ? await c.get("db").select({ presence: orders.presence }).from(orders).where(eq(orders.id, orderId)).get()
    : null;
  if (orderId && !order) return `${storefront}/checkout?error=invalid_order`;
  // Back into the presence the order was placed on: a buyer who paid from /bn reads a Bangla receipt.
  const page = (path: string) => new URL(presencePath(order?.presence, path), storefront);
  const { query } = request;
  const returnTo = query.return_to ?? query.returnTo;
  const paymentType = callbackPaymentType(query);

  if (returnTo === "account" && orderId) {
    const url = page(`/account/orders/${encodeURIComponent(orderId)}`);
    url.searchParams.set("payment", provider);
    if (result) url.searchParams.set("result", result);
    if (paymentType) url.searchParams.set("paymentType", paymentType);
    return url.toString();
  }

  const continuationId = query.continuation_id ?? query.continuationId ?? "";
  if (returnTo === "agent" && /^acn_[A-Za-z0-9_-]{20}$/.test(continuationId)) {
    return new URL(`/checkout/continue/${encodeURIComponent(continuationId)}`, storefront).toString();
  }

  const url = page(returnTo === "pay" && orderId ? "/pay" : "/order-success");
  url.searchParams.set("orderId", orderId);
  url.searchParams.set("payment", provider);
  if (result) url.searchParams.set("result", result);
  if (paymentType) url.searchParams.set("paymentType", paymentType);
  const depositAmount = callbackDepositAmount(query);
  if (depositAmount) url.searchParams.set("depositAmount", depositAmount);
  return url.toString();
}

async function hostedGateway(c: ReturnContext): Promise<PaymentGateway> {
  const providerId = c.req.param("provider");
  const gateway = (await requestPaymentProviders(c, providerId)).get(providerId);
  if (!gateway?.verifyReturn) throw new NotFoundError("Payment gateway not found");
  return gateway;
}

async function handleSuccessReturn(c: ReturnContext): Promise<Response> {
  const gateway = await hostedGateway(c);
  const request = await toGatewayRequest(c);
  if (!gateway.returnCorrelationId) return handleAuthenticatedReturn(c, gateway, request);
  const correlationId = gateway.returnCorrelationId(request) || request.query.tran_id || "";
  const orderId = request.query.order_id?.trim() || parsePaymentCorrelationId(correlationId).orderId;
  if (request.method === "POST") {
    try {
      const db = c.get("db");
      const loaded = await loadCallbackSettings(gateway, db, c.env);
      if (loaded.status === "ready") {
        const { event } = await answerOfReturn(db, gateway, loaded.settings, request, { orderId, paymentType: callbackPaymentType(request.query) });
        if (event && (event.kind === "confirmed" || event.kind === "authorized")) {
          await claimAndApplyPaymentEvent({
            db,
            caller: c,
            provider: gateway.id,
            event,
            source: "buyer_return",
          });
        }
      }
    } catch (error) {
      console.warn("[payment-return] Buyer-return payment verification did not settle before redirect", {
        provider: gateway.id,
        error: error instanceof Error ? error.message : "verification_failed",
      });
    }
  }
  return c.redirect(await buildReturnRedirectUrl(c, gateway.id, request, orderId));
}

async function handleUnsuccessfulReturn(c: ReturnContext, result: HostedPaymentReturnResult): Promise<Response> {
  const gateway = await hostedGateway(c);
  const request = await toGatewayRequest(c);
  if (!gateway.returnCorrelationId) return handleAuthenticatedReturn(c, gateway, request);
  // Unsigned returns: only the provider-posted correlation id can select an
  // attempt; query values remain redirect context and must agree with it.
  const correlationId = gateway.returnCorrelationId(request);
  const parsed = parsePaymentCorrelationId(correlationId);
  const queryOrderId = request.query.order_id?.trim() ?? "";
  const queryPaymentType = callbackPaymentType(request.query);
  const orderId = queryOrderId || (correlationId ? parsed.orderId : "");
  const paymentType = queryPaymentType || parsed.paymentType;
  const contextMatches = Boolean(
    correlationId &&
    orderId &&
    paymentType &&
    (!queryOrderId || !parsed.orderId || queryOrderId === parsed.orderId) &&
    (!queryPaymentType || !parsed.paymentType || queryPaymentType === parsed.paymentType)
  );
  const outcome = contextMatches && paymentType
    ? await reconcileHostedPaymentReturn(c.get("db"), {
        orderId,
        gateway: gateway.id,
        paymentType,
        result,
        providerCorrelationId: correlationId,
      })
    : "ignored";
  return c.redirect(await buildReturnRedirectUrl(c, gateway.id, request, orderId, outcome === "retry_ready" ? result : undefined));
}

/**
 * Gateways without an unsigned correlation id (app providers) answer every
 * return, whatever its path or method, by authenticating it with the
 * provider: a confirmed or authorized payment is claimed once like a webhook; a failed or
 * cancelled one releases the attempt its authenticated merchant reference
 * names, so the buyer can try again. Query values stay redirect context.
 */
async function handleAuthenticatedReturn(c: ReturnContext, gateway: PaymentGateway, request: GatewayRequest): Promise<Response> {
  const db = c.get("db");
  let orderId = request.query.order_id?.trim() ?? "";
  let result: HostedPaymentReturnResult | undefined;
  try {
    const loaded = await loadCallbackSettings(gateway, db, c.env);
    const answer = loaded.status === "ready"
      ? await answerOfReturn(db, gateway, loaded.settings, request, { orderId, paymentType: callbackPaymentType(request.query) })
      : null;
    if (answer?.tookNothing) result = "cancelled";
    if (answer?.event) {
      const { event } = answer;
      orderId = event.orderId;
      if (event.kind === "confirmed" || event.kind === "authorized") {
        await claimAndApplyPaymentEvent({ db, caller: c, provider: gateway.id, event, source: "buyer_return" });
      } else if ((event.kind === "failed" || event.kind === "cancelled") && event.correlationId) {
        const parsed = parsePaymentCorrelationId(event.correlationId);
        if (parsed.paymentType && parsed.orderId === event.orderId) {
          const outcome = await reconcileHostedPaymentReturn(db, {
            orderId: event.orderId,
            gateway: gateway.id,
            paymentType: parsed.paymentType,
            result: event.kind,
            providerCorrelationId: event.correlationId,
          });
          if (outcome === "retry_ready") result = event.kind;
        }
      }
    }
  } catch (error) {
    console.warn("[payment-return] Buyer-return payment verification did not settle before redirect", {
      provider: gateway.id,
      error: error instanceof Error ? error.name : "verification_failed",
    });
  }
  return c.redirect(await buildReturnRedirectUrl(c, gateway.id, request, orderId, result));
}

app.on(["GET", "POST"], "/:provider/success", handleSuccessReturn);
app.on(["GET", "POST"], "/:provider/fail", (c) => handleUnsuccessfulReturn(c, "failed"));
app.on(["GET", "POST"], "/:provider/cancel", (c) => handleUnsuccessfulReturn(c, "cancelled"));

export const paymentRoutes = app;
