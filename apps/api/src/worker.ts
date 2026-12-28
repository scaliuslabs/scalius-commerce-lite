// apps/api/src/worker.ts
// First import: zod 4 gives `.openapi()` only to schemas created after this
// extension runs, and route families load lazily in any order.
import "@hono/zod-openapi";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  ANSWER_CSP,
  applyBaselineSecurityHeaders,
  redirectPlaintextRequest,
} from "@scalius/shared/http-security";
import {
  API_MEDIA_PREFIX,
  createDatabaseMigrationFreezeResponse,
  isDatabaseMigrationFrozen,
} from "@scalius/shared/database-migration-freeze";
import {
  RUNTIME_SECRET_PURPOSES,
  deriveRuntimeSecret,
  describeMissingMasterSecret,
  readMasterSecret,
} from "@scalius/shared/runtime-secrets";
import {
  FRONT_PROXY_SIGNATURE_HEADER,
  applyTrustedFrontProxy,
} from "@scalius/shared/trusted-front-proxy";
import {
  getPublicApiCachePolicy,
} from "./public-cache-policy";
import { publicApiQueryRefusal } from "@scalius/shared/public-api-cache-routes";
import { createPublicPartReader, mayAnswerUnchecked, renderPublicRead } from "./public-read";
import { CheckRefusedError } from "@scalius/shared/cache-frontier-check";
import { cacheFrontierEndpoint, directReadWatch, serveCacheFrontierCheck, serveCacheFrontierDelta } from "./cache-frontier";
import { isStorefrontIncidentEndpoint } from "./plugins/storefront-incident-path";
import { strayScreenCall } from "./plugins/screen-call";
import { isAgentAccessPath } from "./agent-access/paths";
import { fetchRuntimeApiApp } from "./runtime/fetch-runtime-app";
import { composeApiRuntimeEnv, hasMasterSecret } from "./runtime/runtime-env";
import { openStore } from "./runtime/open-store";
import { ENTRY_BODY_BYTES } from "./worker-entry-limits";

export type { AppType } from "./app";
// The plugin bridge entrypoint: sandboxed plugins reach the platform only
// through `ctx.exports.PluginBridge` (plugins/loaders/sandbox.ts). Its methods
// load the bridge lazily, so this export costs no startup work.
export { PluginBridge } from "./plugins/bridge-entrypoint";
// The store's realtime hub (a Durable Object). The
// class imports only the wire contract, so this export costs no startup work.
export { RealtimeHub } from "./realtime/hub";

const PROBE_PATHS = new Set([
  "/api/v1/health",
  "/api/v1/health/",
  "/api/v1/readyz",
  "/api/v1/readyz/",
  "/api/v1/meta",
  "/api/v1/meta/",
]);

function isProbePath(pathname: string): boolean {
  return PROBE_PATHS.has(pathname);
}

function isApiV1Path(pathname: string): boolean {
  return pathname === "/api/v1" || pathname.startsWith("/api/v1/");
}

/**
 * The baseline headers of an API answer: data, never framed, and the data
 * policy unless the answer states its own (an agent handoff page, a
 * printable invoice).
 */
function secureAnswer(request: Request, response: Response): Response {
  return applyBaselineSecurityHeaders(request, response, {
    frameProtection: "deny",
    contentSecurityPolicy: ANSWER_CSP,
  });
}

/**
 * Honours a signed front proxy's forwarded host, proto, and client IP. The
 * signature key is derived from the master secret only when the header is
 * present; unsigned or invalid headers leave the request untouched. The header
 * is removed afterwards so the public cache entrypoint does not re-verify it.
 */
async function resolveFrontProxy(request: Request, env: Env): Promise<Request> {
  if (!request.headers.has(FRONT_PROXY_SIGNATURE_HEADER)) return request;
  const master = readMasterSecret(env);
  const secret = master
    ? await deriveRuntimeSecret(master, RUNTIME_SECRET_PURPOSES.FRONT_PROXY_SECRET)
    : null;
  const resolved = (await applyTrustedFrontProxy(request, secret)).request;
  const stripped = new Request(resolved);
  stripped.headers.delete(FRONT_PROXY_SIGNATURE_HEADER);
  return stripped;
}

/**
 * Without the master secret no session or token auth can be verified.
 * Fail closed for everything except the health and readiness probes, which
 * report the missing secret so operators can see it.
 */
function missingMasterSecretResponse(request: Request): Response {
  const response = Response.json(
    {
      success: false,
      error: describeMissingMasterSecret(),
      code: "runtime_secret_missing",
    },
    { status: 503, headers: { "Cache-Control": "private, no-store" } },
  );
  return secureAnswer(request, response);
}


