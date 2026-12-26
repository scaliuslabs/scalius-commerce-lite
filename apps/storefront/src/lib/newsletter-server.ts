// Server side of the newsletter: the signup endpoint's form reading and API
// call, the e-mail confirmation and the signed unsubscribe link. Everything
// goes to the API's storefront marketing routes with the system JWT, through
// the service binding, never the read batch. Phone numbers, e-mails and
// tokens travel only in POST bodies; a URL carries an outcome flag at most.
// Nothing here logs a body, a contact or a token.
import { phoneNamesItsCountry } from "@scalius/shared/phone-input";
import { normalizeMarketCountry } from "@scalius/shared/markets";
import { NEWSLETTER_PHONE_COUNTRY_FIELD } from "@/lib/newsletter-form";
import { readPagePhone } from "@/lib/phone-country-policy";
import {
  NEWSLETTER_HONEYPOT_FIELD,
  MARKETING_CONTACT_CHANNELS,
  isMarketingChannel,
  type MarketingChannel,
} from "@scalius/shared/customer-marketing";
import { isCrossOriginSubmission } from "@scalius/shared/request-origin-guard";
import { apiFetch } from "@/lib/api/transport";
import { PRIVATE_NO_STORE_CACHE_CONTROL } from "@/lib/cache-policy";
import {
  newsletterLanguage,
  type NewsletterLanguage,
  type NewsletterStatus,
} from "@/lib/newsletter-copy";
import { newsletterResultPath } from "@/lib/newsletter-form";
import { isOneClickJson } from "@/lib/newsletter-one-click";
import { readBoundedForm, readBoundedText } from "@/lib/bounded-body";
import { buyerIpHeaders } from "@/lib/order-lookup-api";
import { positiveSeconds } from "@/lib/rate-limit-wait";
import { isRecord } from "@/lib/is-record";

const API_TIMEOUT_MS = 8_000;
/** A signup or link form is a few hundred bytes; anything larger is not one. */
const NEWSLETTER_MAX_BODY_BYTES = 4 * 1024;

/** Headers for pages and answers that carry a token: never cached, never sent on as a referrer. */
export const NEWSLETTER_TOKEN_PAGE_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL,
  "Referrer-Policy": "no-referrer",
};

const OPT_IN_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** `u2` is sealed, the address it was sent to inside; `u1` links are in mails sent before. */
const UNSUBSCRIBE_TOKEN = /^u1\.[A-Za-z0-9_-]{1,200}\.(?:email|sms|whatsapp|push)\.[A-Za-z0-9_-]{43}$|^u2\.[A-Za-z0-9_-]{40,}$/;

/** A double opt-in confirmation token's shape (the API decides whether it is live). */
export function isNewsletterConfirmToken(value: unknown): value is string {
  return typeof value === "string" && OPT_IN_TOKEN.test(value);
}

/** A signed unsubscribe token's shape (the API opens it). */
export function isNewsletterUnsubscribeToken(value: unknown): value is string {
  return typeof value === "string" && value.length <= 800 && UNSUBSCRIBE_TOKEN.test(value);
}

