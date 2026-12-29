// An app's way out to the internet: `ctx.http`, a file the store fetches for
// it (`ctx.files.create({ from })`) and a buyer's photo it says how to reach
// (the messaging port's `locateMedia`). One set of guards for all three: https,
// a public address, a host the store owner approved, checked again on every
// redirect, and a credential never follows to another origin.
import type { Database } from "@scalius/database/client";
import { MAX_IN_REQUEST_TIMEOUT_MS, ProviderTimeoutError, providerFetch } from "@scalius/core/integrations/provider-fetch";
import { PluginError } from "@scalius/core/modules/plugins";
import { storeLimits } from "@scalius/shared/capacity";
import { checkOutboundUrl, describeOutboundUrlIssue } from "@scalius/shared/outbound-url";
import { isPluginHostAllowed } from "@scalius/shared/plugins/manifest";
import { merchantHostRefusal } from "@scalius/shared/plugins/merchant-hosts";
import { pluginWithinRate, readLiveApproval } from "./authority";
import type { PluginHttpInit } from "./bridge";

const PLUGIN_HTTP_MAX_REDIRECTS = 5;
const PLUGIN_HTTP_MAX_REQUEST_BYTES = 1024 * 1024;
const PLUGIN_HTTP_DEFAULT_TIMEOUT_MS = 10_000;
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
/** Request headers a plugin may not set: the runtime, the platform and the network own them. */
const FORBIDDEN_REQUEST_HEADERS = /^(?:host|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|proxy-.*|cf-.*|x-forwarded-.*|x-real-ip|forwarded|via)$/i;
const CREDENTIAL_HEADERS = /^(?:authorization|cookie|proxy-authorization)$/i;

/** The app a request goes out for, and what its approval lets it reach. */
export interface AppCaller {
  env: Env;
  db(): Database;
  pluginId: string;
  version: string;
  authority: { allowedHosts: readonly string[]; merchantHosts?: boolean };
  /** Its own calls count against its requests a minute; a provider operation is paced by whoever asked for it. */
  paced: boolean;
}

function fail(code: ConstructorParameters<typeof PluginError>[0], message: string): never {
  throw new PluginError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One request of an app: every address on the way is checked, and the answer is the last one's, its body unread.
 */
export async function requestForApp(caller: AppCaller, url: string, init: PluginHttpInit): Promise<Response> {
  const { allowedHosts, merchantHosts } = caller.authority;
  if (allowedHosts.length === 0 && !merchantHosts) fail("http_not_allowed", "This plugin declares no allowedHosts, so it has no network access.");
  let agreed: Promise<readonly string[]> | null = null;
  const agreedHosts = () => (agreed ??= agreedHostsOf(caller));
  if (!isRecord(init)) fail("http_invalid_request", "init is an object with method, headers, body and timeoutMs.");
  let method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
  if (!HTTP_METHODS.has(method)) fail("http_invalid_request", `Unsupported method ${method}.`);
  let headers: Record<string, string> = {};
  if (init.headers !== undefined) {
    if (!isRecord(init.headers)) fail("http_invalid_request", "headers is an object of strings.");
    for (const [name, value] of Object.entries(init.headers)) {
      if (typeof value !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/.test(name) || /[\r\n]/.test(value)) {
        fail("http_invalid_request", `Invalid header ${name}.`);
      }
      if (FORBIDDEN_REQUEST_HEADERS.test(name)) fail("http_invalid_request", `The ${name} header is set by the platform.`);
      headers[name] = value;
    }
  }
  const rawBody: unknown = init.body;
  if (rawBody !== undefined && typeof rawBody !== "string") fail("http_invalid_request", "body is a string.");
  let body = rawBody as string | undefined;
  if (body !== undefined && (method === "GET" || method === "HEAD")) fail("http_invalid_request", `${method} requests have no body.`);
  if (body !== undefined && new TextEncoder().encode(body).byteLength > PLUGIN_HTTP_MAX_REQUEST_BYTES) {
    fail("http_invalid_request", "Request bodies are at most 1 MiB.");
  }
  const rawTimeout: unknown = init.timeoutMs ?? PLUGIN_HTTP_DEFAULT_TIMEOUT_MS;
  if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > MAX_IN_REQUEST_TIMEOUT_MS) {
    fail("http_invalid_request", `timeoutMs is 1 to ${MAX_IN_REQUEST_TIMEOUT_MS}.`);
  }
  const timeoutMs = rawTimeout as number;
  // A provider operation runs only when the platform calls it (a send, a
  // lookup, a booking), paced by the request or background run that needs it, so its
  // calls to its own provider are not the app's to limit: an SMS gateway
  // must keep up with a burst of sign-in codes.
  const perMinute = storeLimits().plugins.callsPerMinute;
  if (caller.paced && !(await pluginWithinRate(caller.env, "http", caller.pluginId, perMinute))) {
    fail("rate_limited", `Over ${perMinute} outbound requests a minute; try again in a minute.`);
  }

  const deadline = Date.now() + timeoutMs;
  let current = url;
  for (let hop = 0; hop <= PLUGIN_HTTP_MAX_REDIRECTS; hop += 1) {
    const target = await checkTarget(caller, current, agreedHosts);
    const remaining = deadline - Date.now();
    if (remaining <= 0) fail("http_timeout", "The request timed out.");
    let response: Response;
    try {
      // The app's run waits for the answer (its wall time ends it anyway), so up to the in-request limit.
      response = await providerFetch(target.href, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
      }, { timeoutMs: remaining, withinRequest: true });
    } catch (error) {
      const timedOut = error instanceof ProviderTimeoutError
        || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
      fail(timedOut ? "http_timeout" : "http_failed", timedOut ? "The request timed out." : `The request to ${target.host} failed.`);
    }
    const location = response.headers.get("Location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => undefined);
      let next: URL;
      try {
        next = new URL(location, target);
      } catch {
        fail("http_failed", "The redirect location is invalid.");
      }
      if (next.origin !== target.origin) {
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADERS.test(name)));
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      current = next.href;
      continue;
    }
    return response;
  }
  fail("http_too_many_redirects", `More than ${PLUGIN_HTTP_MAX_REDIRECTS} redirects.`);
}

/**
 * https, public, an allowed host, and the default port unless the
 * manifest names that exact `host:port`; checked again on every redirect hop.
 * A host the merchant typed is one the store owner agreed to, as it stands
 * in the database now: one taken away ends here, in a run that has begun too.
 */
async function checkTarget(caller: AppCaller, value: string, agreedHosts: () => Promise<readonly string[]>): Promise<URL> {
  const checked = checkOutboundUrl(value);
  if (!checked.ok) fail("http_not_allowed", describeOutboundUrlIssue(checked.issue));
  const { hostname, port } = checked.url;
  const { allowedHosts, merchantHosts } = caller.authority;
  if (!isPluginHostAllowed(hostname, allowedHosts, port) && !(merchantHosts && isPluginHostAllowed(hostname, await agreedHosts(), port))) {
    fail("http_not_allowed", merchantHostRefusal(port ? `${hostname}:${port}` : hostname, merchantHosts === true));
  }
  return checked.url;
}

async function agreedHostsOf(caller: AppCaller): Promise<readonly string[]> {
  const live = await readLiveApproval(caller.db(), caller.pluginId);
  return live?.installation.version === caller.version ? live.installation.merchantHosts.map(({ host }) => host) : [];
}