/**
 * The body of an endpoint answered here, before the route groups (whose
 * middleware bounds every route), read into memory up to `maxBytes`; null
 * when it is larger, so the caller answers 413 without parsing it.
 */
async function boundedEntryRequest(request: Request, maxBytes: number): Promise<Request | null> {
  const { bufferRequestBody, PayloadTooLargeError } = await import("@scalius/shared/request-body-limit");
  try {
    return await bufferRequestBody(request, maxBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return null;
    throw error;
  }
}

function payloadTooLargeResponse(request: Request, maxBytes: number): Response {
  return secureAnswer(request, Response.json(
    { success: false, error: { code: "payload_too_large", message: `This request is too large. Send at most ${maxBytes} bytes.`, details: { maxBytes } } },
    { status: 413, headers: { "Cache-Control": "private, no-store" } },
  ));
}

async function fetchApiApp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const response = await fetchRuntimeApiApp(request, env, ctx);
  return secureAnswer(request, response);
}

export default class ApiWorker extends WorkerEntrypoint<Env> {
  fetch(incoming: Request): Promise<Response> {
    return openStore(this.env, () => this.#serve(incoming));
  }

  // HTTP: Hono handles all requests
  async #serve(incoming: Request): Promise<Response> {
    let request = await resolveFrontProxy(incoming, this.env);
    const redirect = redirectPlaintextRequest(request);
    if (redirect) return redirect;

    const migrationResponse = createDatabaseMigrationFreezeResponse(
      request,
      this.env,
      { allowApiProbes: true },
    );
    if (migrationResponse) {
      return secureAnswer(request, migrationResponse);
    }

    const pathname = new URL(request.url).pathname;
    if (!hasMasterSecret(this.env) && !isProbePath(pathname)) {
      return missingMasterSecretResponse(request);
    }
    // A closed store's photos, for the pages the storefront still shows: from R2, without the settings the database holds.
    if (pathname.startsWith(API_MEDIA_PREFIX) && isDatabaseMigrationFrozen(this.env)) {
      const { serveMediaRoute } = await import("./routes/media-server");
      const media = new URL(request.url);
      media.pathname = pathname.slice(API_MEDIA_PREFIX.length - 1);
      return secureAnswer(request, await serveMediaRoute.fetch(new Request(media, request), this.env, this.ctx));
    }
    const stray = isApiV1Path(pathname) ? strayScreenCall(request, pathname) : null;
    if (stray) return secureAnswer(request, stray);

    // The storefront's change frontier: a quiet store's page hit waits on
    // this call, so it skips the Platform settings, the route families and
    // the middleware chain (one key check, one statement).
    const frontierEndpoint = cacheFrontierEndpoint(request.method, pathname);
    if (frontierEndpoint) {
      const bounded = await boundedEntryRequest(request, ENTRY_BODY_BYTES);
      if (!bounded) return payloadTooLargeResponse(request, ENTRY_BODY_BYTES);
      request = bounded;
      const { getDb } = await import("@scalius/database/client");
      const db = () => getDb(this.env);
      const response = await (frontierEndpoint === "delta"
        ? serveCacheFrontierDelta(request, this.env, db)
        : serveCacheFrontierCheck(request, this.env, db)
      ).catch((error: unknown) => {
        console.error("[CacheFrontier] read failed", error instanceof Error ? error.name : "unknown");
        // Without its clock the database answers and proves nothing: not the 503 of one that is silent.
        return Response.json({ success: false, error: "Cache proof unavailable" }, { status: error instanceof CheckRefusedError ? 409 : 503, headers: { "Cache-Control": "private, no-store" } });
      });
      return secureAnswer(request, response);
    }

    // The storefront's render incidents (an app part a page drew without):
    // internal, frontier-key authenticated, written to the app's log.
    if (isStorefrontIncidentEndpoint(request.method, pathname)) {
      const bounded = await boundedEntryRequest(request, ENTRY_BODY_BYTES);
      if (!bounded) return payloadTooLargeResponse(request, ENTRY_BODY_BYTES);
      request = bounded;
      const [{ getDb }, { serveStorefrontIncidents }] = await Promise.all([
        import("@scalius/database/client"),
        import("./plugins/storefront-incidents"),
      ]);
      const response = await serveStorefrontIncidents(request, this.env, () => getDb(this.env)).catch((error: unknown) => {
        console.error("[StorefrontIncidents] write failed", error instanceof Error ? error.name : "unknown");
        return new Response(null, { status: 503, headers: { "Cache-Control": "private, no-store" } });
      });
      return secureAnswer(request, response);
    }

    if (isAgentAccessPath(pathname)) {
      const env = await composeApiRuntimeEnv(this.env, { requestUrl: request.url });
      const { handleAgentAccessRequest } = await import("./agent-access/runtime");
      const response = await handleAgentAccessRequest(request, env, this.ctx);
      return secureAnswer(request, response);
    }

    // Everything outside /api/v1 is the dashboard: its SPA shell, Better Auth,
    // and API calls below a dashboard base path (src/dashboard/surface.ts).
    if (!isApiV1Path(pathname)) {
      const env = await composeApiRuntimeEnv(this.env, { requestUrl: request.url });
      const { dashboardPermissionsPolicy, routeDashboardRequest } = await import("./dashboard/surface");
      const routed = await routeDashboardRequest(request, env, this.ctx);
      if (routed instanceof Response) {
        // The shell states its own policy; the scanner's document may use the camera.
        return applyBaselineSecurityHeaders(request, routed, {
          frameProtection: "deny",
          permissionsPolicy: dashboardPermissionsPolicy(request, env),
        });
      }
      request = routed;
    }

    // A public cached read takes only the query its route declares: anything
    // else is refused here, before the cache and before any read, so an
    // unknown parameter can neither split a cache key nor force a render.
    const queryRefusal = request.method === "GET" || request.method === "HEAD"
      ? publicApiQueryRefusal(new URL(request.url))
      : null;
    if (queryRefusal) {
      return secureAnswer(request, Response.json(
        { success: false, error: { code: "validation_error", message: queryRefusal } },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      ));
    }

    if (getPublicApiCachePolicy(request)) {
      // Dependency-validated: a Workers Cache hit runs no code, so it could
      // not be validated; direct reads use the batch's reader instead.
      // A hit takes this data center's shared check, at most a second old
      // (`directReadWatch`). Validating needs only the bindings and the Worker
      // version, so the Platform settings are read (and secrets derived) only
      // when a part has to render.
      const requestUrl = request.url;
      let composed: Promise<Env> | undefined;
      const runtimeEnv = () => (composed ??= composeApiRuntimeEnv(this.env, { requestUrl }));
      const { getDb } = await import("@scalius/database/client");
      const cache = typeof caches === "undefined" ? null : caches.default;
      const db = () => getDb(this.env);
      const waitUntil = (promise: Promise<unknown>) => this.ctx.waitUntil(promise);
      const watch = directReadWatch(request, this.env, cache, db, waitUntil);
      const reader = createPublicPartReader({
        env: this.env,
        cache,
        db,
        render: async (part) => renderPublicRead(part, await runtimeEnv(), this.ctx),
        waitUntil,
        direct: watch && { watch, unchecked: mayAnswerUnchecked },
        maxConcurrentRenders: 1,
      });
      // HEAD shares GET's key, so always fill it with a full GET representation.
      // Client validators must not turn a cache fill into a bodyless 304.
      const readHeaders = new Headers(request.headers);
      readHeaders.delete("If-None-Match");
      readHeaders.delete("If-Modified-Since");
      const readRequest = new Request(request, { method: "GET", headers: readHeaders });
      const [result] = await reader.readParts([readRequest]);
      if (result!.status === "rejected") {
        const unavailable = Response.json(
          { success: false, error: { code: "public_read_unavailable", message: "This content is temporarily unavailable. Please try again." } },
          { status: 503, headers: { "Cache-Control": "private, no-store", "Cloudflare-CDN-Cache-Control": "no-store", "CDN-Cache-Control": "no-store", "Retry-After": "30" } },
        );
        return secureAnswer(request, request.method === "HEAD"
          ? new Response(null, { status: unavailable.status, headers: unavailable.headers })
          : unavailable);
      }
      const { response, cache: proof, unchecked } = result!.value;
      const headers = new Headers(response.headers);
      headers.set("X-Cache-Status", unchecked ?? (proof ? proof.status.toUpperCase() : "BYPASS"));
      if (request.method === "HEAD") {
        void response.body?.cancel().catch(() => undefined);
        return new Response(null, { status: response.status, statusText: response.statusText, headers });
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }

    const env = await composeApiRuntimeEnv(this.env, { requestUrl: request.url });
    return fetchApiApp(request, env, this.ctx);
  }

  // Cron (every minute): background drains and the sweep rotation (scheduled/slices.ts).
  async scheduled(controller: ScheduledController): Promise<void> {
    if (isDatabaseMigrationFrozen(this.env) || !hasMasterSecret(this.env)) return;
    await openStore(this.env, async () => {
      const env = await composeApiRuntimeEnv(this.env);
      const { runScheduledMaintenance } = await import("./scheduled-maintenance");
      await runScheduledMaintenance(env, this.ctx, {
        cron: controller.cron,
        scheduledTime: controller.scheduledTime,
      });
    });
  }
}
