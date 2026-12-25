import { replaceEmailAddresses } from "@scalius/shared/text-scan";
import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import type { Database } from "@scalius/database/client";
import { whatsappDocument } from "../modules/settings";
import { META_GRAPH_API_VERSION } from "./meta/conversions-api";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "./provider-fetch";

export interface SendWhatsAppTemplateMessageInput {
  accessToken: string;
  phoneNumberId: string;
  to: string;
  templateName: string;
  languageCode?: string;
  bodyParameters?: string[];
  buttonUrlParameter?: string;
}

export interface SendWhatsAppTemplateMessageResult {
  success: boolean;
  providerRef?: string;
  rawStatus: string;
  rawResponse?: string;
  retryable?: boolean;
}

interface WhatsAppMessageResponse {
  messages?: Array<{
    id?: string;
    message_status?: "accepted" | "held_for_quality_assessment" | "paused" | string;
  }>;
}

interface WhatsAppTemplatePayload {
  messaging_product: "whatsapp";
  to: string;
  type: "template";
  template: {
    name: string;
    language: { code: string };
    components?: WhatsAppTemplateComponent[];
  };
}

type WhatsAppTemplateComponent =
  | {
    type: "body";
    parameters: Array<{ type: "text"; text: string }>;
  }
  | {
    type: "button";
    sub_type: "url";
    index: string;
    parameters: Array<{ type: "text"; text: string }>;
  };

export interface WhatsAppCloudApiSettings {
  accessToken?: string;
  accessTokenConfigured: boolean;
  /** A token is saved and cannot be opened any more. */
  accessTokenUnreadable?: boolean;
  phoneNumberId?: string;
  authTemplateName: string;
  /** "" sends through the built-in Meta Cloud API; else an app messaging provider id (`<plugin id>:<provider id>`). */
  provider: string;
}

const PLACEHOLDER_EXACT_VALUES = new Set([
  "000000",
  "111111",
  "123456",
  "123456789",
  "accesstoken",
  "authtoken",
  "changeme",
  "changeit",
  "demo",
  "dummy",
  "example",
  "placeholder",
  "sample",
  "secret",
  "test",
  "testing",
  "token",
  "youraccesstoken",
  "yourphoneid",
  "yourphonenumberid",
  "yourtemplate",
  "yourtoken",
  "yourtokenhere",
]);

const PLACEHOLDER_WORD_VALUES = new Set([
  "changeme",
  "dummy",
  "example",
  "placeholder",
  "sample",
]);

/** A stored number (E.164) as WhatsApp takes it. */
export function normalizeWhatsAppRecipient(input: string): string {
  return validateAndFormatPhone(input, { country: null }).replace(/^\+/, "");
}

/** WhatsApp Cloud API credentials. Placeholders read as not configured. */
export async function getWhatsAppCloudApiSettings(
  db: Database,
  encryptionKey?: string,
): Promise<WhatsAppCloudApiSettings> {
  const { value: stored, secretErrors } = await whatsappDocument.readDetailed(db, { encryptionKey });
  const clean = (value: string) => {
    const trimmed = value.trim();
    return trimmed && !looksLikeWhatsAppPlaceholderCredential(trimmed) ? trimmed : undefined;
  };
  const accessToken = clean(stored.accessToken);
  const rawTemplateName = stored.authTemplateName.trim();

  return {
    accessToken,
    accessTokenConfigured: Boolean(accessToken),
    ...(secretErrors.accessToken ? { accessTokenUnreadable: true } : {}),
    phoneNumberId: clean(stored.phoneNumberId),
    authTemplateName: !rawTemplateName
      ? "auth_otp"
      : looksLikeWhatsAppPlaceholderCredential(rawTemplateName)
        ? ""
        : rawTemplateName,
    provider: stored.provider,
  };
}

