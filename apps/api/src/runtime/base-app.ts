import { OpenAPIHono } from "@hono/zod-openapi";
import { getDb } from "@scalius/database/client";
import { withPublicMediaUrl } from "@scalius/core/integrations/storage";
import { getCorsOriginContext } from "@scalius/shared/cors-helper";
import { HSTS_VALUE, frameOptionsOf } from "@scalius/shared/http-security";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { errorResponseFromError, logApiError } from "../utils/api-response";
import { countingWrites, requestWrote } from "../utils/request-writes";
import { MethodNotAllowedError, NotFoundError, RateLimitError } from "../utils/api-error";
import { requestValidationErrorMiddleware } from "../utils/request-validation-error";
import { withTrackedPlatformEnv } from "./runtime-env";
import { API_NOT_FOUND_MESSAGE } from "./not-found";
import { classifyRouteGroup, ROUTE_GROUP_FAMILIES } from "./route-table";
import { getBearerToken, parseAgentCredential } from "../agent-access/pat";
import { getOperationDispatchPrincipal } from "../agent-access/dispatch-context";
import { withStoreTimeZone } from "@scalius/core/utils/store-time-zone";
import { eventDispatchMiddleware, READ_METHODS } from "../middleware/event-dispatch";
import { recommendationQueueMiddleware } from "../middleware/recommendation-queue";
import {
  getRequestCorrelation,
  requestCorrelationMiddleware,
} from "../utils/http-correlation";

function getR2PublicUrl(env: Env, requestUrl: string): string {
  const configured = ((env.R2_PUBLIC_URL as string | undefined) || "").trim();

  try {
    const url = new URL(requestUrl);
    if (
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]"
    ) {
      return `${url.origin}/api/v1/media`;
    }
  } catch {
    // Fall through to the configured public media origin.
  }

  return configured;
}

/**
 * Whether the store's own pages draw this answer: a public read or a buyer's
 * own request, unless an agent or an app asks. Only there does a photo's
 * address say its ground (`withPublicMediaUrl`); the dashboard's API, agents
 * and apps get addresses without the mark.
 */
function isForStorePages(request: Request, env: Env): boolean {
  const group = classifyRouteGroup(new URL(request.url).pathname);
  return group !== null && ROUTE_GROUP_FAMILIES[group] === "public"
    && getOperationDispatchPrincipal(env) === null
    && !parseAgentCredential(getBearerToken(request.headers.get("Authorization")) ?? "");
}

const ROUTED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/**
 * The methods with a handler of their own at this path. A route registered for
 * every method (middleware, `app.all`) matches any method name, so it is what
 * a method no route uses matches, and is left out.
 */
export function routedMethods(app: Hono<{ Bindings: Env }>, path: string): string[] {
  const routesOf = (method: string) => new Set(app.router.match(method, path)[0].map(([[, route]]) => route));
  const anyMethod = routesOf("SCALIUS-NO-METHOD");
  return ROUTED_METHODS.filter((method) => [...routesOf(method)].some((route) => !anyMethod.has(route)));
}

/**
 * Creates the small common HTTP shell shared by every lazy route family.
 * Route modules stay outside this graph so a request initializes only the
 * commerce surface it actually uses.
 */
