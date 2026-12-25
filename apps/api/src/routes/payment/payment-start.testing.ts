// Test-only: a store with one cash order placed by staff, its payment routes
// and two test gateways, for the tests of how a payment starts
// (payment-start.*.test.ts). A test mocks `requestPaymentProviders` with
// `payStore.providers`. Amounts are integer minor units (paisa).
import { settleTestBackground } from "../../../../../scripts/test-background.mjs";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { Database } from "@scalius/database/client";
import { recordOrderFulfilment } from "@scalius/core/modules/fulfilment";
import { confirmManualOrderAmendment, createOrder, createOrderSchema, previewManualOrderAmendment, recordOrderReceipt, updateOrderStatus } from "@scalius/core/modules/orders";
import { createPaymentProviders, type PaymentEvent, type PaymentProviders } from "@scalius/core/modules/payments";
import { checkoutDocument, currencyDocument, paymentMethodsDocument } from "@scalius/core/modules/settings";
import { createFakeGateway } from "@scalius/core/testing";
import { errorResponseFromError } from "../../utils/api-response";
import { paymentWebhookRoutes } from "../webhooks/payments";
import { paymentRoutes } from "./payment-routes";

export const METHOD_A = "acme.first:pay";
export const METHOD_B = "acme.second:pay";
const STAFF = "staff_1";
const buyer = { customerName: "Rahim Uddin", customerPhone: "+8801712345678", customerEmail: null, notes: null, discountMinor: null, shippingMinor: 6_000 };
const address = { city: "dhaka", zone: "mirpur", shippingAddress: "House 12, Road 7, Mirpur" };

export const PAY_STORE_SQL = `
  INSERT INTO "user" (id, name, email, email_verified, role, is_super_admin) VALUES ('${STAFF}', 'Staff', 'staff@example.test', 1, 'admin', 1);
  INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_case', 'Case', 'case', 50000, 1);
  INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, fulfillment_kind)
    VALUES ('v_case', 'p_case', 'CASE-1', 50000, 5000, 1, 1, 'physical');
  INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active)
    VALUES ('dhaka', 'Dhaka', 'BD', 1, NULL, '{}', '{}', 1), ('mirpur', 'Mirpur', 'BD', 2, 'dhaka', '{}', '{}', 1);
  INSERT INTO delivery_zones (id, name) VALUES ('dz_bd', 'Bangladesh');
  INSERT INTO delivery_zone_regions (country_code, zone_id) VALUES ('BD', 'dz_bd');
  INSERT INTO shipping_methods (id, name, fee_minor, kind, zone_id) VALUES ('m_ship', 'Courier', 6000, 'delivery', 'dz_bd');
`;

export interface Started { status: number; data: { sessionKey?: string; status?: string; retryAfterSeconds?: number }; error: { code: string; details?: Record<string, unknown> } | null }

