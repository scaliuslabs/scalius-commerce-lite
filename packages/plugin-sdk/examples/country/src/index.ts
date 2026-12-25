// An app for one country, here Rwanda: its wallet, its motorcycle courier and
// its text messages, each its own switch. Nothing in the store knows the
// country or the app; every place it gets comes from this manifest:
// - `countries`: the setup guide of a shop there offers the app, and no other shop's does;
// - `providers`: the wallet in Settings > Payments and at checkout, the courier in
//   Shipping and delivery, the messages in Notifications;
// - `icon`, `checkoutName` and `checkoutDescription`: what a buyer sees at checkout;
// - `translations`: all of it in the other languages the app speaks.
import {
  defineCourierProvider,
  defineManifest,
  definePaymentProvider,
  definePlugin,
  defineSmsProvider,
  PLUGIN_API_VERSION,
  ProviderError,
  type PaymentEvent,
  type PluginContext,
} from "@scalius/plugin-sdk";

const WALLET_API = "https://api.ikofi.example";
const COURIER_API = "https://api.moto-kigali.example";
const SMS_API = "https://api.butumwa.example";

export const manifest = defineManifest({
  id: "acme.rwanda",
  name: "Rwanda services",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  tagline: "Ikofi payments, Moto Kigali deliveries and text messages",
  description: "What a shop in Rwanda needs: take payments with Ikofi, deliver with Moto Kigali, and send order messages with Butumwa.",
  author: { name: "Acme" },
  icon: "assets/icon.svg",
  categories: ["payments", "shipping", "notifications"],
  countries: ["RW"],
  features: [
    { id: "wallet", name: "Ikofi", description: "Take payments from Ikofi wallets and cards.", allowedHosts: ["api.ikofi.example"], providers: ["wallet"] },
    { id: "courier", name: "Moto Kigali", description: "Book and track deliveries by motorcycle.", allowedHosts: ["api.moto-kigali.example"], providers: ["courier"], scopes: ["read_customer_names", "read_customer_phones", "read_customer_addresses"] },
    // An SMS gateway receives buyers' phone numbers: its feature asks for them.
    { id: "messages", name: "Butumwa SMS", description: "Send order messages and sign-in codes.", allowedHosts: ["api.butumwa.example"], providers: ["messages"], scopes: ["read_customer_phones"] },
  ],
  settings: [
    { key: "wallet_key", label: "Merchant key", type: "secret" },
    { key: "courier_key", label: "Shipper key", type: "secret" },
    { key: "messages_key", label: "Account key", type: "secret" },
  ],
  providers: {
    payment: [{
      id: "wallet",
      name: "Ikofi",
      icon: "assets/ikofi.svg",
      checkoutName: "Mobile money",
      checkoutDescription: "Ikofi wallets and bank cards",
      flow: "hosted",
      chargeCurrencies: ["RWF"],
      countries: ["RW"],
      operations: ["verifyReturn", "queryPayment"],
      settings: ["wallet_key"],
    }],
    courier: [{ id: "courier", name: "Moto Kigali", countries: ["RW"], trackingUrl: "https://moto-kigali.example/t/{trackingId}", settings: ["courier_key"],
      statusWords: { waiting: { en: "Waiting for a rider", fr: "En attente d'un motard" }, riding: { en: "With the rider", fr: "Avec le motard" } } }],
    sms: [{ id: "messages", name: "Butumwa SMS", dedupesOnIdempotencyKey: true, settings: ["messages_key"] }],
  },
  translations: {
    fr: {
      name: "Services pour le Rwanda",
      tagline: "Paiements Ikofi, livraisons Moto Kigali et SMS",
      description: "L'essentiel d'une boutique au Rwanda : encaissez avec Ikofi, livrez avec Moto Kigali et envoyez les messages de commande avec Butumwa.",
      features: {
        wallet: { name: "Ikofi", description: "Encaissez les portefeuilles Ikofi et les cartes." },
        messages: { name: "SMS Butumwa", description: "Envoyez les messages de commande et les codes de connexion." },
        courier: { name: "Moto Kigali", description: "Réservez et suivez les livraisons à moto." },
      },
      providers: {
        wallet: { name: "Ikofi", checkoutName: "Paiement mobile", checkoutDescription: "Portefeuilles Ikofi et cartes bancaires" },
        messages: { name: "SMS Butumwa" },
      },
      settings: { wallet_key: { label: "Clé marchand" }, courier_key: { label: "Clé expéditeur" }, messages_key: { label: "Clé du compte" } },
    },
  },
});

interface WalletPayment { id: string; status: "open" | "paid" | "failed"; reference: string; orderId: string; amountMinor: number; currency: string; transaction: string }

