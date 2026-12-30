// Server side of buyer conversations: the reads the inbox pages and the order
// thread panel render with, and the writes the same-origin form proxies
// (`pages/api/conversations/**`) make. Every call goes to the API through the
// storefront's proxy transport (service binding in production).
//
// Credentials: the account session travels as the `cs_tok` cookie only; a guest
// order's receipt proof is read from its httpOnly cookie and sent only as the
// X-Receipt-Token header. Neither enters a URL, a response body or a log line,
// and nothing here logs message text.

import { getRuntimePresence, seedRuntimeStoreLanguage } from "@/lib/api/runtime";
import { PRIVATE_HEADERS, READ_TIMEOUT_MS, WRITE_TIMEOUT_MS, buyerProofHeaders, callBuyerApi, envelopeData, privateJson, privateRedirect, readPostedForm, type BuyerAccess } from "@/lib/buyer-api";
import { ownCspHeaders } from "@/lib/middleware-helper/own-csp";
import {
  isConversationTopicKey,
  normalizeConversationBody,
  normalizeConversationSubject,
} from "@scalius/shared/conversation";
import { STILL_PHOTO_TYPES } from "@scalius/shared/still-photo-types";
import {
  checkAttachmentFiles,
  conversationAttachmentUrl,
  conversationStatusMessage,
  isClientMessageKey,
  isConversationAttachmentId,
  isConversationId,
  isOrderId,
  renderConversationItems,
  safeConversationReturnPath,
  statusFlagForApiStatus,
  withConversationStatus,
  type BuyerConversationThread,
  type BuyerConversationTopic,
  type BuyerInboxPage,
  type ConversationAccess,
  type ConversationStatusFlag,
} from "@/lib/account-inbox";
import { FORM_REQUEST_MAX_BYTES, readBoundedForm, readBoundedJson } from "@/lib/bounded-body";
import { apiAnswerWaitSeconds, rateLimitedResponse } from "@/lib/rate-limited";

const UPLOAD_TIMEOUT_MS = 20_000;
/** Three 5 MiB images plus the text fields and multipart framing. */
export const MAX_FORM_BYTES = 3 * 5 * 1024 * 1024 + 256 * 1024;

/** Which thread a request acts on. */
export type ConversationTarget =
  | { kind: "thread"; conversationId: string }
  | { kind: "order"; orderId: string; access: ConversationAccess }
  /** A guest's warranty claim thread, reached with the order's receipt proof (Wave B §5.2). */
  | { kind: "claim"; orderId: string; claimId: string };

/** A target proven with an order's receipt cookie rather than the account session. */
export function isReceiptTarget(
  target: ConversationTarget,
): target is Extract<ConversationTarget, { kind: "claim" }> | { kind: "order"; orderId: string; access: "receipt" } {
  return target.kind === "claim" || (target.kind === "order" && target.access === "receipt");
}

export type ReadResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: "signed_out" | "no_access" | "unavailable" | "rate_limited"; retryAfterSeconds?: number };

/** What proves the buyer to this target: the account session, or its order's receipt. */
function accessOf(target: ConversationTarget): BuyerAccess {
  return isReceiptTarget(target) ? { kind: "receipt", orderId: target.orderId } : { kind: "account" };
}

/** API headers proving the buyer, or null when this browser has no proof. */
export function buyerCredentialHeaders(request: Request, target: ConversationTarget): Headers | null {
  return buyerProofHeaders(request, accessOf(target));
}

function encode(value: string): string {
  return encodeURIComponent(value);
}

/** API paths per target. Ids only; the proof is never part of a path or query. */
export function conversationApiPaths(target: ConversationTarget) {
  if (target.kind === "thread") {
    const base = `/api/v1/customer-auth/conversations/${encode(target.conversationId)}`;
    return {
      read: base,
      post: `${base}/messages`,
      markRead: `${base}/read`,
      upload: "/api/v1/customer-auth/conversation-attachments",
      attachment: (attachmentId: string) => `${base}/attachments/${encode(attachmentId)}`,
    };
  }
  if (target.kind === "claim") {
    const base = `/api/v1/orders/receipt/${encode(target.orderId)}/warranty-claims/${encode(target.claimId)}`;
    return {
      read: base,
      post: `${base}/messages`,
      markRead: `${base}/read`,
      upload: `${base}/attachments`,
      attachment: (attachmentId: string) => `${base}/attachments/${encode(attachmentId)}`,
    };
  }
  if (target.access === "account") {
    const base = `/api/v1/customer-auth/orders/${encode(target.orderId)}/conversation`;
    return {
      read: base,
      post: base,
      markRead: `${base}/read`,
      upload: "/api/v1/customer-auth/conversation-attachments",
      attachment: null,
    };
  }
  const base = `/api/v1/orders/receipt/${encode(target.orderId)}`;
  return {
    read: `${base}/conversation`,
    post: `${base}/conversation`,
    markRead: `${base}/conversation/read`,
    upload: `${base}/conversation-attachments`,
    attachment: (attachmentId: string) => `${base}/conversation/attachments/${encode(attachmentId)}`,
  };
}

