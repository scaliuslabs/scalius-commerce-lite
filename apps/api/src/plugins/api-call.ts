// `ctx.api.call(operation, input)`: a plugin's `/api/v1` operation call,
// dispatched in-process exactly as an agent's (agent-access/dispatch.ts) but
// as the plugin principal. The result is the route's own response, unwrapped
// from the `{ success, data }` envelope; refusals are results, not throws, and
// carry `details` only for a code that declares them (APP_ERROR_CODES).
// An app names an operation by its app name (`orders.get`, app-operations.ts),
// never by the dashboard's operation id (`dashboard.resources.orders.get`).
// Every app reaches the stable app API only (`x-scalius-agent.stability`);
// anything else refuses with `api_operation_not_stable`. The answer carries
// only what the operation's output schema declares, and buyer contact fields
// the grant does not reveal read null (protected-response.ts, H5). The input's
// `idempotencyKey` is sent as the Idempotency-Key header: the one retry key
// every stable mutation takes.

import type { Database } from "@scalius/database/client";
import { appResourceOwners, type AppOwnedResourceType } from "@scalius/database/schema";
import type { PluginApiCallInput, PluginApiResult } from "@scalius/plugin-sdk";
import {
  AgentDispatchError,
  dispatchOperationAs,
  type AgentInputPrimitive,
  type AgentOperationInput,
  type OperationDispatchAuthority,
} from "../agent-access/dispatch";
import { writeAgentAuditEvent } from "../agent-access/audit";
import type { PluginPrincipal } from "../agent-access/types";
import { authorizePluginOperation, lentRightsMetadata, pluginWithinRate, principalForOperation, resolvePluginPrincipal } from "./authority";
import { projectOperationResponse } from "./protected-response";
import { MAX_PROJECTION_DEPTH, SchemaProjectionDepthError } from "@scalius/shared/schema-projection";
import { IDEMPOTENCY_KEY_PATTERN } from "../routes/admin/idempotency";
import { appOperationName, resolveAppOperation } from "./app-operations";
import { APP_ERROR_CODES, isAppErrorCode, type AppErrorCode } from "@scalius/shared/plugins/app-errors";
import { appErrorDetails } from "@scalius/shared/plugins/app-error-details";
import { storeLimits } from "@scalius/shared/capacity";
import { RATE_LIMIT_WINDOW_SECONDS } from "../utils/rate-limit";

/**
 * A dispatch refusal as the app sees it: one of the sealed app error codes
 * (`@scalius/shared/plugins/app-errors`), one code per fact.
 */
const DISPATCH_REFUSALS: Readonly<Record<string, AppErrorCode>> = {
  operation_forbidden: "api_operation_forbidden",
  operation_not_executable: "api_operation_forbidden",
  unsupported_transport: "api_operation_forbidden",
  invalid_input: "api_invalid_input",
  invalid_json_body: "api_invalid_input",
  missing_path_parameter: "api_invalid_input",
  body_not_allowed: "api_invalid_input",
  body_too_large: "payload_too_large",
  operation_failed: "internal_error",
  operation_dispatch_failed: "internal_error",
  unauthorized: "installation_inactive",
};

export function dispatchRefusalCode(code: string): AppErrorCode {
  return DISPATCH_REFUSALS[code] ?? (isAppErrorCode(code) ? code : "internal_error");
}

