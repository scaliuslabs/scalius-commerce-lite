// src/integrations/email/ses.ts
// Amazon SES through its HTTPS API, version 2
// (docs.aws.amazon.com/ses/latest/APIReference-V2), each request signed with
// Signature Version 4 by WebCrypto. Identities, limits and the trial mode
// ("sandbox") belong to one region.

import { bytesToHex, sha256Hex } from "@scalius/shared/hash";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "../provider-fetch";
import { safeProviderText } from "../provider-text";
import { domainOf, EmailFailure, headerAddress, type CheckEmailSender, type EmailProblem, type SendEmailWith } from "./message";

export interface SesSettings { region: string; accessKeyId: string; secretAccessKey: string }

const hmac = async (key: BufferSource, text: string) =>
  crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), new TextEncoder().encode(text));

/** The headers that sign a request for AWS (docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html). */
export async function signAwsRequest(
  { method, url, contentType, body = "" }: { method: string; url: URL; contentType: string; body?: string },
  { region, accessKeyId, secretAccessKey, service }: SesSettings & { service: string },
  now = new Date(),
): Promise<Record<string, string>> {
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${time.slice(0, 8)}/${region}/${service}/aws4_request`;
  const signed = "content-type;host;x-amz-date";
  const request = [
    method,
    // Each part of the path is encoded once more than it is sent.
    url.pathname.split("/").map(encodeURIComponent).join("/"),
    [...url.searchParams].map((pair) => pair.map(encodeURIComponent).join("=")).sort().join("&"),
    `content-type:${contentType}\nhost:${url.host}\nx-amz-date:${time}\n`,
    signed,
    await sha256Hex(body),
  ].join("\n");
  let key: BufferSource = new TextEncoder().encode(`AWS4${secretAccessKey}`);
  for (const part of scope.split("/")) key = await hmac(key, part);
  const signature = bytesToHex(await hmac(key, ["AWS4-HMAC-SHA256", time, scope, await sha256Hex(request)].join("\n")));
  return {
    "Content-Type": contentType,
    "X-Amz-Date": time,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  };
}

interface Answer { status: number; type: string; words: string; body: Record<string, unknown> }

async function call(settings: SesSettings, method: "GET" | "POST", path: string, content?: unknown): Promise<Answer> {
  const url = new URL(`https://email.${settings.region}.amazonaws.com${path}`);
  const body = content === undefined ? undefined : JSON.stringify(content);
  const headers = await signAwsRequest({ method, url, contentType: "application/json", body }, { ...settings, service: "ses" });
  const response = await providerFetch(url, { method, headers, body }, { timeoutMs: PROVIDER_TIMEOUT_MS });
  const answer = (await response.json().catch(() => null) ?? {}) as Record<string, unknown>;
  const type = response.headers.get("x-amzn-errortype") ?? answer.__type ?? answer.code;
  return {
    status: response.status,
    // `MessageRejected:http://internal.amazon.com/...`, `com.amazonaws...#MessageRejected`
    type: typeof type === "string" ? type.split(":")[0]!.split("#").at(-1)! : "",
    words: String(answer.message ?? answer.Message ?? ""),
    body: answer,
  };
}

const TYPES: Record<string, EmailProblem> = {
  UnrecognizedClientException: "key", InvalidClientTokenId: "key", InvalidAccessKeyId: "key", SignatureDoesNotMatch: "key", InvalidSignatureException: "key",
  IncompleteSignature: "key", IncompleteSignatureException: "key", MissingAuthenticationToken: "key", MissingAuthenticationTokenException: "key", ExpiredTokenException: "key",
  AccessDeniedException: "rights", AccessDenied: "rights", NotAuthorized: "rights",
  OptInRequired: "account", AccountSuspendedException: "account", SendingPausedException: "account",
  MailFromDomainNotVerifiedException: "sender",
  MessageRejected: "message", BadRequestException: "message", ValidationError: "message", ValidationException: "message", RequestEntityTooLargeException: "message",
  ThrottlingException: "busy", TooManyRequestsException: "busy", LimitExceededException: "busy", ServiceUnavailable: "busy", ServiceUnavailableException: "busy", RequestTimeoutException: "busy",
};

