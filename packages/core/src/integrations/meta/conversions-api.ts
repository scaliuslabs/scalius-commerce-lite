// src/lib/meta/conversions-api.ts

import { hashEmail, hashPhone } from "./crypto-utils";
import { sha256Hex } from "@scalius/shared/hash";
import { getCapiSettings, logCapiEvent } from "./capi-settings";
import { type Database } from "@scalius/database/client";
import { providerFetch } from "../provider-fetch";

/** As GA4 and TikTok: a Meta that has not answered in 8 s is down, and the event is retried. */
const CAPI_TIMEOUT_MS = 8_000;

export const META_GRAPH_API_VERSION = "v25.0";

// --- META API TYPES ---
interface UserData {
  em?: string[];
  ph?: string[];
  fn?: string;
  ln?: string;
  ge?: string;
  db?: string;
  ct?: string;
  st?: string;
  zp?: string;
  country?: string;
  external_id?: string[];
  client_ip_address?: string;
  client_user_agent?: string;
  fbc?: string;
  fbp?: string;
  subscription_id?: string;
  fb_login_id?: number;
  lead_id?: number;
}
interface Content {
  id: string;
  quantity: number;
  item_price?: number;
  delivery_category?: "in_store" | "curbside" | "home_delivery";
}
interface CustomData {
  value?: number;
  currency?: string;
  content_name?: string;
  content_category?: string;
  content_ids?: string[];
  contents?: Content[];
  content_type?: "product" | "product_group";
  order_id?: string;
  predicted_ltv?: number;
  num_items?: number;
  search_string?: string;
  status?: string;
}
interface ServerEvent {
  event_name: string;
  event_time: number;
  event_source_url: string;
  opt_out?: boolean;
  event_id: string;
  action_source: // Keep original type union
  | "website"
  | "app"
  | "offline"
  | "chat"
  | "physical_store"
  | "system_generated"
  | "business_messaging"
  | "other";
  user_data: UserData;
  custom_data?: CustomData;
  data_processing_options?: string[];
  data_processing_options_country?: number;
  data_processing_options_state?: number;
}
interface CapiPayload {
  data: ServerEvent[];
  test_event_code?: string;
}

interface SendCapiEventOptions {
  encryptionKey?: string;
  /** `every` for the server's own events (order purchases, staff tests); browser events sample (`CapiLogOptions`). */
  successLog?: "every" | "sample";
}

export interface SendCapiEventResult {
  success: boolean;
  response?: Record<string, unknown>;
  error?: string;
  /** The same event may go through later: Meta is down, or limits the calls. */
  retryable?: boolean;
  /** The store's own settings are in the way (off, unreadable, or refused by Meta): no event goes until they are saved. */
  setup?: boolean;
  /** Meta events are off, so nothing was owed. */
  skipped?: boolean;
}

type CapiSendError = Error & Pick<SendCapiEventResult, "retryable" | "setup"> & {
  responsePayload?: Record<string, unknown>;
};

/** Graph API codes for an outage, a call limit or a temporary block; most come with HTTP 400. */
const isTransientCode = (code: number) => [1, 2, 4, 17, 32, 341, 368, 613].includes(code) || (code >= 80000 && code <= 80014);
/** Graph API codes about the token, its permissions or the dataset it may write to, never about one event. */
const isSetupCode = (code: number, subcode: unknown) =>
  [3, 10, 102, 190].includes(code) || (code >= 200 && code <= 299) || (code === 100 && subcode === 33);

/**
 * What a refusal is about, by Meta's own code
 * (developers.facebook.com/docs/graph-api/guides/error-handling). Anything
 * else, code 100 above all, is about that one event: a visitor chooses what a
 * browser event holds, so it must never count against the store's settings.
 */
function metaRefusal(status: number, error: Record<string, unknown> | undefined): Pick<SendCapiEventResult, "retryable" | "setup"> {
  const code = typeof error?.code === "number" ? error.code : undefined;
  if (status === 429 || status >= 500 || error?.is_transient === true || (code !== undefined && isTransientCode(code))) return { retryable: true };
  const setup = code === undefined ? status === 401 || status === 403 : isSetupCode(code, error?.error_subcode);
  return { retryable: false, ...(setup ? { setup } : {}) };
}

function sanitizeEventSourceUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

function redactUserDataForLog(
  userData: object | undefined,
): Record<string, unknown> {
  if (!userData) {
    return {};
  }

  return Object.fromEntries(
    Object.keys(userData).map((key) => [key, "[redacted]"]),
  );
}

export function redactCapiPayloadForLog(payload: CapiPayload): Record<string, unknown> {
  return {
    data: payload.data.map((event) => ({
      ...event,
      event_source_url: sanitizeEventSourceUrl(event.event_source_url),
      user_data: redactUserDataForLog(event.user_data),
    })),
    ...(payload.test_event_code ? { test_event_code: "[redacted]" } : {}),
  };
}

/**
 * A name or place as Meta hashes it: lower case, without punctuation, in the
 * writer's own script as UTF-8. Letters outside a-z stay (keeping only a-z
 * once hashed every city written in Bangla as the same empty text).
 */
