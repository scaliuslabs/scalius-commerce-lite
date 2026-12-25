/**
 * The admin's single API transport: the generated `@scalius/api-client` SDK,
 * configured once here, plus `apiData()` which unwraps the `{ success, data }`
 * envelope and turns failures into `AdminApiResponseError`.
 *
 *   const category = await apiData(getApiV1AdminCategoriesById({ path: { id } }));
 *
 * The dashboard is a static app served by the API Worker on the dashboard
 * hostname, so every call is a same-origin `fetch` to
 * `<dashboard base>/api/v1/*` carrying the session cookie. `vite dev` proxies
 * the same paths to the local API Worker, so dev and production see one shape.
 */
import { client as apiClient } from "@scalius/api-client/client";

import { getLocale } from "~/i18n";
import { AdminApiResponseError } from "./admin-api-error";
import { adminApiReadSignal } from "./admin-api-timeout";
import { noticeAdminUnauthorized } from "./admin-session-lost";
import { withDashboardBasePath } from "./dashboard-base-path";
import { noteStoreCommitSeq } from "./store-commit-seq";

/**
 * Re-sends the SDK's built Request on the dashboard path. The body is copied
 * as bytes, never as text: a ZIP or any other binary body (`apps.upload`)
 * must arrive byte-identical, and a UTF-8 round trip rewrites every invalid
 * sequence as U+FFFD.
 */
export async function fetchAdminApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const bytes = request.method === "GET" || request.method === "HEAD"
    ? null
    : await request.arrayBuffer();
  // The reader's language: the API answers an app's own messages in it (never cached: every dashboard answer is `no-store`).
  request.headers.set("Accept-Language", getLocale());
  const send = (headers: Headers) => fetch(withDashboardBasePath(url.pathname) + url.search, {
    method: request.method,
    headers,
    body: bytes && bytes.byteLength > 0 ? bytes : undefined,
    credentials: "same-origin",
    cache: "no-store",
    signal: adminApiReadSignal(request.method, request.signal),
  });
  // A create without a key of its own gets one here, so a repeat after a lost answer never makes a second record.
  // Its code comes with the first POST (warmed after the first paint); without it nothing is sent.
  const creates = request.method === "POST" && !request.headers.has("Idempotency-Key") ? await import("./create-attempts") : null;
  const response = creates?.isCreatePath(url.pathname)
    ? await creates.sendCreate(url.pathname, new TextDecoder().decode(bytes ?? undefined), (key) => {
        const headers = new Headers(request.headers);
        headers.set("Idempotency-Key", key);
        return send(headers);
      })
    : await send(request.headers);
  // Signed out while the shell was open: leave it rather than show "Couldn't load" everywhere.
  if (response.status === 401) void noticeAdminUnauthorized();
  noteStoreCommitSeq(response.headers);
  return response;
}

// The origin is a placeholder: only path + query are used.
apiClient.setConfig({
  baseUrl: "https://admin-api.invalid",
  // The API answers JSON envelopes; do not guess from Content-Type.
  parseAs: "json",
  // hey-api always calls `fetch(request)` with a built Request.
  fetch: fetchAdminApi as typeof fetch,
});

export { apiClient };

interface ApiErrorBody {
  error?: { code?: string; message?: string; details?: unknown } | string;
}

function toAdminApiError(error: unknown, status: number): AdminApiResponseError {
  const body = (error && typeof error === "object" ? error : {}) as ApiErrorBody;
  const detail = body.error;
  if (typeof detail === "string") return new AdminApiResponseError(detail, status);
  return new AdminApiResponseError(
    detail?.message ?? `API error: ${status}`,
    status,
    detail?.code,
    detail?.details,
  );
}

/** The payload inside the API's `{ success, data }` envelope. */
export type ApiEnvelopeData<T> = T extends { data: infer D }
  ? D
  : T extends { success: unknown }
    ? Omit<T, "success">
    : T;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SdkFunction = (...args: any[]) => Promise<{ data?: unknown }>;

/** Unwrapped success payload of a generated SDK function. */
export type ApiResult<F extends SdkFunction> = ApiEnvelopeData<
  NonNullable<Awaited<ReturnType<F>>["data"]>
>;

/** Request body of a generated SDK function. */
export type ApiBody<F extends SdkFunction> = NonNullable<
  NonNullable<Parameters<F>[0]>["body"]
>;

/** Query parameters of a generated SDK function. */
export type ApiQuery<F extends SdkFunction> = NonNullable<
  NonNullable<Parameters<F>[0]>["query"]
>;

/**
 * Contract gap: `openapi-contract.ts` turns nullable timestamp unions into
 * `unknown`. The API sends `string | number | null` for these keys.
 */
export type WithTimestamps<T, K extends keyof T> = Omit<T, K> & {
  [P in K]: string | number | null;
};

/**
 * Await a generated SDK call and return the envelope payload. Throws
 * `AdminApiResponseError` (status, code, details preserved) for API failures
 * and rethrows transport errors such as the read timeout unchanged.
 */
export async function apiData<T>(
  call: Promise<{ data?: T; error?: unknown; response?: Response }>,
): Promise<ApiEnvelopeData<NonNullable<T>>> {
  const { data, error, response } = await call;
  if (error !== undefined) {
    if (error instanceof Error) throw error;
    throw toAdminApiError(error, response?.status ?? 500);
  }
  if (response?.status === 204) return undefined as ApiEnvelopeData<NonNullable<T>>;
  const body = data as { success?: boolean; data?: unknown } | undefined;
  if (body?.success === false) throw toAdminApiError(body, response?.status ?? 500);
  if (body && typeof body === "object" && body.data !== undefined) {
    return body.data as ApiEnvelopeData<NonNullable<T>>;
  }
  const { success: _success, ...rest } = (body ?? {}) as Record<string, unknown>;
  return rest as ApiEnvelopeData<NonNullable<T>>;
}

