// POST /webhooks/{provider} for every payment gateway, built-in or an app's
// (`<plugin id>:<provider id>`). The adapter authenticates the callback
// (signature or server-to-server validation) before any state changes; the
// kernel claims the provider event once and applies it after the response. Configure
// this URL in the provider dashboard.

import { OpenAPIHono } from "@hono/zod-openapi";
import { apiNotFoundResponse } from "../../runtime/not-found";
import { afterResponse } from "../../background/after-response";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import { claimAndApplyPaymentEvent, loadCallbackSettings, toGatewayRequest } from "../payment/payment-events";

const app = new OpenAPIHono<{ Bindings: Env }>();

app.post("/:provider", async (c) => {
  const providerId = c.req.param("provider");
  const gateway = (await requestPaymentProviders(c, providerId)).get(providerId);
  if (!gateway) return apiNotFoundResponse();
  const db = c.get("db");

  const loaded = await loadCallbackSettings(gateway, db, c.env);
  if (loaded.status !== "ready") {
    // The event may be a real payment: never acknowledge it, so the gateway sends it again once the settings are back.
    console.warn(`[payment-webhook] ${gateway.id} cannot verify callbacks: settings ${loaded.status === "skipped" ? "missing" : "unreadable"}`);
    await afterResponse(c, "payment callback notice", async () => {
      // A moment's database failure is not told: the second read finds the settings.
      if ((await loadCallbackSettings(gateway, db, c.env)).status === "ready") return;
      const { sendPaymentCallbacksRefusedNotice } = await import("@scalius/core/modules/notifications");
      await sendPaymentCallbacksRefusedNotice(db, c.env, gateway);
    });
    return c.json({ error: "Webhook settings unavailable" }, 503);
  }

  const verification = await gateway.verifyWebhook(await toGatewayRequest(c), {
    settings: loaded.settings,
    signal: new AbortController().signal,
  });
  if (verification.status === "invalid") {
    console.warn(`[payment-webhook] ${gateway.id} rejected: ${verification.reason}`);
    return c.json({ error: "Invalid signature" }, 400);
  }
  if (verification.status === "retry") {
    console.error(`[payment-webhook] ${gateway.id} verification unavailable: ${verification.reason}`);
    return c.json({ error: "Webhook verification unavailable" }, 503);
  }
  if (verification.status === "ignored") return c.json({ received: true });

  const claim = await claimAndApplyPaymentEvent({
    db,
    caller: c,
    provider: gateway.id,
    event: verification.event,
    source: "webhook",
  });
  if (claim.status === "duplicate") {
    return c.json({ received: true, skipped: true, duplicate: true, status: claim.existingStatus });
  }
  return c.json({ received: true });
});

export const paymentWebhookRoutes = app;
