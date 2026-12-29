import { STRIPE_JS_URL } from "@scalius/shared/stripe-webhook";
import { normalizeHostedCheckoutUrl } from "@/lib/checkout/redirect-url";
import { continuationCopy, continuationLanguage } from "./continuation-copy";
import { buyerApiErrorText } from "./buyer-api-errors";
import { followColorScheme, stripeCardStyle } from "./stripe-card-style";

type ContinuationKind = "customer_auth" | "payment" | "payment_recovery";
type JsonRecord = Record<string, unknown>;
interface StripeCardElement {
  mount(selector: string): void;
  update?(options: { style: ReturnType<typeof stripeCardStyle> }): void;
  on(event: string, handler: (event: { error?: { message?: string; code?: string; decline_code?: string } }) => void): void;
}
interface StripeInstance {
  elements(): { create(type: "card", options?: { style?: ReturnType<typeof stripeCardStyle>; disableLink?: boolean }): StripeCardElement };
  confirmCardPayment(secret: string, input: { payment_method: { card: StripeCardElement } }): Promise<{
    error?: { message?: string; code?: string; decline_code?: string };
    paymentIntent?: { status?: string };
  }>;
}
type SecureWindow = Window & { Stripe?: (key: string) => StripeInstance };

export function initAgentContinuation(): void {
  const language = continuationLanguage(document.documentElement.lang);
  const copy = continuationCopy(language);
  class ContinuationFailure extends Error {}
  const failureText = (error: unknown, fallback: string) => error instanceof ContinuationFailure ? error.message : fallback;

  const root = document.getElementById("agentContinuationRoot") as HTMLElement | null;
  const continuationId = root?.dataset.continuationId ?? "";
  const endpoint = `/api/agent-continuations/${encodeURIComponent(continuationId)}`;
  const statusElement = document.getElementById("continuationStatus") as HTMLElement | null;
  let customerRequest: JsonRecord | null = null;
  let customerAccount: JsonRecord | null = null;
  let recoveryChannel = "email";
  let stripe: StripeInstance | null = null;
  let stripeCard: StripeCardElement | null = null;
  let stripeSecret: string | null = null;

  function asRecord(value: unknown): JsonRecord | null {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : null;
  }

  function setStatus(message: string, tone: "neutral" | "success" | "error" = "neutral"): void {
    if (!statusElement) return;
    statusElement.className = `mt-5 rounded-card border p-4 ${tone === "error" ? "border-destructive/40 bg-destructive/5 text-destructive" : tone === "success" ? "border-success/40 bg-success/10 text-foreground" : "border-border bg-muted/20"}`;
    statusElement.textContent = message;
  }

  function show(id: string): void {
    document.getElementById(id)?.classList.remove("hidden");
  }

  function setFormBusy(form: HTMLFormElement, busy: boolean): void {
    for (const control of form.querySelectorAll("button, input, select")) {
      (control as HTMLButtonElement | HTMLInputElement | HTMLSelectElement).disabled = busy;
    }
  }

  async function call(action = "", body?: JsonRecord): Promise<JsonRecord> {
    const response = await fetch(`${endpoint}${action}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      credentials: "same-origin",
      referrerPolicy: "no-referrer",
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new ContinuationFailure(buyerApiErrorText(payload, { locale: language, status: response.status, headers: response.headers, fallback: copy.stepFailed }));
    const data = asRecord(asRecord(payload)?.data);
    if (!data) throw new ContinuationFailure(copy.invalidResponse);
    return data;
  }

  async function loadStripe(): Promise<void> {
    const secureWindow = window as SecureWindow;
    if (secureWindow.Stripe) return;
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = STRIPE_JS_URL;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new ContinuationFailure(copy.cardLoadFailed));
      document.head.appendChild(script);
    });
  }

  async function confirmStripePayment(button: HTMLButtonElement): Promise<void> {
    if (!stripe || !stripeCard || !stripeSecret) return;
    button.disabled = true;
    setStatus(copy.confirmingPayment);
    try {
      const result = await stripe.confirmCardPayment(stripeSecret, { payment_method: { card: stripeCard } });
      if (result.error) throw new ContinuationFailure(buyerApiErrorText(result.error, { locale: language, fallback: copy.paymentFailed }));
      if (result.paymentIntent?.status !== "succeeded" && result.paymentIntent?.status !== "requires_capture") {
        throw new ContinuationFailure(copy.paymentUnconfirmed);
      }
      const reconciliation = await call("/payment/reconcile", {});
      const reconciliationStatus = typeof reconciliation.status === "string" ? reconciliation.status : "scheduled";
      setStatus(
        reconciliationStatus === "settled"
          ? copy.paymentConfirmed
          : copy.paymentProcessing,
        "success",
      );
      button.classList.add("hidden");
    } catch (error) {
      setStatus(failureText(error, copy.paymentFailed), "error");
      button.disabled = false;
    }
  }

  async function startPayment(button: HTMLButtonElement): Promise<void> {
    if (stripe && stripeCard && stripeSecret) return confirmStripePayment(button);
    button.disabled = true;
    setStatus(copy.preparingPayment);
    try {
      const session = await call("/payment/start", {});
      if (session.status === "processing") {
        setStatus(copy.paymentSetupProcessing);
        button.disabled = false;
        return;
      }
      const hosted = asRecord(session.hosted);
      const gatewayUrl = normalizeHostedCheckoutUrl(typeof hosted?.gatewayUrl === "string" ? hosted.gatewayUrl : null);
      if (gatewayUrl) {
        window.location.assign(gatewayUrl);
        return;
      }
      const stripePayload = asRecord(session.stripe);
      const secret = typeof stripePayload?.clientSecret === "string" ? stripePayload.clientSecret : "";
      const publishableKey = typeof stripePayload?.publishableKey === "string" ? stripePayload.publishableKey : "";
      if (!secret || !publishableKey) throw new ContinuationFailure(copy.incompleteSession);
      await loadStripe();
      const secureWindow = window as SecureWindow;
      if (!secureWindow.Stripe) throw new ContinuationFailure(copy.cardUnavailable);
      stripe = secureWindow.Stripe(publishableKey);
      // The page's colours where the card mounts, again whenever the colour scheme changes.
      const styled = document.getElementById("stripeCardElement") ?? document.body;
      stripeCard = stripe.elements().create("card", { style: stripeCardStyle(styled, "16px"), disableLink: true });
      stripeCard.mount("#stripeCardElement");
      followColorScheme(styled, "16px", stripeCard);
      stripeCard.on("change", (event) => {
        const target = document.getElementById("stripeCardError");
        if (target) target.textContent = event.error ? buyerApiErrorText(event.error, { locale: language, fallback: copy.paymentFailed }) : "";
      });
      stripeSecret = secret;
      show("stripeCardSection");
      button.textContent = copy.confirmCardPayment;
      button.disabled = false;
      setStatus(copy.enterCard);
    } catch (error) {
      setStatus(failureText(error, copy.preparePaymentFailed), "error");
      button.disabled = false;
    }
  }

  document.getElementById("customerAuthRequestForm")?.addEventListener("submit", (event) => void (async () => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const method = (document.getElementById("customerMethod") as HTMLSelectElement).value;
    const identifier = (document.getElementById("customerIdentifier") as HTMLInputElement).value.trim();
    const name = (document.getElementById("customerName") as HTMLInputElement).value.trim();
    const phoneInput = (document.getElementById("customerPhone") as HTMLInputElement).value.trim();
    const emailInput = (document.getElementById("customerEmail") as HTMLInputElement).value.trim();
    customerRequest = {
      method,
      channel: (document.getElementById("customerChannel") as HTMLSelectElement).value,
      identifier,
    };
    // Only used if this email/phone has no account yet.
    customerAccount = name
      ? {
        name,
        ...(method === "email" && phoneInput ? { phone: phoneInput } : {}),
        ...(method === "phone" && emailInput ? { email: emailInput } : {}),
      }
      : null;
    setFormBusy(form, true);
    try {
      await call("/customer/send-otp", customerRequest);
      setStatus(copy.codeSent, "success");
      show("customerAuthVerifyForm");
    } catch (error) {
      setStatus(failureText(error, copy.sendCodeFailed), "error");
    } finally {
      setFormBusy(form, false);
    }
  })());

  document.getElementById("customerAuthVerifyForm")?.addEventListener("submit", (event) => void (async () => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (!customerRequest) return;
    setFormBusy(form, true);
    try {
      const result = await call("/customer/verify-otp", {
        ...customerRequest,
        code: (document.getElementById("customerVerificationCode") as HTMLInputElement).value.trim(),
        ...(customerAccount ? { account: customerAccount } : {}),
      });
      if (result.needsAccountDetails === true) {
        setStatus(copy.accountDetailsNeeded, "error");
        return;
      }
      setStatus(copy.accountAuthorized, "success");
      document.getElementById("customerAuthStep")?.classList.add("hidden");
    } catch (error) {
      setStatus(failureText(error, copy.verificationFailed), "error");
    } finally {
      setFormBusy(form, false);
    }
  })());

  document.getElementById("recoveryRequestForm")?.addEventListener("submit", (event) => void (async () => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    recoveryChannel = (document.getElementById("recoveryChannel") as HTMLSelectElement).value;
    setFormBusy(form, true);
    try {
      await call("/recovery/send-otp", { channel: recoveryChannel });
      setStatus(copy.codeSent, "success");
      show("recoveryVerifyForm");
    } catch (error) {
      setStatus(failureText(error, copy.sendCodeFailed), "error");
    } finally {
      setFormBusy(form, false);
    }
  })());

  document.getElementById("recoveryVerifyForm")?.addEventListener("submit", (event) => void (async () => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    setFormBusy(form, true);
    try {
      await call("/recovery/verify-otp", {
        channel: recoveryChannel,
        code: (document.getElementById("recoveryVerificationCode") as HTMLInputElement).value.trim(),
      });
      setStatus(copy.orderVerified, "success");
      document.getElementById("recoveryStep")?.classList.add("hidden");
    } catch (error) {
      setStatus(failureText(error, copy.verificationFailed), "error");
    } finally {
      setFormBusy(form, false);
    }
  })());

  document.getElementById("startPaymentButton")?.addEventListener("click", (event) => {
    void startPayment(event.currentTarget as HTMLButtonElement);
  });

  document.getElementById("customerMethod")?.addEventListener("change", (event) => {
    const method = (event.currentTarget as HTMLSelectElement).value;
    const channel = document.getElementById("customerChannel") as HTMLSelectElement | null;
    if (!channel) return;
    if (method === "email") channel.value = "email";
    else if (channel.value === "email") channel.value = "sms";
  });

  async function bootstrap(): Promise<void> {
    if (!continuationId) return;
    try {
      let continuation = await call();
      const paymentReturn = new URLSearchParams(window.location.search).get("paymentReturn");
      if (continuation.kind === "payment" && continuation.status === "pending" && paymentReturn) {
        setStatus(copy.confirmingResult);
        await call("/payment/reconcile", {});
        for (let attempt = 0; attempt < 8 && continuation.status === "pending"; attempt += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 1000));
          continuation = await call();
        }
      }
      if (continuation.status === "complete") {
        setStatus(copy.complete, "success");
        return;
      }
      if (continuation.status === "expired" || continuation.status === "failed") {
        throw new ContinuationFailure(copy.inactive);
      }
      const kind = continuation.kind as ContinuationKind;
      if (kind === "customer_auth") show("customerAuthStep");
      else if (kind === "payment") show("paymentStep");
      else if (kind === "payment_recovery") show("recoveryStep");
      else throw new ContinuationFailure(copy.unsupported);
      setStatus(copy.ready);
    } catch (error) {
      setStatus(failureText(error, copy.unavailable), "error");
    }
  }

  void bootstrap();
}