function contentTypeOf(request: Request): string {
  return request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** A small form post (urlencoded or multipart), or null when it is not one. */
export async function readNewsletterForm(request: Request): Promise<FormData | null> {
  const type = contentTypeOf(request);
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") return null;
  const read = await readBoundedForm(request, NEWSLETTER_MAX_BODY_BYTES);
  return read.ok ? read.value : null;
}

function field(form: FormData, name: string, max: number): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export interface NewsletterSignup {
  /** The off-screen field people never see was filled: a bot. */
  honeypot: boolean;
  phone: string;
  /** The country the form's page reads a bare number in, null where its market has several; absent from a form that does not say. */
  phoneCountry?: string | null;
  email: string;
  /** The form had a phone field (it posts one, empty or not). */
  phoneOffered: boolean;
  channels: Array<(typeof MARKETING_CONTACT_CHANNELS)[number]>;
  language: NewsletterLanguage;
}

/** Filling in a field is choosing its channels: of those the form offers, the ones whose contact was given. */
export function readNewsletterSignup(form: FormData): NewsletterSignup {
  const phone = field(form, "phone", 32);
  const email = field(form, "email", 254);
  return {
    honeypot: field(form, NEWSLETTER_HONEYPOT_FIELD, 200) !== "",
    phone,
    ...(form.has(NEWSLETTER_PHONE_COUNTRY_FIELD) ? { phoneCountry: normalizeMarketCountry(field(form, NEWSLETTER_PHONE_COUNTRY_FIELD, 2)) } : {}),
    email,
    phoneOffered: form.has("phone"),
    channels: MARKETING_CONTACT_CHANNELS.filter((channel) => (channel === "email" ? email : phone) && form.getAll("channel").includes(channel)),
    language: newsletterLanguage(field(form, "language", 16)),
  };
}

export interface NewsletterOutcome {
  status: NewsletterStatus;
  /** The field the API refused. */
  field?: "phone" | "email" | "channel";
  retryAfterSeconds?: number;
}

interface ApiAnswer {
  status: number;
  data: Record<string, unknown> | null;
  details: Record<string, unknown>;
  retryAfter: string | null;
}

async function postMarketingApi(request: Request, path: string, body: Record<string, unknown>): Promise<ApiAnswer | null> {
  try {
    const response = await apiFetch(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buyerIpHeaders(request) },
        body: JSON.stringify(body),
        cache: "no-store",
      },
      { retries: 0, timeout: API_TIMEOUT_MS, auth: true },
    );
    const json: unknown = await response.json().catch(() => null);
    const ok = response.ok && isRecord(json) && json.success !== false;
    const error = isRecord(json) && isRecord(json.error) ? json.error : {};
    return {
      status: response.ok && !ok ? 502 : response.status,
      data: ok && isRecord(json.data) ? json.data : null,
      details: isRecord(error.details) ? error.details : {},
      retryAfter: response.headers.get("Retry-After"),
    };
  } catch (error) {
    console.error("[newsletter] API request failed:", error instanceof Error ? error.name : typeof error);
    return null;
  }
}

function retrySeconds(answer: ApiAnswer): number | undefined {
  return positiveSeconds(answer.details.retryAfterSeconds) ?? positiveSeconds(answer.retryAfter);
}

/** A failed answer as a status: too many tries, refused input, or anything else. */
function failure(answer: ApiAnswer | null, refused: NewsletterStatus): NewsletterOutcome {
  if (answer?.status === 429) {
    const retryAfterSeconds = retrySeconds(answer);
    return { status: "rate_limited", ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  if (answer?.status === 400 || answer?.status === 422) {
    const field = answer.details.field;
    if (answer.details.reason === "country_missing") return { status: "country_missing", field: "phone" };
    return { status: refused, ...(field === "phone" || field === "email" || field === "channel" ? { field } : {}) };
  }
  return { status: "error" };
}

/**
 * A signup: the honeypot answers like a success and calls nothing; a form with
 * neither contact filled in is refused here, and so is a phone the form's page cannot read (never sent
 * on bare, `readPagePhone`); the rest goes to the API with only the fields it
 * accepts and the consent text the form showed.
 */
export async function subscribeToNewsletter(request: Request, signup: NewsletterSignup): Promise<NewsletterOutcome> {
  if (signup.honeypot) return { status: "subscribed" };
  if (!signup.channels.length) return { status: "invalid", field: signup.phoneOffered ? "phone" : "email" };
  let { phone } = signup;
  if (phone && signup.phoneCountry !== undefined && !phoneNamesItsCountry(phone)) {
    if (signup.phoneCountry === null) return { status: "country_missing", field: "phone" };
    const read = readPagePhone(phone, signup.phoneCountry);
    if (!read) return { status: "invalid", field: "phone" };
    phone = read;
  }
  const answer = await postMarketingApi(request, "/marketing/subscribe", {
    ...(phone ? { phone } : {}),
    ...(signup.email ? { email: signup.email } : {}),
    channels: signup.channels,
    language: signup.language,

  });
  if (answer?.status === 200 && answer.data) {
    return { status: answer.data.result === "pending" ? "pending" : "subscribed" };
  }
  return failure(answer, "invalid");
}

/** Confirms an e-mail subscription with the link's token. */
export async function confirmNewsletterSubscription(request: Request, token: unknown): Promise<NewsletterOutcome> {
  if (!isNewsletterConfirmToken(token)) return { status: "link_invalid" };
  const answer = await postMarketingApi(request, "/marketing/confirm", { token });
  if (answer?.status === 200 && answer.data) {
    return { status: answer.data.status === "confirmed" ? "confirmed" : "link_invalid" };
  }
  return failure(answer, "link_invalid");
}

export interface UnsubscribePreview {
  channel: MarketingChannel;
  /** "a•••@example.com" / "+880 17•••••678". */
  contactMasked: string;
  /** The address already opted out. One with nothing stored can still opt out: then no form subscribes it again. */
  alreadyOff: boolean;
}

/** A rate-limited preview, with the wait the API named. */
export interface NewsletterRateLimited {
  status: "rate_limited";
  retryAfterSeconds?: number;
}

/** What a signed link would unsubscribe (changes nothing); `invalid` for a dead link, null when the API is unreachable. */
export async function previewNewsletterUnsubscribe(
  request: Request,
  token: unknown,
): Promise<UnsubscribePreview | "invalid" | NewsletterRateLimited | null> {
  if (!isNewsletterUnsubscribeToken(token)) return "invalid";
  const answer = await postMarketingApi(request, "/marketing/unsubscribe/preview", { token });
  if (answer?.status === 429) {
    const retryAfterSeconds = retrySeconds(answer);
    return { status: "rate_limited", ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  if (answer?.status === 400 || answer?.status === 422) return "invalid";
  if (answer?.status !== 200 || !answer.data) return null;
  const { valid, channel, contactMasked, status } = answer.data;
  if (valid !== true || !isMarketingChannel(channel) || typeof contactMasked !== "string" || !contactMasked) return "invalid";
  return { channel, contactMasked, alreadyOff: status === "unsubscribed" };
}

/** Unsubscribes the channel a signed link names (idempotent). */
export async function unsubscribeFromNewsletter(request: Request, token: unknown): Promise<NewsletterOutcome> {
  if (!isNewsletterUnsubscribeToken(token)) return { status: "link_invalid" };
  const answer = await postMarketingApi(request, "/marketing/unsubscribe", { token });
  if (answer?.status === 200 && answer.data) {
    return { status: answer.data.status === "unsubscribed" ? "unsubscribed" : "link_invalid" };
  }
  return failure(answer, "link_invalid");
}

// ── Answers ────────────────────────────────────────────────────────────────

/** An enhanced (fetch) post asks for JSON; a plain form post gets a redirect. */
function wantsNewsletterJson(request: Request): boolean {
  return request.headers.get("Accept")?.toLowerCase().includes("application/json") ?? false;
}

const JSON_STATUS: Partial<Record<NewsletterStatus, number>> = {
  invalid: 400,
  country_missing: 400,
  link_invalid: 400,
  rate_limited: 429,
  error: 502,
};

function newsletterJson(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL },
  });
}

/** 303 to the result page: the outcome flag is the only thing in the URL. */
export function newsletterRedirect(status: NewsletterStatus, extra: Record<string, string> = {}, retryAfterSeconds?: number): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: newsletterResultPath(status, retryAfterSeconds), "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL, ...extra },
  });
}

