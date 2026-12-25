// Before a service faces buyers (or carries the store's own mail and events),
// its keys are tried once against the service itself. Every built-in service
// is asked here; an app's answers through its `testConnection`
// (apps/api plugins/provider-connection.ts); Stripe through `checkStripeKeys`.
//
// The two Meta checks and TikTok's call the very endpoint the store will send
// to, with nothing in it: the service checks the key, its right to send and
// the id first, and then refuses the empty call, so nothing is ever sent.

import { AppError } from "../errors";
import { META_GRAPH_API_VERSION } from "./meta/conversions-api";
import { PROVIDER_TIMEOUT_MS, providerFetch, type ProviderRequestInit } from "./provider-fetch";
import { safeProviderText } from "./provider-text";
import { TIKTOK_EVENTS_URL } from "./tiktok/events-api";

/** What a service said about its keys. `timedOut`: it gave no usable answer, so there is nothing to fix. */
export interface ServiceCheck {
  ok: boolean;
  /** The service's own reason, free of credentials; "" when it accepted. */
  reason: string;
  timedOut?: boolean;
}

const ACCEPTED: ServiceCheck = { ok: true, reason: "" };
const SILENT: ServiceCheck = { ok: false, reason: "", timedOut: true };

/** A save refused because the service itself did not accept what it would run with. */
export class ServiceRefusedError extends AppError {
  constructor(service: string, check: { reason: string; timedOut?: boolean }) {
    const reason = check.reason.trim();
    super(400, "service_refused", check.timedOut
      ? `${service} did not answer, so the new keys are not checked and the ones in use stay. Try again in a minute.`
      : `${service} did not accept the connection, so nothing was saved. It said: ${reason}`, {
      service,
      reason,
      timedOut: check.timedOut === true,
    });
    this.name = "ServiceRefusedError";
  }
}

export function requireAccepted(service: string, check: ServiceCheck): void {
  if (!check.ok) throw new ServiceRefusedError(service, check);
}

/**
 * Whether a service may go on with new keys. One that was silent says nothing
 * about them: with nothing working yet they are kept and the service stays off
 * (false), so nobody types them twice; keys that work are never replaced by
 * ones nobody checked (thrown), and refused keys are never kept.
 */
export function acceptedOrKeptOff(service: string, check: ServiceCheck, inUse: boolean): boolean {
  if (check.ok) return true;
  if (check.timedOut && !inUse) return false;
  throw new ServiceRefusedError(service, check);
}

/** What a save that kept a silent service off answers. */
export const keptOffMessage = (service: string): string => `Saved, but not on yet: ${service} did not answer. Turn it on in a minute.`;

type Answer = { status: number; body: Record<string, unknown> | null };

/** One question to a service; null when no answer came, or one that says it is down or busy. */
async function ask(url: string, init: ProviderRequestInit): Promise<Answer | null> {
  try {
    const response = await providerFetch(url, init, { timeoutMs: PROVIDER_TIMEOUT_MS, withinRequest: true });
    if (response.status >= 500 || response.status === 429 || response.status === 408) return null;
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    return { status: response.status, body };
  } catch {
    return null;
  }
}

function refused(words: unknown, status: number, key: string): ServiceCheck {
  return { ok: false, reason: safeProviderText(typeof words === "string" ? words : undefined, [key]) ?? `HTTP ${status}` };
}

/** A key Resend knows, one that may only send included. */
export async function checkResendKey(apiKey: string): Promise<ServiceCheck> {
  const answer = await ask("https://api.resend.com/domains?limit=1", { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!answer) return SILENT;
  const ok = (answer.status >= 200 && answer.status < 300) || answer.body?.name === "restricted_api_key";
  return ok ? ACCEPTED : refused(answer.body?.message, answer.status, apiKey);
}

const jsonPost = (headers: Record<string, string>, body: unknown): ProviderRequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

/**
 * A Graph endpoint asked with an empty call. Codes 0 and 190 are the token,
 * 3, 10 and 200 to 299 its rights, and 100 with subcode 33 an id that token
 * cannot reach; any other refusal is about the empty call itself.
 */
async function checkGraph(path: string, accessToken: string, body: unknown): Promise<ServiceCheck> {
  const answer = await ask(`https://graph.facebook.com/${META_GRAPH_API_VERSION}/${path}`, jsonPost({ Authorization: `Bearer ${accessToken}` }, body));
  if (!answer) return SILENT;
  const error = answer.body?.error as { code?: unknown; error_subcode?: unknown; message?: unknown } | undefined;
  const code = typeof error?.code === "number" ? error.code : null;
  const setup = code === null
    ? answer.status === 401 || answer.status === 403 || answer.status === 404
    : code === 0 || code === 190 || code === 3 || code === 10 || (code >= 200 && code <= 299) || (code === 100 && error?.error_subcode === 33);
  return setup ? refused(error?.message, answer.status, accessToken) : ACCEPTED;
}

/** The WhatsApp Cloud API's token and sending number. */
export const checkWhatsAppSender = (input: { accessToken: string; phoneNumberId: string }): Promise<ServiceCheck> =>
  checkGraph(`${encodeURIComponent(input.phoneNumberId)}/messages`, input.accessToken, { messaging_product: "whatsapp" });

/** The Conversions API's token and pixel. */
export const checkMetaPixel = (input: { accessToken: string; pixelId: string }): Promise<ServiceCheck> =>
  checkGraph(`${encodeURIComponent(input.pixelId)}/events`, input.accessToken, { data: [] });

/** TikTok's codes for a token it does not know (40100 to 40105) and one without rights to this pixel (40001). */
export async function checkTikTokPixel(input: { accessToken: string; pixelCode: string }): Promise<ServiceCheck> {
  const answer = await ask(TIKTOK_EVENTS_URL, jsonPost({ "Access-Token": input.accessToken }, { event_source: "web", event_source_id: input.pixelCode, data: [] }));
  if (!answer) return SILENT;
  const code = Number(answer.body?.code);
  return code === 40001 || (code >= 40100 && code <= 40105) || answer.status === 401 || answer.status === 403
    ? refused(answer.body?.message, answer.status, input.accessToken)
    : ACCEPTED;
}
