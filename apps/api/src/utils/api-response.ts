import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { isDatabaseError, NUL_CHARACTER } from "@scalius/database/errors";
import { AppError, ServiceUnavailableError, ValidationError } from "./api-error";
import { logOpsEvent } from "./ops-log";

/** Standard error response shape */
export interface ApiErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

type ErrorStatusCode = 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 422 | 428 | 429 | 500 | 503;

const INTERNAL_ERROR_MESSAGE = "Internal Server Error";
export const NUL_MESSAGE = "This text has a character that can't be saved (NUL). Remove it and send it again.";

function safeUnexpectedErrorMetadata(err: unknown): {
  errorName: string;
  infrastructureCode?: string;
  upstreamStatus?: number;
} {
  if (!(err instanceof Error)) return { errorName: typeof err };

  const candidate = err as Error & { code?: unknown };
  const infrastructureCode =
    typeof candidate.code === "string" &&
    /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate.code)
      ? candidate.code
      : undefined;
  const upstreamStatusMatch = candidate.message.match(
    /^HTTP error! status: ([45][0-9]{2})$/i,
  );
  const upstreamStatus = upstreamStatusMatch
    ? Number(upstreamStatusMatch[1])
    : undefined;

  return {
    errorName: candidate.name,
    infrastructureCode,
    upstreamStatus,
  };
}

function toErrorStatusCode(status: number): ErrorStatusCode {
  const allowedStatuses: ErrorStatusCode[] = [
    400,
    401,
    403,
    404,
    405,
    409,
    413,
    415,
    422,
    428,
    429,
    500,
    503,
  ];

  return allowedStatuses.includes(status as ErrorStatusCode)
    ? (status as ErrorStatusCode)
    : 500;
}

const busy = () => new ServiceUnavailableError("The store is busy. Try again in a moment.");

export function errorResponseFromError(err: unknown): {
  body: ApiErrorResponse;
  status: ErrorStatusCode;
} {
  // A write that still lost its write-conflict retries (any provider) is
  // contention, not a fault: every such write is a whole transaction that
  // left nothing behind, so the caller may send it again (checkout is
  // idempotent by its request id).
  if (isDatabaseError(err, "write_conflict")) err = busy();
  // A text no provider stores, from a form, an import or an app: the caller's to fix.
  if (isDatabaseError(err, "check", [NUL_CHARACTER])) err = new ValidationError(NUL_MESSAGE);
  if (err instanceof AppError) {
    return {
      body: {
        success: false,
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
        },
      },
      status: toErrorStatusCode(err.status),
    };
  }
  // Hono's own request refusals (malformed JSON, a content type the route
  // does not take) are the caller's to fix, not a platform failure.
  if (err instanceof HTTPException && err.status >= 400 && err.status < 500) {
    const unsupported = err.status === 415;
    return {
      body: {
        success: false,
        error: {
          code: unsupported ? "unsupported_media_type" : "invalid_request",
          message: unsupported ? "This operation does not take that Content-Type." : err.message || "The request is malformed.",
        },
      },
      status: toErrorStatusCode(err.status),
    };
  }

  return {
    body: {
      success: false,
      error: {
        code: "internal_error",
        message: INTERNAL_ERROR_MESSAGE,
      },
    },
    status: 500,
  };
}

export function logApiError(
  err: unknown,
  request?: { method?: string; path?: string; requestId?: string; cfRay?: string },
): void {
  if (isDatabaseError(err, "write_conflict")) err = busy();
  if (isDatabaseError(err, "check", [NUL_CHARACTER])) return;
  if (err instanceof AppError) {
    if (err.status < 500) return;

    const metadata = {
      status: err.status,
      code: err.code,
      message: err.message,
      method: request?.method,
      path: request?.path,
      requestId: request?.requestId,
      cfRay: request?.cfRay,
    };
    if (err.status === 503) {
      logOpsEvent("warn", "api.error", metadata);
      return;
    }
    logOpsEvent("error", "api.error", metadata);
    return;
  }
  if (err instanceof HTTPException && err.status >= 400 && err.status < 500) return;

  logOpsEvent("error", "api.error", {
    status: 500,
    code: "internal_error",
    message: "Unexpected API error",
    method: request?.method,
    path: request?.path,
    requestId: request?.requestId,
    cfRay: request?.cfRay,
    ...safeUnexpectedErrorMetadata(err),
  });
}

/**
 * Return a standard success response: { success: true, data: T }
 *
 * For paginated responses, wrap items in a named field:
 *   ok(c, { products: items, pagination })
 * NOT as a bare array — the admin proxy unwrapper cannot flatten arrays.
 */
export function ok<T>(c: Context, data: T) {
  return c.json({ success: true as const, data }, 200);
}

/** Return a standard created response (201) */
export function created<T>(c: Context, data: T) {
  return c.json({ success: true as const, data }, 201);
}

/** Return a 204 No Content response */
export function noContent(c: Context) {
  return c.body(null, 204);
}