/**
 * One template message through the Meta WhatsApp Cloud API. The API takes no
 * idempotency key, so a send whose outcome is unknown (the request did not
 * complete, the answer was lost, a timeout or server error of Meta's, an
 * answer without a message id) answers `retryable: false`: the message may
 * already be on the buyer's phone and is never sent twice. Only an answer that
 * proves Meta took nothing is `retryable`: a rate limit (HTTP 429, or a Graph
 * throttling code on a 400), HTTP 503 and code 131016 "Service unavailable".
 */
export async function sendWhatsAppTemplateMessage(
  input: SendWhatsAppTemplateMessageInput,
  fetchImpl?: typeof fetch,
): Promise<SendWhatsAppTemplateMessageResult> {
  const recipient = normalizeWhatsAppRecipient(input.to);
  const languageCode = input.languageCode?.trim() || "en_US";
  const bodyParameters = input.bodyParameters
    ?.map((value) => String(value).trim())
    .filter((value) => value.length > 0) ?? [];

  const payload: WhatsAppTemplatePayload = {
    messaging_product: "whatsapp",
    to: recipient,
    type: "template",
    template: {
      name: input.templateName.trim(),
      language: { code: languageCode },
    },
  };

  if (bodyParameters.length > 0) {
    payload.template.components = [
      {
        type: "body",
        parameters: bodyParameters.map((text) => ({ type: "text", text })),
      },
    ];
  }

  const buttonUrlParameter = input.buttonUrlParameter?.trim();
  if (buttonUrlParameter) {
    payload.template.components = [
      ...(payload.template.components ?? []),
      {
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [{ type: "text", text: buttonUrlParameter }],
      },
    ];
  }

  let response: Response;
  try {
    response = await providerFetch(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${input.phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      { timeoutMs: PROVIDER_TIMEOUT_MS, fetcher: fetchImpl },
    );
  } catch {
    // A timeout, abort or lost connection: the request may have reached Meta.
    return {
      success: false,
      rawStatus: "request_not_confirmed",
      rawResponse: JSON.stringify({ error: "request_not_confirmed" }),
      retryable: false,
    };
  }

  // A body that cannot be read after the answer is as good as none.
  const responseText = await response.text().catch(() => "");
  if (!response.ok) {
    return {
      success: false,
      rawStatus: describeRefusal(response.status, responseText),
      rawResponse: summarizeWhatsAppErrorResponse(responseText, response.status),
      retryable: isRetryableWhatsAppFailure(response.status, responseText),
    };
  }

  const parsed = parseWhatsAppResponse(responseText);
  const message = parsed?.messages?.[0];
  if (!message?.id) {
    return {
      success: false,
      rawStatus: "malformed_response",
      rawResponse: JSON.stringify({
        status: response.status,
        error: "missing_message_id",
        responseLength: responseText.length,
      }),
      // Meta answered 2xx: the message may well have been taken.
      retryable: false,
    };
  }

  const messageStatus = message?.message_status ?? "accepted";
  const providerRef = message?.id;
  const rawResponse = JSON.stringify({
    messageId: providerRef,
    messageStatus,
  });

  return {
    success: messageStatus !== "paused",
    providerRef,
    rawStatus: messageStatus,
    rawResponse,
    retryable: messageStatus === "paused" ? false : undefined,
  };
}

function parseWhatsAppResponse(responseText: string): WhatsAppMessageResponse | null {
  if (!responseText.trim()) return null;
  try {
    return JSON.parse(responseText) as WhatsAppMessageResponse;
  } catch {
    return null;
  }
}

function summarizeWhatsAppErrorResponse(value: string, status: number): string {
  let providerError: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(value) as { error?: unknown };
    if (parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)) {
      providerError = parsed.error as Record<string, unknown>;
    }
  } catch {
    providerError = undefined;
  }

  const message = typeof providerError?.message === "string"
    ? replaceEmailAddresses(providerError.message)
      .replace(/\+?\d[\d\s().-]{8,}\d/g, "[phone]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240)
    : undefined;
  return JSON.stringify({
    status,
    ...(typeof providerError?.type === "string" ? { type: providerError.type } : {}),
    ...(typeof providerError?.code === "number" ? { code: providerError.code } : {}),
    ...(typeof providerError?.error_subcode === "number"
      ? { errorSubcode: providerError.error_subcode }
      : {}),
    ...(message ? { message } : { error: "provider_request_failed" }),
  });
}