/** The answer to a signup post: JSON with the outcome for the script, else a 303. */
export function respondToNewsletterPost(request: Request, outcome: NewsletterOutcome): Response {
  if (!wantsNewsletterJson(request)) return newsletterRedirect(outcome.status, {}, outcome.retryAfterSeconds);
  const ok = !(outcome.status in JSON_STATUS);
  const response = newsletterJson({
    success: ok,
    status: outcome.status,
    ...(outcome.field ? { field: outcome.field } : {}),
    ...(outcome.retryAfterSeconds ? { retryAfterSeconds: outcome.retryAfterSeconds } : {}),
  }, JSON_STATUS[outcome.status] ?? 200);
  // The wait the API named travels in Retry-After too, as on every storefront route (`rate-limited.ts`).
  if (outcome.retryAfterSeconds) response.headers.set("Retry-After", String(outcome.retryAfterSeconds));
  return response;
}

/**
 * Whether a post comes from another site. A form post from this store
 * carries its own Origin (or `null` with `Sec-Fetch-Site: same-origin` from a
 * no-referrer page, as the confirm and unsubscribe pages are); a post with
 * none (an old browser, a non-browser client) is allowed, as on the store's
 * other form endpoints.
 */
export function isCrossOriginPost(request: Request): boolean {
  return isCrossOriginSubmission(request);
}

export function newsletterForbidden(request: Request): Response {
  return wantsNewsletterJson(request)
    ? newsletterJson({ success: false, status: "error" }, 403)
    : new Response("Forbidden", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL } });
}

// ── RFC 8058 one-click unsubscribe ─────────────────────────────────────────

/** Whether a JSON post is exactly the one-click body (as the gateway hands it on). */
export async function isOneClickPost(request: Request): Promise<boolean> {
  const read = await readBoundedText(request, 512);
  const text = read.ok ? read.value : "";
  if (!text) return false;
  try {
    return isOneClickJson(JSON.parse(text));
  } catch {
    return false;
  }
}

/** The plain-text answer a mail client gets for a one-click unsubscribe. */
export function oneClickText(text: string, status: number): Response {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...NEWSLETTER_TOKEN_PAGE_HEADERS },
  });
}
