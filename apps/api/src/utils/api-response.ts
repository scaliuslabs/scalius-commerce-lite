import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { databaseError, isDatabaseError, NUL_CHARACTER, savedNothing } from "@scalius/database/errors";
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

/** What an error may answer; one with any other status is a fault of ours. */
const ERROR_STATUSES = [400, 401, 403, 404, 405, 409, 410, 413, 415, 422, 428, 429, 500, 503, 507] as const;
type ErrorStatusCode = (typeof ERROR_STATUSES)[number];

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

const toErrorStatusCode = (status: number): ErrorStatusCode => ERROR_STATUSES.find((allowed) => allowed === status) ?? 500;

/**
 * A database that is busy or cannot be reached, as the caller's answer.
 *
 * A write that still lost its write-conflict retries (any provider) is
 * contention, not a fault: every such write is a whole transaction that left
 * nothing behind, so the caller may send it again. The same holds when the
 * database never started, and for any read. A write whose answer got lost may
 * have been saved, and so was an earlier write of the same request (`wrote`),
 * whatever this statement did: "try again" could save it twice, so it says
 * what to check.
 */
function databaseAnswer(err: unknown, method: string | undefined, wrote: boolean): AppError | null {
  const found = databaseError(err);
  if (found?.kind !== "write_conflict" && found?.kind !== "unavailable") return null;
  if (method === "GET" || method === "HEAD" || (!wrote && savedNothing(found))) {
    return new ServiceUnavailableError("The store is busy. Try again in a moment.");
  }
  return new AppError(500, "internal_error", "The store could not confirm this change. Check whether it was saved before you send it again.");
}

/**
 * `method`: the request's, so a read whose connection broke is told to try again. Without it the request
 * counts as a write. `wrote`: whether the request saved something before this error (`requestWrote`).
 */
export function errorResponseFromError(err: unknown, method?: string, wrote = false): {
  body: ApiErrorResponse;
  status: ErrorStatusCode;
} {
  err = databaseAnswer(err, method, wrote) ?? err;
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
  request?: { method?: string; wrote?: boolean; path?: string; requestId?: string; cfRay?: string },
): void {
  if (isDatabaseError(err, "check", [NUL_CHARACTER])) return;
  const database = databaseError(err);
  const answer = databaseAnswer(err, request?.method, request?.wrote ?? false);
  err = answer ?? err;
  if (err instanceof AppError) {
    if (err.status < 500) return;

    const metadata = {
      status: err.status,
      code: err.code,
      message: err.message,
      // What the database said (never a bound value, errors.ts): the answer above is the same for every cause.
      ...(answer && database ? { database: `${database.kind}: ${database.code ?? database.message.slice(0, 160)}` } : {}),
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