function withQuery(path: string, query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

function readFailure(status: number | null): { ok: false; reason: "signed_out" | "no_access" | "unavailable" } {
  if (status === 401) return { ok: false, reason: "signed_out" };
  if (status === 403 || status === 404) return { ok: false, reason: "no_access" };
  return { ok: false, reason: "unavailable" };
}

function isThread(value: unknown): value is BuyerConversationThread {
  if (!value || typeof value !== "object") return false;
  const thread = value as Partial<BuyerConversationThread>;
  return isConversationId(thread.id) && Array.isArray(thread.messages) && typeof thread.lastSeq === "number";
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** A refused read: a rate limit keeps the API's code and the wait it named (`rate-limited.ts`). */
async function readRefusal(response: Response | null): Promise<{ ok: false; reason: "signed_out" | "no_access" | "unavailable" | "rate_limited"; retryAfterSeconds?: number }> {
  if (response?.status !== 429) return readFailure(response?.status ?? null);
  const retryAfterSeconds = apiAnswerWaitSeconds(response, await response.json().catch(() => null));
  return { ok: false, reason: "rate_limited", ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
}

/** The JSON answer to a refused read, for the page's script. */
export function readRefusalJson(result: { reason: "signed_out" | "no_access" | "unavailable" | "rate_limited"; retryAfterSeconds?: number }, noAccessStatus: 403 | 404): Response {
  if (result.reason === "rate_limited") {
    return rateLimitedResponse(conversationStatusMessage("rate_limited", result.retryAfterSeconds).text, result.retryAfterSeconds, PRIVATE_HEADERS);
  }
  return privateJson({ success: false }, result.reason === "signed_out" ? 401 : result.reason === "no_access" ? noAccessStatus : 503);
}

/** The page's presence (`bn-bd`), so the API names the merchant's topics in its language. */
function presenceQuery(): { presence?: string } {
  const presence = getRuntimePresence();
  return presence ? { presence } : {};
}

function readTopics(value: unknown): BuyerConversationTopic[] {
  return (Array.isArray(value) ? value : []).flatMap((each) => {
    const topic = each as Partial<BuyerConversationTopic> | null;
    return topic && isConversationTopicKey(topic.key) && typeof topic.label === "string" && topic.label.trim()
      ? [{ key: topic.key, label: topic.label }]
      : [];
  });
}

export async function readInbox(request: Request, cursor?: string): Promise<ReadResult<BuyerInboxPage>> {
  const headers = buyerProofHeaders(request, { kind: "account" });
  if (!headers) return { ok: false, reason: "signed_out" };
  const response = await callBuyerApi("conversations",
    withQuery("/api/v1/customer-auth/conversations", { cursor, ...presenceQuery() }),
    { method: "GET", headers },
    READ_TIMEOUT_MS,
  );
  if (!response?.ok) return readRefusal(response);
  const data = await envelopeData<BuyerInboxPage>(response);
  if (!data || !Array.isArray(data.items)) return { ok: false, reason: "unavailable" };
  return {
    ok: true,
    data: {
      items: data.items,
      nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : null,
      canStartStoreConversation: data.canStartStoreConversation === true,
      topics: readTopics(data.topics),
    },
  };
}

/** One thread (null for an order nobody has written about yet). */
export async function readConversation(
  request: Request,
  target: ConversationTarget,
  beforeSeq?: number,
  afterSeq?: number,
): Promise<ReadResult<BuyerConversationThread | null>> {
  const headers = buyerCredentialHeaders(request, target);
  if (!headers) return { ok: false, reason: isReceiptTarget(target) ? "no_access" : "signed_out" };
  const response = await callBuyerApi("conversations",
    withQuery(conversationApiPaths(target).read, { beforeSeq, afterSeq, ...presenceQuery() }),
    { method: "GET", headers },
    READ_TIMEOUT_MS,
  );
  if (!response?.ok) return readRefusal(response);
  const data = await envelopeData<{ conversation?: unknown }>(response);
  if (!data) return { ok: false, reason: "unavailable" };
  if (data.conversation === null) return { ok: true, data: null };
  return isThread(data.conversation) ? { ok: true, data: data.conversation } : { ok: false, reason: "unavailable" };
}

/** The image URL builder for a thread as this buyer reaches it. */
export function attachmentUrlFor(target: ConversationTarget, thread: Pick<BuyerConversationThread, "id">) {
  return (attachmentId: string) => target.kind === "claim"
    ? conversationAttachmentUrl({ access: "claim", orderId: target.orderId, claimId: target.claimId }, attachmentId)
    : target.kind === "order" && target.access === "receipt"
      ? conversationAttachmentUrl({ access: "receipt", orderId: target.orderId }, attachmentId)
      : conversationAttachmentUrl({ access: "account", conversationId: thread.id }, attachmentId);
}

/** Streams one private image through the storefront origin. Never cached, never sniffed. */
export async function proxyConversationAttachment(
  request: Request,
  target: ConversationTarget,
  attachmentId: string,
): Promise<Response> {
  const notFound = () => new Response("Not found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  });
  const build = conversationApiPaths(target).attachment;
  if (!build || !isConversationAttachmentId(attachmentId)) return notFound();
  const headers = buyerCredentialHeaders(request, target);
  if (!headers) return notFound();
  headers.set("Accept", STILL_PHOTO_TYPES.join(", "));
  const response = await callBuyerApi("conversations", build(attachmentId), { method: "GET", headers }, READ_TIMEOUT_MS);
  const mediaType = STILL_PHOTO_TYPES.find((type) => type === response?.headers.get("Content-Type")?.split(";")[0]?.trim());
  if (!response?.ok || !response.body || !mediaType) {
    await response?.body?.cancel().catch(() => undefined);
    return notFound();
  }
  const out = new Headers({
    "Content-Type": mediaType,
    "Content-Disposition": "inline",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    ...ownCspHeaders("default-src 'none'; sandbox"),
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  const length = response.headers.get("Content-Length");
  if (length) out.set("Content-Length", length);
  return new Response(response.body, { status: 200, headers: out });
}

// ---------------------------------------------------------------------------
// Writes (form posts)
// ---------------------------------------------------------------------------

export type WriteResult =
  | { ok: true; flag: ConversationStatusFlag; thread: BuyerConversationThread }
  | { ok: false; flag: ConversationStatusFlag; message?: string; retryAfterSeconds?: number };

async function refusal(response: Response | null, action: "post" | "start" | "upload"): Promise<WriteResult> {
  if (!response) return { ok: false, flag: "unavailable" };
  const payload = await response.json().catch(() => null) as { error?: { code?: unknown; details?: { reason?: unknown } } } | null;
  // A topic the merchant removed since the page rendered.
  if (payload?.error?.details?.reason === "unknown_topic") return { ok: false, flag: "topic" };
  // The API's refusal code decides (`CODE_KIND`), its status when it names none.
  const flag = statusFlagForApiStatus(response.status, action, payload?.error?.code);
  if (flag !== "rate_limited") return { ok: false, flag };
  // A rate limit names its wait in the body and in Retry-After.
  const retryAfterSeconds = apiAnswerWaitSeconds(response, payload);
  return { ok: false, flag, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
}

async function threadFrom(response: Response): Promise<BuyerConversationThread | null> {
  const data = await envelopeData<{ conversation?: unknown }>(response);
  return isThread(data?.conversation) ? data.conversation : null;
}

/**
 * Releases images a refused send staged (best effort, in parallel). A send
 * stages its images first; when an upload or the send itself is then refused
 * (a rate limit, a lapsed session), the images would stay staged unseen, and
 * two such sends filled the buyer's six places, so every message with images
 * was refused ("Send or remove the images you already added first"). The
 * form keeps the chosen photos, so a retry sends them again.
 */
export async function releaseStagedAttachments(
  request: Request,
  access: BuyerAccess,
  attachmentIds: readonly string[],
): Promise<void> {
  await Promise.all(attachmentIds.map(async (attachmentId) => {
    const headers = buyerProofHeaders(request, access);
    if (!headers || !isConversationAttachmentId(attachmentId)) return;
    const path = access.kind === "account"
      ? `/api/v1/customer-auth/conversation-attachments/${encode(attachmentId)}`
      : `/api/v1/orders/receipt/${encode(access.orderId)}/conversation-attachments/${encode(attachmentId)}`;
    const response = await callBuyerApi("conversations", path, { method: "DELETE", headers }, WRITE_TIMEOUT_MS);
    await response?.body?.cancel().catch(() => undefined);
  }));
}

async function uploadImages(
  request: Request,
  target: ConversationTarget,
  files: File[],
): Promise<{ ok: true; ids: string[] } | { ok: false; result: WriteResult }> {
  const ids: string[] = [];
  const path = conversationApiPaths(target).upload;
  const refused = async (result: WriteResult) => {
    await releaseStagedAttachments(request, accessOf(target), ids);
    return { ok: false as const, result };
  };
  for (const file of files) {
    const headers = buyerCredentialHeaders(request, target);
    if (!headers) return refused({ ok: false, flag: "missing" });
    const form = new FormData();
    form.append("file", file, file.name || "image");
    if (target.kind === "thread") form.append("conversationId", target.conversationId);
    else if (target.kind === "order" && target.access === "account") form.append("orderId", target.orderId);
    const response = await callBuyerApi("conversations", path, { method: "POST", headers, body: form }, UPLOAD_TIMEOUT_MS);
    if (!response || response.status !== 201) return refused(await refusal(response, "upload"));
    const data = await envelopeData<{ attachmentId?: unknown }>(response);
    if (!isConversationAttachmentId(data?.attachmentId)) return refused({ ok: false, flag: "image" });
    ids.push(data.attachmentId);
  }
  return { ok: true, ids };
}

/** Reads the posted form: the fields, or why it can't be read (too large or not a form). */
export async function readConversationForm(
  request: Request,
): Promise<{ ok: true; form: FormData } | { ok: false; flag: ConversationStatusFlag }> {
  const read = await readPostedForm(request, MAX_FORM_BYTES);
  if (!read.ok) return { ok: false, flag: read.reason === "too_large" ? "image" : "invalid" };
  // The rows and messages answered to the page's script are in the page's language.
  seedRuntimeStoreLanguage(read.value.get("language"));
  return { ok: true, form: read.value };
}

/** Uploads the chosen images (at most three), then posts the message with them. */
async function sendConversationMessage(
  request: Request,
  target: ConversationTarget,
  form: FormData,
): Promise<WriteResult> {
  const result = await sendWithImages(request, target, form);
  // A guest has no session to renew: a refused receipt proof means this browser lost access.
  return !result.ok && result.flag === "signin" && isReceiptTarget(target)
    ? { ok: false, flag: "missing" }
    : result;
}

async function sendWithImages(
  request: Request,
  target: ConversationTarget,
  form: FormData,
): Promise<WriteResult> {
  const body = normalizeConversationBody(form.get("body"));
  const clientMessageKey = form.get("clientMessageKey");
  if (!body.ok || !isClientMessageKey(clientMessageKey)) return { ok: false, flag: "invalid" };
  const images = checkAttachmentFiles(form.getAll("images"));
  if (!images.ok) return { ok: false, flag: "image" };
  if (!buyerCredentialHeaders(request, target)) {
    return { ok: false, flag: isReceiptTarget(target) ? "missing" : "signin" };
  }

  let attachmentIds: string[] = [];
  if (images.files.length > 0) {
    const uploaded = await uploadImages(request, target, images.files);
    if (!uploaded.ok) return uploaded.result;
    attachmentIds = uploaded.ids;
  }

  const headers = buyerCredentialHeaders(request, target)!;
  headers.set("Content-Type", "application/json");
  const response = await callBuyerApi("conversations", conversationApiPaths(target).post, {
    method: "POST",
    headers,
    body: JSON.stringify({
      body: body.value,
      clientMessageKey,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    }),
  }, WRITE_TIMEOUT_MS);
  if (!response || response.status !== 201) {
    const refused = await refusal(response, "post");
    // No answer: the message may have been taken with its images; the sweep releases them if not.
    if (response) await releaseStagedAttachments(request, accessOf(target), attachmentIds);
    return refused;
  }
  const thread = await threadFrom(response);
  return thread ? { ok: true, flag: "sent", thread } : { ok: false, flag: "unavailable" };
}

/** Starts a store conversation (verified accounts only), about one of the store's topics when the buyer chose one. */
export async function startStoreConversation(request: Request, form: FormData): Promise<WriteResult> {
  const subject = normalizeConversationSubject(form.get("subject"));
  const body = normalizeConversationBody(form.get("body"));
  const clientMessageKey = form.get("clientMessageKey");
  if (!subject.ok || !body.ok || !isClientMessageKey(clientMessageKey)) return { ok: false, flag: "invalid" };
  const topic = form.get("topic") ?? "";
  if (topic !== "" && !isConversationTopicKey(topic)) return { ok: false, flag: "topic" };
  const headers = buyerProofHeaders(request, { kind: "account" });
  if (!headers) return { ok: false, flag: "signin" };
  headers.set("Content-Type", "application/json");
  const response = await callBuyerApi("conversations", "/api/v1/customer-auth/conversations", {
    method: "POST",
    headers,
    body: JSON.stringify({ subject: subject.value, body: body.value, clientMessageKey, ...(topic ? { topic } : {}) }),
  }, WRITE_TIMEOUT_MS);
  if (!response || response.status !== 201) return refusal(response, "start");
  const thread = await threadFrom(response);
  return thread ? { ok: true, flag: "started", thread } : { ok: false, flag: "unavailable" };
}

/**
 * The buyer closes one of their conversations (a store thread or an order's);
 * their next message opens it again. Answered as the thread page's outcome
 * flag (`closed`, or why not).
 */
export async function closeConversation(request: Request, conversationId: string): Promise<{ flag: ConversationStatusFlag; retryAfterSeconds?: number }> {
  const headers = buyerProofHeaders(request, { kind: "account" });
  if (!headers) return { flag: "signin" };
  const response = await callBuyerApi("conversations", `/api/v1/customer-auth/conversations/${encode(conversationId)}/close`, { method: "POST", headers }, WRITE_TIMEOUT_MS);
  if (!response) return { flag: "unavailable" };
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { flag: "closed" };
  }
  const flag = statusFlagForApiStatus(response.status, "post");
  if (flag !== "rate_limited") {
    await response.body?.cancel().catch(() => undefined);
    return { flag };
  }
  // A rate limit names its wait in the body and in Retry-After.
  const retryAfterSeconds = apiAnswerWaitSeconds(response, await response.json().catch(() => null));
  return { flag, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** An enhanced (fetch) post asks for JSON; a plain form post gets a redirect. */
export function wantsJson(request: Request): boolean {
  return request.headers.get("accept")?.toLowerCase().includes("application/json") ?? false;
}

const JSON_STATUS: Partial<Record<ConversationStatusFlag, number>> = {
  invalid: 400,
  topic: 400,
  image: 400,
  signin: 401,
  unverified: 403,
  missing: 404,
  limit: 409,
  rate_limited: 429,
  attachments_pending: 409,
  unavailable: 503,
};

/**
 * The answer to a form post. With JavaScript: JSON with the re-rendered
 * messages (same markup as the page). Without: 303 back to the page with only
 * the outcome flag in the URL.
 */
export function respondToConversationPost(
  request: Request,
  result: WriteResult,
  options: { returnTo: string; target?: ConversationTarget; redirectOnSuccess?: string },
): Response {
  if (wantsJson(request)) {
    if (!result.ok) {
      // A rate limit answers with the API's own code and wait (`rate-limited.ts`).
      if (result.flag === "rate_limited") {
        return rateLimitedResponse(conversationStatusMessage("rate_limited", result.retryAfterSeconds).text, result.retryAfterSeconds, PRIVATE_HEADERS);
      }
      return privateJson({
        success: false,
        error: { code: result.flag, message: conversationStatusMessage(result.flag).text },
      }, JSON_STATUS[result.flag] ?? 400);
    }
    const target = options.target ?? { kind: "thread", conversationId: result.thread.id };
    return privateJson({
      success: true,
      data: {
        conversationId: result.thread.id,
        redirect: options.redirectOnSuccess ?? null,
        message: conversationStatusMessage(result.flag).text,
        items: renderConversationItems(result.thread.messages, { attachmentUrl: attachmentUrlFor(target, result.thread) }),
        hasOlder: result.thread.hasMore,
      },
    }, 201);
  }
  const destination = result.ok && options.redirectOnSuccess ? options.redirectOnSuccess : options.returnTo;
  return privateRedirect(withConversationStatus(destination, result.flag, undefined, result.ok ? undefined : result.retryAfterSeconds));
}

/** The page a form came from, or the fallback. */
export function formReturnPath(form: FormData | null, fallback: string): string {
  return safeConversationReturnPath(form?.get("returnTo")) ?? fallback;
}

/** A cross-site post carrying the buyer's cookies is refused before any work. */
export function crossOriginRefusal(request: Request): Response {
  return wantsJson(request)
    ? privateJson({ success: false, error: { code: "forbidden", message: "Cross-origin request denied." } }, 403)
    : new Response("Forbidden", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", ...PRIVATE_HEADERS } });
}

/**
 * The whole form-post flow for a message: read the form, send it, answer with
 * JSON or a redirect back to `returnTo` (validated) or `fallbackReturn`.
 */
export async function handleConversationMessagePost(
  request: Request,
  target: ConversationTarget | null,
  fallbackReturn: string,
): Promise<Response> {
  const read = await readConversationForm(request);
  const returnTo = formReturnPath(read.ok ? read.form : null, fallbackReturn);
  if (!target) return respondToConversationPost(request, { ok: false, flag: "missing" }, { returnTo });
  if (!read.ok) return respondToConversationPost(request, { ok: false, flag: read.flag }, { returnTo });
  const result = await sendConversationMessage(request, target, read.form);
  return respondToConversationPost(request, result, { returnTo, target });
}

/** An order target from the route and the form's `access` field. */
export function orderTarget(orderId: string | undefined, access: unknown): ConversationTarget | null {
  if (!isOrderId(orderId)) return null;
  return { kind: "order", orderId, access: access === "account" ? "account" : "receipt" };
}

/** Private incremental HTML, through the same authorization as the initial page. */
export async function handleConversationPoll(request: Request, target: ConversationTarget | null): Promise<Response> {
  const site = request.headers.get("Sec-Fetch-Site");
  if ((site && site !== "same-origin" && site !== "none") || !wantsJson(request)) {
    return privateJson({ success: false }, 403);
  }
  const url = new URL(request.url);
  seedRuntimeStoreLanguage(url.searchParams.get("lang"));
  const after = url.searchParams.get("afterSeq");
  const before = url.searchParams.get("beforeSeq");
  if (!target) return privateJson({ success: false }, 404);
  const cursor = after ?? before;
  if (cursor === null || (after !== null && before !== null) || !/^\d{1,10}$/.test(cursor) || Number(cursor) > 2_147_483_647 || (before !== null && Number(before) < 1)) {
    return privateJson({ success: false }, 400);
  }
  const result = await readConversation(request, target, before === null ? undefined : Number(before), after === null ? undefined : Number(after));
  if (!result.ok) return readRefusalJson(result, 404);
  const thread = result.data;
  return privateJson({ success: true, data: thread ? {
    conversationId: thread.id,
    status: thread.status,
    readSeq: thread.readSeq,
    hasNewer: (thread as BuyerConversationThread & { hasNewer?: boolean }).hasNewer === true,
    hasOlder: thread.hasMore,
    items: renderConversationItems(thread.messages, { attachmentUrl: attachmentUrlFor(target, thread) }),
  } : { conversationId: null, items: [], hasNewer: false, readSeq: 0 } }, 200);
}

/** Explicit display acknowledgment. A GET, hidden tab, or prefetch never calls this. */
export async function handleConversationRead(request: Request, target: ConversationTarget | null): Promise<Response> {
  if (!target) return privateJson({ success: false }, 404);
  const read = wantsJson(request) ? await readBoundedJson(request, FORM_REQUEST_MAX_BYTES) : await readBoundedForm(request, FORM_REQUEST_MAX_BYTES);
  const value = read.ok ? read.value : null;
  const form = value instanceof FormData ? value : null;
  const payload = form ? { seq: Number(form.get("seq")) } : value as { seq?: unknown } | null;
  if (!Number.isSafeInteger(payload?.seq) || Number(payload?.seq) < 0 || Number(payload?.seq) > 2_147_483_647) {
    return privateJson({ success: false }, 400);
  }
  const headers = buyerCredentialHeaders(request, target);
  if (!headers) return privateJson({ success: false }, isReceiptTarget(target) ? 404 : 401);
  headers.set("Content-Type", "application/json");
  const response = await callBuyerApi("conversations", conversationApiPaths(target).markRead!, {
    method: "POST", headers, body: JSON.stringify({ seq: payload?.seq }),
  }, READ_TIMEOUT_MS);
  if (form && !response?.ok) return privateRedirect(withConversationStatus(formReturnPath(form, "/account/inbox"), "unavailable"));
  return response?.ok
    ? form ? privateRedirect(formReturnPath(form, "/account/inbox")) : new Response(null, { status: 204, headers: PRIVATE_HEADERS })
    : privateJson({ success: false }, response?.status === 401 ? 401 : response?.status === 403 || response?.status === 404 ? 404 : 503);
}