function refusal(status: number, code: AppErrorCode, message: string, details?: Record<string, unknown>): PluginApiResult<never> {
  return { ok: false, status, data: null, error: { code, message, ...(details ? { details } : {}) } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The plugin's input as the dispatcher takes it, or a message saying what is wrong. */
function normalizePluginApiInput(input: unknown): AgentOperationInput | string {
  if (input === undefined || input === null) return {};
  if (!isRecord(input)) return "The input is an object with path, query, body and idempotencyKey.";
  const allowed = new Set(["path", "query", "body", "idempotencyKey"]);
  const extra = Object.keys(input).find((key) => !allowed.has(key));
  if (extra) return `Unknown input property "${extra}".`;
  const normalized: AgentOperationInput = {};
  if (input.path !== undefined) {
    if (!isRecord(input.path)) return "path is an object of strings and numbers.";
    const path: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(input.path)) {
      if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) return `path.${key} must be a string or number.`;
      path[key] = value;
    }
    normalized.path = path;
  }
  if (input.query !== undefined) {
    if (!isRecord(input.query)) return "query is an object of strings, numbers and booleans.";
    const query: Record<string, AgentInputPrimitive> = {};
    for (const [key, value] of Object.entries(input.query)) {
      if (value === undefined) continue;
      if (value !== null && typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
        return `query.${key} must be a string, number, boolean or null.`;
      }
      query[key] = value;
    }
    normalized.query = query;
  }
  if (input.body !== undefined) normalized.body = input.body;
  // The operation's Idempotency-Key header: every stable mutation takes it
  // and replays its first response for 24 hours (routes/admin/idempotency.ts).
  if (input.idempotencyKey !== undefined) {
    if (typeof input.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)) {
      return "idempotencyKey is 8 to 200 printable characters.";
    }
    normalized.idempotencyKey = input.idempotencyKey;
  }
  return normalized;
}

function createPluginDispatchAuthority(db: Database): OperationDispatchAuthority<PluginPrincipal> {
  return {
    refresh: async (principal) => {
      const fresh = await resolvePluginPrincipal(db, principal.pluginId, principal.operator, principal.lent?.used);
      return fresh && fresh.version === principal.version ? fresh : null;
    },
    authorize: async (principal, operation) => authorizePluginOperation(principal, operation),
    surface: () => "dashboard",
    withinRateLimit: (principal, env) => pluginWithinRate(env, "api", principal.pluginId, storeLimits().plugins.callsPerMinute),
    inactive: { code: "installation_inactive", message: "The app is not active." },
    auditActor: (principal) => ({
      grantId: null,
      credentialId: null,
      // Who the call acts for: the staff member running the app's admin route, else its approver.
      ownerUserId: principal.operator?.userId ?? principal.actorUserId,
      resource: "dashboard",
      pluginId: principal.pluginId,
    }),
    auditMetadata: lentRightsMetadata,
    writeAudit: (event) => writeAgentAuditEvent(db, event),
  };
}

/** The route's JSON envelope as the plugin sees it. */
export function unwrap(status: number, ok: boolean, body: unknown): PluginApiResult {
  if (isRecord(body) && typeof body.success === "boolean") {
    if (body.success) return { ok, status, data: body.data ?? null, error: null };
    const error = isRecord(body.error) ? body.error : {};
    // A route's schema refusal carries no code, only the ZodError name;
    // name it as the MCP and the SDK's createContractApi do.
    const code = typeof error.code === "string"
      ? error.code
      : error.name === "ZodError" ? "validation_error" : "internal_error";
    // Only the details the code declares (APP_ERROR_CODES), projected to its keys.
    const details = appErrorDetails(code, error.details);
    return {
      ok: false,
      status,
      data: null,
      error: {
        code,
        message: typeof error.message === "string" ? error.message : "The operation failed.",
        ...(details ? { details } : {}),
      },
    };
  }
  return ok
    ? { ok, status, data: body ?? null, error: null }
    : { ok, status, data: null, error: { code: "internal_error", message: "The operation failed." } };
}

/**
 * The resources a successful create operation made, by operation: the id
 * paths in its `{ success, data }` body. Recorded as the app's own
 * (`app_resource_owners`) so `app_content.delete` can let
 * it permanently delete them later. A replayed create answers the same ids;
 * a batch create lists its created and replayed items' ids alike.
 */
const APP_CREATE_OPERATIONS: Readonly<Record<string, { type: AppOwnedResourceType; ids: (data: unknown) => unknown[] }>> = {
  "products.create": { type: "product", ids: (data) => [dataPath(data, "product", "id")] },
  "products.batch_create": { type: "product", ids: (data) => createdItemIds(data, "product") },
  "categories.create": { type: "category", ids: (data) => [dataPath(data, "category", "id")] },
  "categories.batch_create": { type: "category", ids: (data) => createdItemIds(data, "category") },
  "brands.create": { type: "brand", ids: (data) => [dataPath(data, "brand", "id")] },
  "brands.batch_create": { type: "brand", ids: (data) => createdItemIds(data, "brand") },
  "collections.create": { type: "collection", ids: (data) => [dataPath(data, "collection", "id")] },
  "media.import_url": { type: "media", ids: (data) => [dataPath(data, "file", "id")] },
  "media.import_file": { type: "media", ids: (data) => [dataPath(data, "file", "id")] },
};