function configureApiApp(app: Hono<{ Bindings: Env }>): void {
  app.onError((error, c) => {
    const correlation = getRequestCorrelation(c);
    const wrote = requestWrote(c);
    logApiError(error, {
      method: c.req.method,
      wrote,
      path: new URL(c.req.url).pathname,
      requestId: correlation.requestId,
      cfRay: correlation.cfRay,
    });

    const { body, status } = errorResponseFromError(error, c.req.method, wrote);
    if (error instanceof RateLimitError) c.header("Retry-After", String(error.retryAfterSeconds));
    if (error instanceof MethodNotAllowedError) c.header("Allow", error.allow.join(", "));
    return c.json(body, status);
  });

  // No handler answered: 405 with Allow when the path has handlers for other
  // methods only, else 404 (a handler that answers `c.notFound()` ends here
  // too: its method is routed). Every route family shares this one answer.
  app.notFound((c) => {
    const allow = routedMethods(app, c.req.path);
    const wrongMethod = allow.length > 0 && !allow.includes(c.req.method === "HEAD" ? "GET" : c.req.method);
    const error = wrongMethod
      ? new MethodNotAllowedError(allow)
      : new NotFoundError(API_NOT_FOUND_MESSAGE);
    const { body, status } = errorResponseFromError(error);
    if (wrongMethod) c.header("Allow", allow.join(", "));
    return c.json(body, status);
  });

  app.use("*", requestCorrelationMiddleware);

  app.use("*", async (c, next) => {
    const db = getDb(c.env);
    c.set("db", db);
    const ground = isForStorePages(c.req.raw, c.env);
    // A public render inside a dependency scope reads the platform origins
    // (media URL, store URL, CORS) from the tracked settings row, never the
    // per-colo mirror composed at Worker entry. Outside a scope nothing changes.
    c.env = await withTrackedPlatformEnv(c.env as Env, db, c.req.url);
    // The store's time zone (Platform settings) for deep merchant-calendar
    // reads such as a segment's date filter inside checkout pricing.
    await withStoreTimeZone(
      c.env.PLATFORM_CONFIG?.timeZone,
      () => withPublicMediaUrl(getR2PublicUrl(c.env, c.req.url), () => next(), { ground }),
    );
  });

  // A mutating request that wrote an evented table dispatches its outbox rows
  // after the response.
  app.use("*", eventDispatchMiddleware);
  // A read that found a product without stored recommendations queues it.
  app.use("*", recommendationQueueMiddleware);

  app.use("*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (origin && c.req.method === "OPTIONS") {
      console.log(`[CORS] Preflight request from origin: ${origin}`);
    }
    await next();
  });

  app.use("*", async (c, next) => {
    const corsMiddleware = cors({
      origin: await getCorsOriginContext(c),
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "X-API-Token",
        "Accept",
        "X-Request-Id",
        "Idempotency-Key",
      ],
      exposeHeaders: ["Content-Type", "Cache-Control", "X-Request-Id", "Idempotent-Replayed"],
      credentials: true,
    });
    return corsMiddleware(c, next);
  });

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", frameOptionsOf(c.res.headers));
    // Default only: routes such as agent continuations set a stricter policy.
    if (!c.res.headers.has("Referrer-Policy")) {
      c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    }
    c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (!c.req.url.includes("localhost")) {
      c.header("Strict-Transport-Security", HSTS_VALUE);
    }
  });

  app.use("*", async (c, next) => {
    const baseUrl = (
      c.env.PUBLIC_API_BASE_URL || new URL(c.req.url).origin
    ).trim();
    c.header("X-Proxy-Base-URL", `${baseUrl}/api/v1`);
    await next();
  });

  // Innermost: a route's raw request-schema refusal becomes the ErrorResponse
  // (validation_error, the field and what it expects) before the headers above.
  app.use("*", requestValidationErrorMiddleware);
  app.use("*", (c, next) => READ_METHODS.has(c.req.method) ? next() : countingWrites(c, next).run());
}

/**
 * Runtime families intentionally use plain Hono. Their OpenAPIHono child
 * routers keep request validation, while the parent avoids rebuilding the
 * full OpenAPI registry during every cold start.
 */
export function createRuntimeApiApp() {
  const app = new Hono<{ Bindings: Env }>().basePath("/api/v1");
  configureApiApp(app);
  return app;
}

/** The full registry-bearing app is retained only for contract generation. */
export function createContractApiApp() {
  const app = new OpenAPIHono<{ Bindings: Env }>().basePath("/api/v1");
  configureApiApp(app);
  return app;
}