function matchText(value: unknown, keepSpaces = false): string {
  const text = typeof value === "string" ? value.normalize("NFC").trim().toLowerCase() : "";
  return keepSpaces ? text.replace(/[^\p{L}\p{M}\p{N}\s]/gu, "").trim() : text.replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

/**
 * Hashes user data fields as required by Meta.
 * @param userData The raw user data from the client.
 * @returns The user data with required fields hashed.
 */
async function prepareUserData(
  userData: Record<string, unknown>,
): Promise<UserData> {
  const prepared: UserData = {};

  // Copy non-hashed fields directly
  if (userData.client_ip_address)
    prepared.client_ip_address = userData.client_ip_address as string;
  if (userData.client_user_agent)
    prepared.client_user_agent = userData.client_user_agent as string;
  if (userData.fbc) prepared.fbc = userData.fbc as string;
  if (userData.fbp) prepared.fbp = userData.fbp as string;
  if (userData.subscription_id)
    prepared.subscription_id = userData.subscription_id as string;
  if (userData.lead_id) prepared.lead_id = userData.lead_id as number;
  if (userData.external_id) {
    const externalIds = Array.isArray(userData.external_id)
      ? userData.external_id
      : [userData.external_id];
    prepared.external_id = await Promise.all(
      externalIds
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .map((value) => sha256Hex(value.trim().toLowerCase())),
    );
    if (prepared.external_id.length === 0) {
      delete prepared.external_id;
    }
  }

  // Hash PII fields according to Meta's formatting rules
  if (userData.em) prepared.em = [await hashEmail(userData.em as string)];
  if (userData.ph) prepared.ph = [await hashPhone(userData.ph as string)];

  // Names and places; one with nothing left to match on is not sent.
  for (const field of ["fn", "ln", "ct", "st", "zp"] as const) {
    const text = matchText(userData[field], field === "fn" || field === "ln");
    if (text) prepared[field] = await sha256Hex(text);
  }

  // Gender
  if (userData.ge && ["f", "m"].includes((userData.ge as string).toLowerCase()))
    prepared.ge = await sha256Hex((userData.ge as string).toLowerCase());

  // Date of Birth - normalize to YYYYMMDD
  if (userData.db) prepared.db = await sha256Hex((userData.db as string).replace(/\D/g, ""));

  if (userData.country)
    prepared.country = await sha256Hex((userData.country as string).trim().toLowerCase());

  return prepared;
}

export async function sendCapiEvent(
  db: Database,
  event: Omit<ServerEvent, "user_data"> & { user_data: Record<string, unknown> },
  options: SendCapiEventOptions = {},
): Promise<SendCapiEventResult> {
  let settings: Awaited<ReturnType<typeof getCapiSettings>>;
  try {
    settings = await getCapiSettings(db, options.encryptionKey);
  } catch {
    return { success: false, error: "The Meta settings could not be read.", retryable: true };
  }
  if (!settings?.isEnabled) {
    return { success: false, error: "CAPI not configured", retryable: false, setup: true, skipped: true };
  }
  if (!settings.pixelId || !settings.accessToken) {
    return { success: false, error: "The saved Meta pixel ID or access token is missing or cannot be read.", retryable: false, setup: true };
  }

  const retentionHours = settings.logRetentionDays * 24;
  const { pixelId, accessToken, testEventCode } = settings;
  const url = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${pixelId}/events`;

  const preparedUserData = await prepareUserData(event.user_data);
  const finalEvent: ServerEvent = { ...event, user_data: preparedUserData };
  const payload: CapiPayload = { data: [finalEvent] };
  if (testEventCode) payload.test_event_code = testEventCode;

  const logPayload = {
    eventId: event.event_id,
    eventName: event.event_name,
    requestPayload: JSON.stringify(redactCapiPayloadForLog(payload), null, 2),
    eventTime: event.event_time,
  };

  try {
    const response = await providerFetch(url, {
      method: "POST",
      // The token travels in a header, never the query string, so a proxy,
      // access log or error report never records it.
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(payload),
    }, { timeoutMs: CAPI_TIMEOUT_MS });
    const responseData = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const errorObj = responseData.error as Record<string, unknown> | undefined;
      const errorMessage = String(errorObj?.message || `HTTP Error: ${response.status}`);
      const error = new Error(errorMessage) as CapiSendError;
      error.responsePayload = responseData;
      Object.assign(error, metaRefusal(response.status, errorObj));
      throw error;
    }
    await logCapiEvent(db, {
      ...logPayload,
      status: "success",
      responsePayload: JSON.stringify(responseData, null, 2),
    }, retentionHours, { successLog: options.successLog });
    return { success: true, response: responseData };
  } catch (error: unknown) {
    const capiError = error as CapiSendError;
    const retryable = capiError.retryable ?? true;
    const message = error instanceof Error ? error.message : String(error);
    if (retryable) {
      console.warn("Retryable Meta CAPI delivery failure");
    } else {
      console.warn(capiError.setup ? "Meta CAPI refused the store's settings" : "Meta CAPI refused one event");
    }
    await logCapiEvent(db, {
      ...logPayload,
      status: "failed",
      errorMessage: message,
      responsePayload: capiError.responsePayload
        ? JSON.stringify(capiError.responsePayload, null, 2)
        : "",
    }, retentionHours, { successLog: options.successLog });
    return {
      success: false,
      error: message,
      retryable,
      ...(capiError.setup ? { setup: true } : {}),
    };
  }
}