function dataPath(value: unknown, ...keys: string[]): unknown {
  let current: unknown = isRecord(value) && "data" in value ? value.data : value;
  for (const key of keys) current = isRecord(current) ? current[key] : undefined;
  return current;
}

function createdItemIds(value: unknown, key: string): unknown[] {
  const items = dataPath(value, "items");
  return Array.isArray(items) ? items.map((item) => (isRecord(item) && isRecord(item[key]) ? item[key].id : undefined)) : [];
}

async function recordAppCreatedResources(db: Database, pluginId: string, name: string, body: unknown): Promise<void> {
  const spec = APP_CREATE_OPERATIONS[name];
  if (!spec) return;
  const ids = [...new Set(spec.ids(body).filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 160))];
  // Insert-or-ignore: an id already recorded keeps its first owner.
  for (let index = 0; index < ids.length; index += 25) {
    await db.insert(appResourceOwners)
      .values(ids.slice(index, index + 25).map((resourceId) => ({ resourceType: spec.type, resourceId, pluginId })))
      .onConflictDoNothing()
      .run();
  }
}

export async function callPluginOperation(options: {
  pluginId: string;
  version: string;
  operator?: PluginPrincipal["operator"];
  operationId: unknown;
  input: PluginApiCallInput | unknown;
  db: Database;
  env: Env;
  ctx: ExecutionContext;
  /** Receives the path of each key the route answered without declaring it (left out of the answer). */
  undeclared?: string[];
}): Promise<PluginApiResult> {
  const name = options.operationId;
  if (typeof name !== "string" || name.length > 128) {
    return refusal(404, "api_unknown_operation", "Apps call an operation by its app name, such as orders.get.");
  }
  const operation = resolveAppOperation(name);
  if (!operation) {
    const appName = appOperationName(name);
    return refusal(404, "api_unknown_operation", appName ? `Apps call ${name} as ${appName}.` : `Unknown operation ${name}.`);
  }
  const input = normalizePluginApiInput(options.input);
  if (typeof input === "string") return refusal(400, "api_invalid_input", input);
  const principal = await resolvePluginPrincipal(options.db, options.pluginId, options.operator);
  if (!principal || principal.version !== options.version) {
    return refusal(401, "installation_inactive", "The app is not active.");
  }
  try {
    const result = await dispatchOperationAs(createPluginDispatchAuthority(options.db), {
      operation,
      input,
      principal,
      env: options.env,
      ctx: options.ctx,
    });
    if (result.ok) await recordAppCreatedResources(options.db, options.pluginId, name, result.data);
    // Only the declared keys; buyer contact fields the grant does not reveal
    // read as null (H5), and another app's buyer answers never reach this one (H13).
    const body = result.ok ? projectOperationResponse(operation, result.data, principalForOperation(principal, operation).protectedData, options.pluginId, options.undeclared) : result.data;
    return unwrap(result.status, result.ok, body);
  } catch (error) {
    if (error instanceof AgentDispatchError) {
      if (error.code === "operation_forbidden" && operation.stability !== "stable") {
        return refusal(403, "api_operation_not_stable", `${name} is not part of the stable app API.`);
      }
      const code = dispatchRefusalCode(error.code);
      if (code === "rate_limited") {
        return refusal(429, code, `Over ${storeLimits().plugins.callsPerMinute} calls a minute; try again in a minute.`, { retryAfterSeconds: RATE_LIMIT_WINDOW_SECONDS });
      }
      return refusal(APP_ERROR_CODES[code].status, code, error.message);
    }
    if (error instanceof SchemaProjectionDepthError) {
      return refusal(500, "internal_error", `The answer nests deeper than ${MAX_PROJECTION_DEPTH} levels, so it cannot be delivered; read it in smaller parts.`);
    }
    return refusal(500, "internal_error", "The operation could not be completed.");
  }
}