export async function createPayStore(db: Database, env: Env, ctx: ExecutionContext) {
  const gateways = { [METHOD_A]: createFakeGateway(METHOD_A), [METHOD_B]: createFakeGateway(METHOD_B) };
  // A session's reference names it at its provider: unique over the whole store, as a provider's is.
  let sessions = 0;
  /** The holds each provider let go, by reference; `refusing` ones it does not. */
  const holds = { released: [] as string[], refusing: false };
  for (const [id, { gateway, state }] of Object.entries(gateways)) {
    Object.assign(gateway, { capabilities: ["manualCapture"] });
    gateway.capture = async () => { throw new Error("not used"); };
    gateway.void = async ({ providerRef }) => {
      if (holds.refusing) return { status: "declined", reason: "The hold cannot be released" };
      holds.released.push(providerRef);
      return { status: "voided" };
    };
    const refs = new Map<string, string>();
    gateway.createSession = async (input) => {
      state.sessions.push(input);
      if (!refs.has(input.attemptKey)) refs.set(input.attemptKey, `${id === METHOD_A ? "a" : "b"}_${sessions += 1}`);
      return { providerRef: refs.get(input.attemptKey)!, redirectUrl: `https://pay.fake.test/${refs.get(input.attemptKey)}` };
    };
  }
  const providers: PaymentProviders = createPaymentProviders(Object.values(gateways).map(({ gateway }) => gateway));
  await checkoutDocument.write(db, { checkoutMode: "all", partialPaymentEnabled: false, partialPaymentAmount: 0 });
  await paymentMethodsDocument.write(db, { enabledMethods: ["cod", METHOD_A, METHOD_B], defaultMethod: "cod" });
  await currencyDocument.write(db, { currencyCode: "BDT" });

  const app = new OpenAPIHono<{ Bindings: Env }>().basePath("/api/v1");
  app.onError((error, c) => {
    const { body, status } = errorResponseFromError(error);
    return c.json(body, status);
  });
  app.use("*", async (c, next) => {
    c.set("db", db);
    await next();
  });
  app.route("/payment", paymentRoutes);
  app.route("/webhooks", paymentWebhookRoutes);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(`/api/v1${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  }, env, ctx);

  return {
    app, gateways, providers, holds,
    /** A cash order of `quantity` cases (500 taka each, 60 delivery), and the buyer's proof for it. */
    async order(quantity = 1): Promise<{ id: string; proof: string }> {
      const { id } = await createOrder(db, createOrderSchema.parse({
        ...buyer, ...address, requestKey: crypto.randomUUID(), shippingMethodId: "m_ship", cityName: "Dhaka", zoneName: "Mirpur",
        items: [{ productId: "p_case", variantId: "v_case", quantity }],
      }), STAFF);
      const proof = `chk_${crypto.randomUUID()}`;
      await recordOrderReceipt(db, { orderId: id, token: proof });
      return { id, proof };
    },
    /** The buyer presses Pay under a button that says `amount` taka. */
    async pay(order: { id: string; proof: string }, method: string, amount: number): Promise<Started> {
      const response = await post(`/payment/${method}/session`, { orderId: order.id, receiptToken: order.proof, shown: { amount, currency: "BDT" } });
      const body = await response.json() as { data?: Started["data"]; error?: Started["error"] };
      return { status: response.status, data: body.data ?? {}, error: body.error ?? null };
    },
    /** Staff change how many cases the order holds. */
    async edit(orderId: string, version: number, itemId: string, quantity: number) {
      const draft = {
        ...buyer, ...address, area: null, requestKey: crypto.randomUUID(), expectedVersion: version,
        items: [{ orderItemId: itemId, productId: "p_case", variantId: "v_case", quantity }],
      };
      const { quoteFingerprint } = await previewManualOrderAmendment(db, orderId, draft);
      return confirmManualOrderAmendment(db, orderId, { ...draft, quoteFingerprint }, STAFF);
    },
    cancel: (orderId: string) => updateOrderStatus(db, orderId, "cancelled"),
    send: (orderId: string) => recordOrderFulfilment(db, orderId, { kind: "ship", requestKey: crypto.randomUUID() }, { type: "admin", id: STAFF }),
    /** The provider's word on a session, as its webhook, applied. */
    async say(method: string, ref: string, orderId: string, event: { kind: "confirmed" | "authorized"; amountMinor: number } | { kind: "failed" | "processing" }, eventId = `evt_${event.kind}_${ref}`) {
      const paid = "amountMinor" in event ? { amountMinor: event.amountMinor, currency: "BDT", paymentType: "full" as const, secondaryRef: `txn_${ref}` } : {};
      const body = { eventType: `payment.${event.kind}`, eventId, orderId, providerRef: ref, kind: event.kind, ...paid } as PaymentEvent;
      const response = await post(`/webhooks/${method}`, body, { "x-fake-signature": "live_key" });
      await settleTestBackground();
      return response;
    },
  };
}
