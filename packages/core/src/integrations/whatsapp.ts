import { ProviderError, type MessageSent } from "@scalius/shared/plugins/providers";
import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import type { Database } from "@scalius/database/client";
import { DEFAULT_WHATSAPP_TEMPLATE_LANGUAGE, whatsappDocument } from "../modules/settings";
import { META_GRAPH_API_VERSION } from "./meta/conversions-api";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "./provider-fetch";
import { safeProviderText } from "./provider-text";

export interface SendWhatsAppTemplateMessageInput {
  accessToken: string;
  phoneNumberId: string;
  to: string;
  templateName: string;
  languageCode?: string;
  bodyParameters?: string[];
  /** The value of the template's button: a sign-in code's template carries the code there too. */
  buttonParameter?: string;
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
  authTemplateLanguage: string;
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
    authTemplateLanguage: stored.authTemplateLanguage,
    provider: stored.provider,
  };
}

/**
 * One template message through the Meta WhatsApp Cloud API. The API takes no
 * idempotency key, so a send whose outcome is unknown (the request did not
 * complete, the answer was lost, a server error of Meta's, an answer without a
 * message id) is uncertain: the message may already be on the buyer's phone
 * and is never sent twice.
 */
export async function sendWhatsAppTemplateMessage(
  input: SendWhatsAppTemplateMessageInput,
  fetchImpl?: typeof fetch,
): Promise<MessageSent> {
  let recipient: string;
  try {
    recipient = normalizeWhatsAppRecipient(input.to);
  } catch {
    throw new ProviderError("declined", "The phone number is not one WhatsApp can reach.", { code: "whatsapp_invalid_recipient" });
  }
  const languageCode = input.languageCode?.trim() || DEFAULT_WHATSAPP_TEMPLATE_LANGUAGE;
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

  // Meta turns a copy code or one-tap button into a `url` button when the template is created, so both are sent as one.
  const buttonParameter = input.buttonParameter?.trim();
  if (buttonParameter) {
    payload.template.components = [
      ...(payload.template.components ?? []),
      {
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [{ type: "text", text: buttonParameter }],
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
    throw unconfirmed("Meta did not answer.");
  }

  // A body that cannot be read after the answer is as good as none.
  const responseText = await response.text().catch(() => "");
  if (!response.ok) throw metaRefusal(response.status, responseText);
  const message = parseWhatsAppResponse(responseText)?.messages?.[0];
  // Meta answered 2xx: the message may well have been taken.
  if (!message?.id) throw unconfirmed("Meta answered without a message id.");
  if (message.message_status === "paused") {
    throw new ProviderError("declined", "Meta paused this message template.", { code: "whatsapp_template_paused" });
  }
  return { providerRef: message.id, rawStatus: message.message_status ?? "accepted" };
}

const unconfirmed = (message: string) => new ProviderError("retryable", message, { code: "whatsapp_not_confirmed", uncertain: true });

function parseWhatsAppResponse(responseText: string): WhatsAppMessageResponse | null {
  if (!responseText.trim()) return null;
  try {
    return JSON.parse(responseText) as WhatsAppMessageResponse;
  } catch {
    return null;
  }
}

/**
 * Graph error codes that mean Meta took nothing: 4 (API too many calls),
 * 80007 (rate limit issues), 130429 (Cloud API throughput reached), 131056
 * (pair rate limit), 131048 (the number may send few messages for a while),
 * 131016 and 133004 (service unavailable) and 131057 (the account is under
 * maintenance). They usually arrive as HTTP 400.
 */
const NOT_PROCESSED_GRAPH_CODES = new Set([4, 80007, 130429, 131016, 131048, 131056, 131057, 133004]);

/**
 * Graph error codes about the store's own token, permission, account or
 * number: 0 and 190 (the token), 3, 10 and 131005 (permission), 33, 131045
 * 133006 and 133010 (the sending number is gone, not verified or not
 * registered), 131037 (its display name is not approved), 368 and 131031 (the
 * account is blocked or locked), 131064 (it is held back for its templates'
 * categories) and 131042 (its payment method). 200 to 299 are permissions
 * too, and 100 with subcode 33 is a number this token cannot reach. Every
 * message fails while one of these stands.
 */
const SENDER_SETUP_GRAPH_CODES = new Set([0, 3, 10, 33, 190, 368, 131005, 131031, 131037, 131042, 131045, 131064, 133006, 133010]);

/**
 * Refusals of the template itself, whoever the message is for: 131008, 132000,
 * 132012 and 132018 (its variables or button are not the ones sent), 132001
 * (no approved template of that name in that language), 132005, 132007, 132015
 * and 132016 (too long, against policy, paused, disabled).
 */
const TEMPLATE_REFUSALS = new Set(["whatsapp_template_paused", ...[131008, 132000, 132001, 132005, 132007, 132012, 132015, 132016, 132018].map((code) => `whatsapp_${code}`)]);
export const isWhatsAppTemplateRefusal = (code: string | undefined): boolean => code !== undefined && TEMPLATE_REFUSALS.has(code);

/**
 * A refusal by Meta's own code: its HTTP status alone cannot tell a wrong
 * recipient from a wrong token, and says something only when it sent no code.
 */
function metaRefusal(status: number, responseText: string): ProviderError {
  let error: { code?: unknown; error_subcode?: unknown; message?: unknown } | null | undefined;
  try {
    error = (JSON.parse(responseText) as { error?: typeof error } | null)?.error;
  } catch {
    error = undefined;
  }
  const code = typeof error?.code === "number" ? error.code : null;
  const words = safeProviderText(typeof error?.message === "string" ? error.message : undefined);
  const fail = (category: "declined" | "misconfigured" | "retryable", uncertain = false) => new ProviderError(
    category,
    `${code === null ? `Meta answered HTTP ${status}` : `Meta error ${code}`}${words ? `: ${words}` : ""}`,
    { code: code === null ? `whatsapp_http_${status}` : `whatsapp_${code}`, uncertain },
  );
  if (status === 429 || status === 503 || (code !== null && NOT_PROCESSED_GRAPH_CODES.has(code))) return fail("retryable");
  if (code === null ? [401, 402, 403].includes(status) : SENDER_SETUP_GRAPH_CODES.has(code) || (code >= 200 && code <= 299) || (code === 100 && error?.error_subcode === 33)) return fail("misconfigured");
  // Any other server error, a 408 or a 409 may follow a message Meta sent.
  return status >= 500 || status === 408 || status === 409 ? fail("retryable", true) : fail("declined");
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
