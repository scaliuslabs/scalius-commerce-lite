// src/server/routes/abandoned-checkouts.ts
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { abandonedCheckouts } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../middleware/auth";
import { getTrustedClientIp } from "../utils/client-ip";
import { ValidationError } from "../utils/api-error";
import { errorResponses, jsonBody, jsonResponse, messageResponse } from "../schemas/responses";
import { abandonedCheckoutConsentBox, normalizeAbandonedCheckoutSnapshot, readAbandonedCheckoutConsentBox, readAbandonedCheckoutRecovery, saveAbandonedCheckoutSnapshot, verifyCheckoutRecoveryToken } from "@scalius/core/modules/checkout";
import { applyUnsubmittedCheckoutConsent } from "@scalius/core/modules/customer-marketing";
import { typedPhoneCountry } from "@scalius/core/utils/store-country";
import { notificationSender } from "../background/notification-sender";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { NotFoundError } from "../utils/api-error";
import { successEnvelope } from "../schemas/responses";

import { ok } from "../utils/api-response";
const app = new OpenAPIHono<{ Bindings: Env }>();

// ─── POST / (Create or Update) ──────────────────────────────────────────────

const abandonedCheckoutSchema = z.object({
  checkoutId: z.string().min(1, "checkoutId is required"),
  customerPhone: z.string().optional(),
  checkoutData: z.record(z.string(), z.unknown()).openapi({ description: "Checkout data (arbitrary JSON)" })
});

const saveAbandonedCheckoutRoute = createRoute({
  agent: {
    exposure: "excluded",
    idempotency: "supported",
    reason: "Debounced browser form snapshot telemetry stores arbitrary checkout JSON and optional buyer phone; agent storefront context is the canonical cart and checkout state.",
  },
  method: "post",
  path: "/",
  tags: ["Abandoned Checkouts"],
  summary: "Save or update an abandoned checkout",
  request: { body: jsonBody(abandonedCheckoutSchema) },
  responses: { 200: jsonResponse("Abandoned checkout saved", messageResponse), ...errorResponses },
});

app.openapi(saveAbandonedCheckoutRoute, async (c) => {
  const db = c.get("db");
  const input = c.req.valid("json");
  const storeCountry = await typedPhoneCountry(db, [input.customerPhone, input.checkoutData.customerPhone].map((phone) => typeof phone === "string" ? phone : null));
  let snapshot: ReturnType<typeof normalizeAbandonedCheckoutSnapshot>;
  try {
    snapshot = normalizeAbandonedCheckoutSnapshot(input, storeCountry);
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : "Invalid checkout snapshot");
  }
  // A session that already placed its order writes nothing; the answer is the
  // same either way, so the public route never says whether an order exists.
  const previousConsent = await readAbandonedCheckoutConsentBox(db, snapshot.checkoutId);
  await saveAbandonedCheckoutSnapshot(db, snapshot);
  // The consent box, ticked or unticked since the last save, on a checkout
  // not placed yet: the buyer's consent from that moment (COMMERCE-HOOKS H20).
  const ip = getTrustedClientIp(c);
  await applyUnsubmittedCheckoutConsent(db, {
    checkoutSessionId: snapshot.checkoutId,
    phone: snapshot.customerPhone,
    email: typeof snapshot.checkoutData.customerEmail === "string" ? snapshot.checkoutData.customerEmail : null,
    previous: previousConsent,
    current: abandonedCheckoutConsentBox(snapshot.checkoutData) ?? null,
  }, {
    env: c.env as never,
    send: notificationSender(c),
    ip,
    rateLimitKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
  });

  return ok(c, { message: "Abandoned checkout saved." });
});

// ─── POST /recover (a recovery link's lines) ─────────────────────────────────

const recoverRoute = createRoute({
  agent: {
    exposure: "excluded",
    risk: "read",
    reason: "A buyer's own recovery link (a signed token in the page URL) read by the storefront's recovery page; an agent restores a cart through the storefront cart operations.",
  },
  method: "post",
  path: "/recover",
  tags: ["Abandoned Checkouts"],
  summary: "Read the lines a checkout recovery link puts back in the cart",
  description: "The storefront's /cart/recover/{token} page posts the link's token (cr1.…) here. A valid, unexpired token of a checkout that still exists answers its lines (product, variant, quantity, title, slug, the buyer's inputs and purchase options), the discount codes and market presence: no contact, no prices (the cart checks and prices them again). Anything else is not found.",
  request: { body: jsonBody(z.object({ token: z.string().min(1).max(200) }).strict()) },
  responses: {
    200: jsonResponse("The checkout's lines", successEnvelope(z.object({
      presence: z.string().nullable(),
      discountCodes: z.array(z.string()),
      lines: z.array(z.object({
        productId: z.string(),
        variantId: z.string().nullable(),
        quantity: z.number().int(),
        title: z.string(),
        slug: z.string().nullable(),
        properties: z.array(z.object({ key: z.string(), value: z.string(), label: z.string(), revision: z.string().optional() })),
        purchaseOptions: z.array(z.string()),
      })),
    }))),
    ...errorResponses,
  },
});

app.openapi(recoverRoute, async (c) => {
  const verified = await verifyCheckoutRecoveryToken(c.env, c.req.valid("json").token, Math.floor(Date.now() / 1000));
  const recovery = verified ? await readAbandonedCheckoutRecovery(c.get("db"), verified.id) : null;
  // One answer for a bad, expired or spent link: it never says which.
  if (!recovery || recovery.lines.length === 0) throw new NotFoundError("This link has expired.");
  return ok(c, recovery);
});

// ─── POST /cleanup ───────────────────────────────────────────────────────────

const cleanupSchema = z.object({
  checkoutId: z.string().min(1, "checkoutId is required for cleanup").max(128)
});

const cleanupRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "destructive",
    idempotency: "supported",
    reason: "Service-authenticated post-order browser-checkout cleanup is automatic lifecycle maintenance, not a buyer action.",
  },
  method: "post",
  path: "/cleanup",
  tags: ["Abandoned Checkouts"],
  summary: "Delete abandoned checkout after successful order",
  request: { body: jsonBody(cleanupSchema) },
  responses: { 200: jsonResponse("Abandoned checkout cleaned up", messageResponse), ...errorResponses },
});

// Auth middleware for cleanup
app.use("/cleanup", authMiddleware);

app.openapi(cleanupRoute, async (c) => {
  const db = c.get("db");
  const { checkoutId } = c.req.valid("json");

  await db
    .delete(abandonedCheckouts)
    .where(eq(abandonedCheckouts.checkoutId, checkoutId));

  return ok(c, {
    message: `Abandoned checkout record ${checkoutId} deleted.`
  });
});

export { app as abandonedCheckoutsRoutes };