/**
 * Graph error codes that mean Meta took nothing: 4 (API too many calls),
 * 80007 (rate limit issues), 130429 (Cloud API throughput reached), 131056
 * (pair rate limit) and 131016 (service unavailable). They usually arrive as
 * HTTP 400.
 */
const NOT_PROCESSED_GRAPH_CODES = new Set([4, 80007, 130429, 131056, 131016]);

/**
 * Only an answer that proves Meta took nothing is repeated: HTTP 429, HTTP 503
 * ("not processed") or one of the Graph throttling codes. A timeout, a 408/409
 * or any other server error may follow a message it sent.
 */
function isRetryableWhatsAppFailure(status: number, responseText: string): boolean {
  if (status === 429 || status === 503) return true;
  const code = graphErrorCode(responseText);
  return code !== null && NOT_PROCESSED_GRAPH_CODES.has(code);
}

/** Meta's own number for the error, or null when its answer carries none. */
function graphErrorCode(responseText: string): number | null {
  try {
    const code = (JSON.parse(responseText) as { error?: { code?: unknown } | null } | null)?.error?.code;
    return typeof code === "number" ? code : null;
  } catch {
    return null;
  }
}

/**
 * Graph error codes about the store's own token, permission, account or
 * number: 0 and 190 (the token), 3, 10 and 131005 (permission), 33, 131045
 * and 133010 (the sending number is gone or not registered), 368 and 131031
 * (the account is blocked or locked) and 131042 (its payment method). 200 to
 * 299 are permissions too. Every message fails while one of these stands.
 */
const SENDER_SETUP_GRAPH_CODES = new Set([0, 3, 10, 33, 190, 368, 131005, 131031, 131042, 131045, 133010]);

/**
 * The status a refusal is recorded under: Meta's own code when it sent one
 * (its HTTP status alone cannot tell a wrong recipient from a wrong token),
 * worded so the channel's block (notification-provider-health.ts) knows a
 * sender setup failure from an answer about one message.
 */
function describeRefusal(status: number, responseText: string): string {
  const code = graphErrorCode(responseText);
  if (code === null) return `HTTP ${status}`;
  return SENDER_SETUP_GRAPH_CODES.has(code) || (code >= 200 && code <= 299)
    ? `sender not ready: Meta error ${code}`
    : `Meta error ${code}`;
}

export function looksLikeWhatsAppPlaceholderCredential(
  value: string | null | undefined,
): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;

  const normalized = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!normalized) return false;
  if (PLACEHOLDER_EXACT_VALUES.has(normalized)) return true;
  if (/^([0-9])\1{3,}$/.test(normalized)) return true;
  if (/^1234567890?$/.test(normalized)) return true;

  const words = trimmed.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((word) => PLACEHOLDER_WORD_VALUES.has(word))) return true;
  if (words.length <= 2 && words.some((word) => word === "test" || word === "demo")) {
    return true;
  }
  if (
    words[0] === "your" &&
    words.some((word) => word === "token" || word === "phone" || word === "template" || word === "id")
  ) {
    return true;
  }

  return false;
}

export function firstWhatsAppPlaceholderConfigError(
  fields: Array<[label: string, value: string | null | undefined]>,
): string | null {
  for (const [label, value] of fields) {
    if (looksLikeWhatsAppPlaceholderCredential(value)) {
      return `${label} looks like a placeholder. Save real Meta WhatsApp Cloud API credentials before enabling WhatsApp.`;
    }
  }
  return null;
}