/** Asks one of the services with the shop's own key. No answer is uncertain: the call may have arrived. */
async function ask<T>(ctx: PluginContext, service: { name: string; url: string; key: "wallet_key" | "courier_key" | "messages_key" }, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
  const key = ctx.settings[service.key];
  if (!key) throw new ProviderError("misconfigured", { en: `Enter the ${service.name} key.`, fr: `Saisissez la clé ${service.name}.` });
  let response;
  try {
    response = await ctx.http.fetch(`${service.url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${String(key)}`, "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ProviderError("retryable", `${service.name} could not be reached.`, { uncertain: true });
  }
  if (response.status === 401) throw new ProviderError("misconfigured", `${service.name} refused the key.`);
  if (!response.ok) throw new ProviderError(response.status >= 500 ? "retryable" : "declined", `${service.name} answered HTTP ${response.status}.`);
  return JSON.parse(await response.text()) as T;
}

const IKOFI = { name: "Ikofi", url: WALLET_API, key: "wallet_key" } as const;
const MOTO = { name: "Moto Kigali", url: COURIER_API, key: "courier_key" } as const;
const BUTUMWA = { name: "Butumwa", url: SMS_API, key: "messages_key" } as const;

/** The fact Ikofi itself states about a payment; null while it is open. The same payment always gives the same event. */
function eventOf(payment: WalletPayment): PaymentEvent | null {
  if (payment.status === "open") return null;
  const about = { eventId: `${payment.id}_${payment.status}`, orderId: payment.orderId, providerRef: payment.id, correlationId: payment.reference };
  return payment.status === "paid"
    ? { kind: "confirmed", eventType: "ikofi.paid", ...about, secondaryRef: payment.transaction, amountMinor: payment.amountMinor, currency: payment.currency }
    : { kind: "failed", eventType: "ikofi.failed", ...about };
}

/** A return or a notice only names a payment: Ikofi says what became of it. */
async function verified(ctx: PluginContext, id: string | undefined) {
  if (!id) return { status: "invalid" as const, reason: "No Ikofi payment is named." };
  const event = eventOf(await ask<WalletPayment>(ctx, IKOFI, `/v1/payments/${encodeURIComponent(id)}`));
  return event ? { status: "event" as const, event } : { status: "ignored" as const, reason: "The Ikofi payment is still open." };
}

interface Delivery { id: string; state: "waiting" | "riding" | "delivered" | "returned"; at: string }
const DELIVERY_STATUS = { waiting: "pending", riding: "in_transit", delivered: "delivered", returned: "returned" } as const;

export default definePlugin({
  manifest,
  providers: {
    wallet: definePaymentProvider({
      async createSession(input, ctx) {
        const page = await ask<{ id: string; url: string }>(ctx, IKOFI, "/v1/payments", {
          reference: input.correlationId, orderId: input.orderId, amountMinor: input.amountMinor, currency: input.currency,
          successUrl: input.urls.success, failUrl: input.urls.fail, cancelUrl: input.urls.cancel, noticeUrl: input.urls.webhook,
        }, input.attemptKey);
        return { providerRef: page.id, redirectUrl: page.url };
      },
      verifyReturn: (request, ctx) => verified(ctx, request.query.payment),
      verifyWebhook: (request, ctx) => verified(ctx, request.query.payment),
      async queryPayment(input, ctx) {
        if (!input.providerRef) return { providerStatus: "unknown" };
        const payment = await ask<WalletPayment>(ctx, IKOFI, `/v1/payments/${encodeURIComponent(input.providerRef)}`);
        const event = eventOf(payment);
        return { providerStatus: payment.status, ...(event ? { event } : {}) };
      },
    }),
    courier: defineCourierProvider({
      async createShipment(input, ctx) {
        const { name, phone, line1, locality } = input.recipient;
        const delivery = await ask<Delivery>(ctx, MOTO, "/v1/deliveries", {
          reference: input.orderId, name, phone, address: [line1, locality].filter(Boolean).join(", "), collectMinor: input.codAmountMinor, note: input.note,
        }, input.idempotencyKey);
        return { externalId: delivery.id, trackingId: null, status: DELIVERY_STATUS[delivery.state], rawStatus: delivery.state, chargeMinor: null, label: null };
      },
      async trackShipment({ externalId }, ctx) {
        const delivery = await ask<Delivery>(ctx, MOTO, `/v1/deliveries/${encodeURIComponent(externalId)}`);
        return { status: DELIVERY_STATUS[delivery.state], rawStatus: delivery.state, updatedAt: delivery.at };
      },
    }),
    messages: defineSmsProvider({
      async send({ to, text, idempotencyKey }, ctx) {
        return { providerRef: (await ask<{ id: string }>(ctx, BUTUMWA, "/v1/messages", { to, text }, idempotencyKey)).id };
      },
    }),
  },
});
