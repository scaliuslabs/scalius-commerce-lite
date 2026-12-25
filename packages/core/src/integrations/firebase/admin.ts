import { randomInteger } from "@scalius/shared/random";
import { bytesToBase64Url, textToBase64Url } from "@scalius/shared/base64url";
// src/lib/firebase/admin.ts
// FCM REST API implementation for Cloudflare Workers
// Replaces firebase-admin SDK with direct HTTP calls

import { ProviderError } from "@scalius/shared/plugins/providers";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "../provider-fetch";
import { safeProviderText } from "../provider-text";

/**
 * One FCM send attempt's deadline, and the longest wait between attempts:
 * three attempts and two waits end inside the after-response window (about
 * 30 s) whatever `Retry-After` asks; a longer quota wait is answered as a
 * quota error and the notification is retried later.
 */
const FCM_ATTEMPT_TIMEOUT_MS = 6_000;
const FCM_MAX_RETRY_DELAY_MS = 5_000;

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Parallel FCM sends per multicast. Fixed; not merchant- or env-tunable. */
export const FCM_SEND_CONCURRENCY = 8;
/** Per-instance reuse of the OAuth access token (Google issues it for an hour). */
const FCM_ACCESS_TOKEN_REUSE_SECONDS = 3300;

async function createJWT(serviceAccount: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };

  const header = {
    alg: "RS256",
    typ: "JWT",
  };

  const encodedHeader = textToBase64Url(JSON.stringify(header));
  const encodedPayload = textToBase64Url(JSON.stringify(payload));
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;

  const privateKeyPem = serviceAccount.private_key;
  let cryptoKey;
  try {
    const privateKeyBuffer = pemToArrayBuffer(privateKeyPem);
    cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      privateKeyBuffer,
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
      },
      false,
      ["sign"],
    );
  } catch (error: unknown) {
    console.error("Failed to import private key:", error);
    throw unusableAccount("The private key of the Firebase service account cannot be used.");
  }

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(unsignedToken),
  );

  return `${unsignedToken}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const pemContents = pem
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");

  try {
    const binaryString = atob(pemContents);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes.buffer;
  } catch (e: unknown) {
    console.error("Failed to decode base64 PEM key:", e);
    throw unusableAccount("The private key of the Firebase service account is not a PEM key.");
  }
}

/** The saved service account cannot send, whatever the push. */
function unusableAccount(message: string): ProviderError {
  return new ProviderError("misconfigured", message, { code: "fcm_service_account" });
}

/** Runs before any push: a failure here means none went. */
async function getAccessToken(serviceAccount: ServiceAccount): Promise<string> {
  const jwt = await createJWT(serviceAccount);
  const response = await providerFetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  }, { timeoutMs: PROVIDER_TIMEOUT_MS }).catch(() => {
    throw new ProviderError("retryable", "Google did not answer the sign-in of the Firebase service account.", { code: "fcm_sign_in" });
  });

  if (!response.ok) {
    // `invalid_grant`, `invalid_client`: a refused account. Google names it in `error`, never with the key.
    const error = (await response.json().catch(() => null) as { error?: unknown } | null)?.error;
    const words = typeof error === "string" ? ` (${safeProviderText(error)})` : "";
    if (response.status === 429 || response.status >= 500) {
      throw new ProviderError("retryable", `Google answered HTTP ${response.status} to the sign-in of the Firebase service account${words}.`, { code: "fcm_sign_in" });
    }
    throw unusableAccount(`Google refused the Firebase service account${words}.`);
  }

  const tokenData: { access_token: string } = await response.json();
  return tokenData.access_token;
}

interface FCMMessage {
  notification?: { title?: string; body?: string; image?: string };
  data?: { [key: string]: string };
  webpush?: {
    fcmOptions?: { link?: string };
    notification?: { badge?: string };
    headers?: { Topic: string };
  };
  android?: { collapse_key: string };
  apns?: { headers: { "apns-collapse-id": string } };
  token: string;
}

interface FCMResponse {
  name?: string;
  /** `errorCode` is the `FcmError` detail (QUOTA_EXCEEDED, UNREGISTERED, UNAVAILABLE...). */
  error?: { code: number; message: string; status: string; errorCode?: string };
}

// Type definitions for FCM API responses
interface FCMSuccessResponse {
  name: string;
}

/**
 * Reads FCM's error body: `{ error: { code, message, status, details: [{ "@type":
 * ".../google.firebase.fcm.v1.FcmError", errorCode }] } }`. A body that is not JSON
 * (a gateway page) keeps only the HTTP status.
 */
async function readFcmError(response: Response): Promise<NonNullable<FCMResponse["error"]>> {
  let error: { message?: unknown; status?: unknown; details?: unknown } | undefined;
  try {
    const parsed = JSON.parse(await response.text()) as { error?: typeof error };
    error = parsed.error && typeof parsed.error === "object" ? parsed.error : undefined;
  } catch {
    error = undefined;
  }
  const detail = Array.isArray(error?.details)
    ? (error.details as Array<{ errorCode?: unknown } | null>).find((entry) => typeof entry?.errorCode === "string")
    : undefined;
  return {
    code: response.status,
    message: typeof error?.message === "string" && error.message ? error.message : "Unknown FCM error",
    status: typeof error?.status === "string" && error.status ? error.status : "UNKNOWN",
    ...(typeof detail?.errorCode === "string" ? { errorCode: detail.errorCode } : {}),
  };
}

async function sendFCMMessage(
  accessToken: string,
  projectId: string,
  message: FCMMessage,
): Promise<FCMResponse> {
  const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
  const options = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ message }),
  };

  const MAX_RETRIES = 3;
  let attempt = 0;

  while (attempt < MAX_RETRIES) {
    attempt++;
    const response = await providerFetch(url, options, { timeoutMs: FCM_ATTEMPT_TIMEOUT_MS });
    // FCM takes no idempotency key: only a quota rejection (429) and a 503
    // ("not processed") prove nothing was sent. Any other server error or a
    // lost answer may follow a delivered message, so it is answered at once and
    // never sent again. A message carrying a collapse key also replaces a
    // still-queued first copy.
    const isRetryable = response.status === 429 || response.status === 503;

    if (response.ok) {
      const responseData = (await response.json()) as FCMSuccessResponse;
      return responseData;
    }

    if (isRetryable && attempt < MAX_RETRIES) {
      const retryAfter = response.headers.get("Retry-After");
      let delay = 2 ** attempt * 1000 + randomJitterMs(1000);
      const retryAfterSeconds = retryAfter ? parseInt(retryAfter, 10) : Number.NaN;
      if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
        delay = retryAfterSeconds * 1000;
      }
      if (delay > FCM_MAX_RETRY_DELAY_MS) {
        // The quota wait outlasts this invocation: answer it now, retry the notification later.
        return { error: { code: response.status, message: "FCM asked for a longer wait than this send has.", status: "QUOTA_EXCEEDED" } };
      }
      console.warn(
        `FCM API returned retryable status ${response.status}. Retrying in ${delay}ms... (Attempt ${attempt}/${MAX_RETRIES})`,
      );
      await sleep(delay);
      continue;
    }

    return { error: await readFcmError(response) };
  }

  return {
    error: {
      code: 429,
      message: "Exceeded max retries for FCM request.",
      status: "QUOTA_EXCEEDED",
    },
  };
}

function randomJitterMs(maxMs: number): number {
  if (maxMs <= 0) {
    return 0;
  }

  const runtimeCrypto = crypto;
  if (!runtimeCrypto?.getRandomValues) {
    return 0;
  }

  return randomInteger(maxMs);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await mapper(items[currentIndex] as T, currentIndex);
      }
    }),
  );

  return results;
}

/**
 * Parses the service account JSON read from the encrypted `firebase` settings
 * row. The dashboard is the only source; there is no environment fallback.
 */
function initializeFCMService(serviceAccountJson?: string) {
  if (!serviceAccountJson || !serviceAccountJson.trim()) {
    throw unusableAccount("The saved Firebase service account cannot be read. Save it again in the notification settings.");
  }

  // Tolerate a pasted value wrapped in quotes.
  let jsonStr = serviceAccountJson.trim();
  if (jsonStr.startsWith('"') && jsonStr.endsWith('"')) {
    jsonStr = jsonStr.slice(1, -1);
  }

  let serviceAccount: Partial<ServiceAccount>;
  try {
    serviceAccount = JSON.parse(jsonStr) as Partial<ServiceAccount>;
  } catch {
    try {
      // A pasted key whose newlines are literal instead of escaped.
      serviceAccount = JSON.parse(jsonStr.replace(/\n/g, "\\n")) as Partial<ServiceAccount>;
    } catch {
      throw unusableAccount("The saved Firebase service account is not JSON.");
    }
  }
  if (!serviceAccount?.private_key || !serviceAccount.client_email || !serviceAccount.project_id) {
    throw unusableAccount("The saved Firebase service account lacks a required field.");
  }
  return { serviceAccount: serviceAccount as ServiceAccount, projectId: serviceAccount.project_id };
}

export class FCMMessagingService {
  private serviceAccount: ServiceAccount;
  private projectId: string;
  private accessTokenCache: { token: string; expiresAt: number } | null = null;

  constructor(_environment: Record<string, unknown>, serviceAccountJson?: string) {
    const { serviceAccount, projectId } = initializeFCMService(serviceAccountJson);
    this.serviceAccount = serviceAccount;
    this.projectId = projectId;
  }

  private async ensureValidAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.accessTokenCache && this.accessTokenCache.expiresAt > now) {
      return this.accessTokenCache.token;
    }

    const newAccessToken = await getAccessToken(this.serviceAccount);
    this.rememberAccessToken(newAccessToken);
    return newAccessToken;
  }

  private rememberAccessToken(accessToken: string): void {
    this.accessTokenCache = {
      token: accessToken,
      expiresAt: Date.now() + FCM_ACCESS_TOKEN_REUSE_SECONDS * 1000,
    };
  }

  async sendEachForMulticast(payload: {
    notification?: { title?: string; body?: string; image?: string };
    data?: { [key: string]: string };
    webpush?: {
      fcmOptions?: { link?: string };
      notification?: { badge?: string };
    };
    tokens: string[];
    /** One key per push event (`pushCollapseKey`): a repeat replaces a queued first copy. */
    collapseKey?: string;
  }): Promise<FcmAnswer[]> {
    const accessToken = await this.ensureValidAccessToken();
    return mapWithConcurrency(
      payload.tokens,
      FCM_SEND_CONCURRENCY,
      async (token): Promise<FcmAnswer> => {
        try {
          const message: FCMMessage = {
            token,
            notification: payload.notification,
            data: payload.data,
            ...(payload.collapseKey
              ? {
                android: { collapse_key: payload.collapseKey },
                apns: { headers: { "apns-collapse-id": payload.collapseKey } },
              }
              : {}),
            ...(payload.webpush || payload.collapseKey
              ? { webpush: { ...payload.webpush, ...(payload.collapseKey ? { headers: { Topic: payload.collapseKey } } : {}) } }
              : {}),
          };
          const response = await sendFCMMessage(
            accessToken,
            this.projectId,
            message,
          );

          return response.error ? { error: fcmFailure(response.error) } : { messageId: response.name };
        } catch {
          // A lost answer: FCM takes no idempotency key, so the push is never sent again.
          return { error: new ProviderError("retryable", "FCM did not answer.", { code: "fcm_not_confirmed", uncertain: true }) };
        }
      },
    );
  }
}

/** What FCM said of one device's push: taken, or why not. */
export type FcmAnswer = { messageId?: string; error?: undefined } | { error: ProviderError };

/** The code of a refusal that says the device is gone: its token is of no more use. */
export const FCM_DEVICE_GONE = "fcm_device_gone";

/**
 * One refusal by its `FcmError` detail, else its status, else its HTTP code
 * (firebase.google.com/docs/reference/fcm/rest/v1/ErrorCode). Only a quota
 * rejection and a 503 are documented as not processed; any other server error
 * may follow a delivered push.
 */
function fcmFailure(error: NonNullable<FCMResponse["error"]>): ProviderError {
  const names = [error.errorCode, error.status];
  const is = (...wanted: string[]) => names.some((name) => name !== undefined && wanted.includes(name));
  const words = safeProviderText(error.message) ?? "no reason given";
  const fail = (category: "declined" | "misconfigured" | "retryable", code: string, uncertain = false) =>
    new ProviderError(category, `FCM: ${words}`, { code, uncertain });
  if (is("UNREGISTERED", "NOT_FOUND")) return fail("declined", FCM_DEVICE_GONE);
  // FCM names a malformed token only in its words.
  if (is("INVALID_ARGUMENT")) return fail("declined", /registration token/i.test(words) ? FCM_DEVICE_GONE : "fcm_invalid_argument");
  if (is("QUOTA_EXCEEDED", "RESOURCE_EXHAUSTED") || error.code === 429) return fail("retryable", "fcm_quota");
  if (error.code === 503) return fail("retryable", "fcm_unavailable");
  if (is("SENDER_ID_MISMATCH", "THIRD_PARTY_AUTH_ERROR", "PERMISSION_DENIED", "UNAUTHENTICATED") || error.code === 401 || error.code === 403) {
    return fail("misconfigured", "fcm_account_refused");
  }
  return error.code >= 500 ? fail("retryable", "fcm_not_confirmed", true) : fail("declined", "fcm_refused");
}

export function getFirebaseAdminMessaging(
  environment: Record<string, unknown>,
  serviceAccountJson?: string,
): FCMMessagingService {
  // The service retains its environment and access-token lookup state. Create
  // it per request.
  return new FCMMessagingService(environment, serviceAccountJson);
}