/** What an answer that took nothing means, for a message to `to` from `from` when there is one. */
function refusal({ status, type, words }: Answer, { accessKeyId }: SesSettings, from?: string): EmailFailure {
  const detail = `Amazon SES ${status}${type ? ` ${type}` : ""}${words ? `: ${safeProviderText(words, [accessKeyId]) ?? ""}` : ""}`;
  if (/daily message quota/i.test(words)) return new EmailFailure("limit", detail);
  // "Email address is not verified. The following identities failed the check in region EU-WEST-1: a@b.c, …": the
  // sender's own, or in the trial mode only the recipient's.
  if (/not verified/i.test(words)) {
    const unproved = words.slice(words.lastIndexOf(":") + 1).toLowerCase();
    return new EmailFailure(!from || unproved.includes(from.toLowerCase()) || unproved.split(/[\s,]+/).includes(domainOf(from)) ? "sender" : "trial", detail);
  }
  return new EmailFailure(TYPES[type] ?? (status === 401 || status === 403 ? "key" : status === 429 || status === 503 ? "busy" : status >= 500 ? "unconfirmed" : "message"), detail);
}

export const send: SendEmailWith<SesSettings> = async (settings, { to, from, replyTo, subject, html, text, headers }) => {
  const words = (data: string) => ({ Data: data, Charset: "UTF-8" });
  const answer = await call(settings, "POST", "/v2/email/outbound-emails", {
    // A name beyond ASCII has to come as encoded words.
    FromEmailAddress: headerAddress(from, " "),
    Destination: { ToAddresses: [to] },
    ...(replyTo ? { ReplyToAddresses: [replyTo] } : {}),
    Content: {
      Simple: {
        Subject: words(subject),
        Body: { Html: words(html), ...(text !== undefined ? { Text: words(text) } : {}) },
        ...(headers ? { Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })) } : {}),
      },
    },
  // SES takes no key that would make a repeat harmless, so a lost answer is final.
  }).catch(() => { throw new EmailFailure("unconfirmed"); });
  if (answer.status !== 200) throw refusal(answer, settings, from.email);
  return { ...(typeof answer.body.MessageId === "string" ? { providerRef: answer.body.MessageId } : {}), rawStatus: "accepted" };
};

/** `shop.test` for `orders@mail.shop.test` too: a proved domain covers the names under it. */
function identitiesOf(from: string): string[] {
  const labels = domainOf(from).split(".");
  return [from, ...labels.slice(0, -1).map((_, index) => labels.slice(index).join("."))];
}

/**
 * The key, whether the account may send, whether the address or its domain is
 * proved in this region, and whether the account is still in the trial mode.
 * A key that may only send is asked no more: a real message tells the rest.
 */
export const check: CheckEmailSender<SesSettings> = async (settings, from) => {
  const ask = (path: string) => call(settings, "GET", path).catch(() => { throw new EmailFailure("unreachable"); });
  const account = await ask("/v2/email/account");
  if (account.status !== 200) {
    const failure = refusal(account, settings);
    if (failure.problem === "rights") return {};
    throw failure.problem === "unconfirmed" ? new EmailFailure("unreachable") : failure;
  }
  if (account.body.SendingEnabled === false || account.body.EnforcementStatus === "SHUTDOWN") throw new EmailFailure("account");
  const { ProductionAccessEnabled: open } = account.body;
  const trial = typeof open === "boolean" ? { trial: !open } : {};
  for (const identity of identitiesOf(from)) {
    const { status, body } = await ask(`/v2/email/identities/${encodeURIComponent(identity)}`);
    if (status === 200 ? body.VerifiedForSendingStatus === true : status !== 404) return trial;
  }
  throw new EmailFailure("sender", `not proved in ${settings.region}`);
};
