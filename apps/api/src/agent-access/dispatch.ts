import { AGENT_COMPONENT_SCHEMAS } from "../generated/agent-operations.gen";
import { labelUntrustedResponse } from "./mcp/untrusted";
import type { AgentOperationManifestEntry } from "../openapi/agent-operation-manifest";
import { resolveComponentSchemaRef } from "@scalius/shared/openapi-schema-refs";
import { loadAgentAccessBackend } from "./backend";
import {
  AGENT_MAX_REQUEST_BODY_BYTES,
  checkAgentGrantRateLimit,
  clampAgentResultBytes,
  utf8ByteLength,
} from "./limits";
import type { AgentAuditInput, AgentPrincipal, OperationPrincipal } from "./types";
import { withOperationDispatchPrincipal } from "./dispatch-context";
import { nanoid } from "nanoid";
import { getDb } from "@scalius/database/client";
import { agentWriteResourceIds, attributionMetadata, readAgentConnection } from "./audit";
import { runMark } from "./change-mark";
import {
  AgentArtifactDeliveryError,
  stageAgentArtifact,
  type AgentArtifactResult,
} from "./artifact-delivery";

import { AGENT_GRANT_INACTIVE, AGENT_GRANT_INACTIVE_MESSAGE } from "@scalius/core/errors";
import { AgentDispatchError, type AgentInputPrimitive, type AgentOperationInput } from "./dispatch-error";
import { currentMcpW3cTraceId, tracePhase, withholdMcpTraceResponse } from "./mcp/trace";

export { AgentDispatchError };
export type { AgentInputPrimitive, AgentOperationInput } from "./dispatch-error";

export interface AgentOperationResult {
  operationId: string;
  status: number;
  ok: boolean;
  requestId: string;
  contentType: string | null;
  data: unknown;
  artifact?: AgentArtifactResult;
  redacted?: true;
  oneTimeSecret?: true;
  sensitiveContinuation?: true;
  /** The hosted step a continuation started, as its status reads name it. */
  continuationId?: string;
  /** The route's `Retry-After`, when it sent one (429/503). */
  retryAfterMs?: number;
  /** The route answered from its idempotency record (`Idempotent-Replayed`). */
  replayed?: true;
  /** A write that ran, whose answer was too long to carry (`data` is null). */
  answerOmitted?: true;
}

/**
 * How a gated agent call was approved (audit metadata only): the grant
 * owner's dashboard approval, or a native client dialog where APPROVAL_PROOF
 * (mcp/confirm.ts) takes one.
 */
export type AgentConfirmation = "approval" | "elicitation";

export interface AgentRequiredClientActionResult {
  operationId: string;
  executed: false;
  requiredClientAction: {
    kind: "direct-upload";
    method: string;
    url: string;
    mediaType: "application/octet-stream";
    maxRequestBytes: number;
    requiresBearerHeader: true;
  };
}

export type DispatchAgentOperationOptions = DispatchOperationOptions<AgentPrincipal>;

function manifestAuthorizationInput(operation: AgentOperationManifestEntry) {
  return {
    rbac: operation.rbac,
    risk: operation.risk,
    surface: operation.surface,
    exposure: operation.exposure,
    principals: operation.principals,
  };
}

export function buildAgentOperationPath(
  pathTemplate: string,
  pathInput: AgentOperationInput["path"] = {},
): string {
  const expected = new Set<string>();
  const pathname = pathTemplate.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_match, key: string) => {
    expected.add(key);
    const value = pathInput[key];
    if (value === undefined || value === "") {
      throw new AgentDispatchError("missing_path_parameter", `Missing path parameter: ${key}`);
    }
    return encodeURIComponent(String(value));
  });

  const extras = Object.keys(pathInput).filter((key) => !expected.has(key));
  if (extras.length > 0) {
    throw new AgentDispatchError(
      "unknown_path_parameter",
      `Unknown path parameter: ${extras.sort()[0]}`,
    );
  }
  if (pathname.includes("{") || pathname.includes("}")) {
    throw new AgentDispatchError("invalid_path_template", "Operation path template is invalid", 500);
  }
  return pathname;
}

function appendQueryValue(url: URL, key: string, value: AgentInputPrimitive): void {
  if (value === null) return;
  url.searchParams.append(key, String(value));
}

export function buildAgentOperationUrl(
  canonicalApiOrigin: string,
  pathTemplate: string,
  input: AgentOperationInput,
): URL {
  const origin = new URL(canonicalApiOrigin).origin;
  const url = new URL(buildAgentOperationPath(pathTemplate, input.path), origin);
  for (const [key, value] of Object.entries(input.query ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (Array.isArray(value)) {
      for (const item of value) appendQueryValue(url, key, item);
    } else {
      appendQueryValue(url, key, value);
    }
  }
  return url;
}

export function buildAgentRequiredClientAction(
  operation: AgentOperationManifestEntry,
  input: AgentOperationInput,
  env: Env,
): AgentRequiredClientActionResult {
  if (
    operation.requiredClientAction !== "direct-upload" ||
    operation.transport !== "octet-stream" ||
    operation.batch !== "forbidden" ||
    operation.idempotency !== "none" ||
    operation.sensitiveOutput ||
    operation.oneTimeSecretOutput ||
    operation.maxRequestBytes < 1 ||
    operation.maxRequestBytes > 16 * 1024 * 1024
  ) {
    throw new AgentDispatchError(
      "invalid_client_action_policy",
      "Operation client-action policy is invalid",
      500,
    );
  }
  if (input.body !== undefined || input.idempotencyKey) {
    throw new AgentDispatchError(
      "direct_upload_required",
      "Upload bytes must be transferred directly by an MCP client",
      409,
    );
  }
  return {
    operationId: operation.operationId,
    executed: false,
    requiredClientAction: {
      kind: "direct-upload",
      method: operation.method,
      url: buildAgentOperationUrl(
        requireCanonicalApiOrigin(env),
        operation.pathTemplate,
        input,
      ).href,
      mediaType: "application/octet-stream",
      maxRequestBytes: operation.maxRequestBytes,
      requiresBearerHeader: true,
    },
  };
}

function requireCanonicalApiOrigin(env: Env): string {
  const configured = env.PUBLIC_API_BASE_URL?.trim();
  if (!configured) {
    throw new AgentDispatchError(
      "agent_runtime_unconfigured",
      "Agent access is not configured",
      503,
    );
  }
  try {
    const url = new URL(configured);
    if (url.protocol !== "https:" && url.hostname !== "localhost") throw new Error();
    return url.origin;
  } catch {
    throw new AgentDispatchError(
      "agent_runtime_unconfigured",
      "Agent access is not configured",
      503,
    );
  }
}

function declaredJsonBodyProperties(operation: AgentOperationManifestEntry): Set<string> | undefined {
  const input = operation.inputSchema;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const requestBody = (input as Record<string, unknown>).requestBody;
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) return undefined;
  const content = (requestBody as Record<string, unknown>).content;
  if (!content || typeof content !== "object" || Array.isArray(content)) return undefined;
  const json = (content as Record<string, unknown>)["application/json"];
  if (!json || typeof json !== "object" || Array.isArray(json)) return undefined;
  const schema = resolveComponentSchemaRef((json as Record<string, unknown>).schema, AGENT_COMPONENT_SCHEMAS);
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const root = schema as Record<string, unknown>;
  if (root.additionalProperties !== undefined && root.additionalProperties !== false) return undefined;
  const candidates: Record<string, unknown>[] = [root];
  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    const alternatives = root[key];
    if (Array.isArray(alternatives)) {
      for (const alternative of alternatives) {
        const candidate = resolveComponentSchemaRef(alternative, AGENT_COMPONENT_SCHEMAS);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          candidates.push(candidate as Record<string, unknown>);
        }
      }
    }
  }
  const declared = new Set<string>();
  for (const candidate of candidates) {
    const properties = candidate.properties;
    if (properties && typeof properties === "object" && !Array.isArray(properties)) {
      Object.keys(properties).forEach((key) => declared.add(key));
    }
  }
  return declared.size > 0 ? declared : undefined;
}

/** Arguments of the tool call an agent may write among an operation's own fields. */
const CALL_ARGUMENTS: ReadonlySet<string> = new Set(["dryRun", "requestApproval", "approvalId", "verify"]);
const callArgumentPlace = (key: string) => CALL_ARGUMENTS.has(key) ? ` ${key} is an argument of the call: put it beside operationId.` : "";

/** The agent lanes' body rule: a JSON body names only properties the operation declares. */
export function validateAgentJsonBodyProperties(
  operation: AgentOperationManifestEntry,
  body: unknown,
): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const declared = declaredJsonBodyProperties(operation);
  if (!declared) return;
  const unknown = Object.keys(body).filter((key) => !declared.has(key)).sort();
  if (unknown.length === 0) return;
  throw new AgentDispatchError(
    "unknown_body_property",
    `Unknown body property '${unknown[0]}'. Allowed properties: ${[...declared].sort().join(", ")}.${callArgumentPlace(unknown[0]!)}`,
  );
}

/** Listings that also filter by the store's own attributes and options (`color=red`), names no contract can list. */
const ATTRIBUTE_FILTER_OPERATIONS: ReadonlySet<string> = new Set([
  "storefront.products.list",
  "storefront.categories.list_product_summaries",
  "storefront.collections.get",
]);

/** The query parameters an operation declares; null when it also takes names of the store's own. */
function declaredQueryParameters(operation: Pick<AgentOperationManifestEntry, "operationId" | "inputSchema">): string[] | null {
  if (ATTRIBUTE_FILTER_OPERATIONS.has(operation.operationId)) return null;
  const parameters = (operation.inputSchema as { parameters?: Array<{ in?: string; name?: string }> } | null)?.parameters ?? [];
  return parameters.flatMap((parameter) => parameter.in === "query" && parameter.name ? [parameter.name] : []);
}

/**
 * An agent's query names only declared parameters: a route drops one it does
 * not know, and the agent would report the unfiltered answer as the filtered one.
 */
export function assertDeclaredQuery(operation: Pick<AgentOperationManifestEntry, "operationId" | "inputSchema">, query: AgentOperationInput["query"]): void {
  const declared = declaredQueryParameters(operation);
  if (!declared) return;
  const unknown = Object.entries(query ?? {}).find(([name, value]) => value !== null && value !== undefined && !declared.includes(name))?.[0];
  if (unknown === undefined) return;
  throw new AgentDispatchError(
    "unknown_query_parameter",
    declared.length > 0
      ? `Unknown query parameter '${unknown}': nothing was read or changed. Allowed: ${declared.join(", ")}.${callArgumentPlace(unknown)}`
      : `Unknown query parameter '${unknown}': nothing was read or changed. This operation takes none.${callArgumentPlace(unknown)}`,
  );
}

/**
 * An agent's bulk write by the list's filter names at least one filter. An
 * empty one matches the whole list: right for the dashboard's "select all",
 * where a person sees the count, never for an agent that forgot the filter.
 */
export function assertNarrowedSelection(operationId: string, body: unknown): void {
  const matching = (body as { matching?: { filter?: object | null } | null } | null | undefined)?.matching;
  if (!matching) return;
  if (Object.values(matching.filter ?? {}).some((value) => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0))) return;
  throw new AgentDispatchError(
    "selection_matches_everything",
    `matching.filter is empty, so ${operationId} would change every record in the list: nothing was changed. Name a filter, or send the ids.`,
  );
}

export function buildInternalRequest(
  operation: AgentOperationManifestEntry,
  input: AgentOperationInput,
  env: Env,
  requestId: string,
  bytes?: Uint8Array<ArrayBuffer>,
): Request {
  if (bytes) return buildUploadRequest(operation, input, env, requestId, bytes);
  // `continuation` describes a typed response handoff. Its initiating HTTP
  // request is still the operation's ordinary JSON request; only raw uploads
  // require a separate request transport.
  if (operation.transport !== "json" && operation.transport !== "continuation") {
    throw new AgentDispatchError(
      "unsupported_transport",
      "This operation requires a dedicated transport flow",
      409,
    );
  }
  if (operation.idempotency === "required" && !input.idempotencyKey) {
    throw new AgentDispatchError(
      "idempotency_key_required",
      "This operation requires an idempotency key",
    );
  }
  if (input.idempotencyKey && operation.idempotency === "none") {
    throw new AgentDispatchError(
      "idempotency_not_supported",
      "This operation does not support an idempotency key",
    );
  }

  const method = operation.method.toUpperCase();
  if ((method === "GET" || method === "HEAD") && input.body !== undefined) {
    throw new AgentDispatchError("body_not_allowed", `${method} operations do not accept a body`);
  }

  let body: string | undefined;
  if (input.body !== undefined) {
    validateAgentJsonBodyProperties(operation, input.body);
    try {
      body = JSON.stringify(input.body);
    } catch {
      throw new AgentDispatchError("invalid_json_body", "Operation body must be JSON serializable");
    }
    if (body === undefined) {
      throw new AgentDispatchError("invalid_json_body", "Operation body must be JSON serializable");
    }
    if (utf8ByteLength(body) > AGENT_MAX_REQUEST_BODY_BYTES) {
      throw new AgentDispatchError("body_too_large", "Operation body exceeds the 1 MiB limit", 413);
    }
  }

  const url = buildAgentOperationUrl(
    requireCanonicalApiOrigin(env),
    operation.pathTemplate,
    input,
  );
  const headers = new Headers({
    Accept: "application/json",
    "X-Request-ID": requestId,
  });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (input.idempotencyKey) headers.set("Idempotency-Key", input.idempotencyKey);

  return new Request(url, { method, headers, body });
}

/** The one body that is not JSON: the exact bytes of a direct-upload operation, within its declared size. */
function buildUploadRequest(
  operation: AgentOperationManifestEntry,
  input: AgentOperationInput,
  env: Env,
  requestId: string,
  bytes: Uint8Array<ArrayBuffer>,
): Request {
  if (operation.requiredClientAction !== "direct-upload" || operation.transport !== "octet-stream") {
    throw new AgentDispatchError("unsupported_transport", "This operation does not take raw bytes", 409);
  }
  if (bytes.byteLength > operation.maxRequestBytes) {
    throw new AgentDispatchError("body_too_large", `Upload part exceeds the ${operation.maxRequestBytes} byte limit`, 413);
  }
  return new Request(buildAgentOperationUrl(requireCanonicalApiOrigin(env), operation.pathTemplate, input), {
    method: operation.method.toUpperCase(),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
      "X-Request-ID": requestId,
    },
    body: bytes,
  });
}

async function readBoundedResponse(
  response: Response,
  limit: number,
): Promise<{ text: string; contentType: string | null }> {
  if (response.body === null) {
    return { text: "", contentType: response.headers.get("Content-Type") };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new AgentDispatchError(
          "response_too_large",
          "Operation result exceeds its declared response limit",
          502,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder().decode(bytes),
    contentType: response.headers.get("Content-Type"),
  };
}

function parseBoundedResponseBody(text: string, contentType: string | null): unknown {
  if (!text) return null;
  if (contentType?.toLowerCase().includes("application/json")) {
    try {
      return JSON.parse(text);
    } catch {
      throw new AgentDispatchError(
        "invalid_operation_response",
        "Operation returned invalid JSON",
        502,
      );
    }
  }
  return text;
}

export type AgentOperationOutputPolicy = "normal" | "redacted" | "one-time-secret";

const ONE_TIME_SECRET_MAX_RESPONSE_BYTES = 16 * 1024;

export function getAgentOperationOutputPolicy(
  operation: AgentOperationManifestEntry,
): AgentOperationOutputPolicy {
  if (!operation.oneTimeSecretOutput) {
    return operation.sensitiveOutput ? "redacted" : "normal";
  }
  if (
    !operation.sensitiveOutput ||
    operation.surface !== "dashboard" ||
    operation.exposure !== "execute" ||
    operation.principals.length !== 1 ||
    operation.principals[0] !== "admin" ||
    operation.transport !== "json" ||
    operation.idempotency !== "none" ||
    operation.revision !== "none" ||
    operation.batch !== "forbidden" ||
    operation.maxResponseBytes > ONE_TIME_SECRET_MAX_RESPONSE_BYTES
  ) {
    throw new AgentDispatchError(
      "invalid_one_time_secret_policy",
      "Operation output policy is invalid",
      500,
    );
  }
  return "one-time-secret";
}

export function shapeAgentOperationOutput(
  operation: AgentOperationManifestEntry,
  responseOk: boolean,
  text: string,
  contentType: string | null,
): Pick<AgentOperationResult, "data" | "redacted" | "oneTimeSecret"> {
  const policy = getAgentOperationOutputPolicy(operation);
  if (policy === "redacted" || (policy === "one-time-secret" && !responseOk)) {
    return { data: null, redacted: true };
  }
  const data = parseBoundedResponseBody(text, contentType);
  return policy === "one-time-secret"
    ? { data, oneTimeSecret: true }
    : { data };
}

export function shapeSensitiveContinuation(
  operation: AgentOperationManifestEntry,
  responseOk: boolean,
  text: string,
  contentType: string | null,
  env: Pick<Env, "STOREFRONT_URL">,
): Pick<AgentOperationResult, "data" | "redacted" | "sensitiveContinuation" | "continuationId"> {
  const policy = operation.continuationOutput;
  if (
    !policy ||
    operation.exposure !== "continuation" ||
    operation.transport !== "continuation" ||
    operation.batch !== "forbidden" ||
    !operation.sensitiveOutput ||
    operation.oneTimeSecretOutput ||
    operation.artifactOutput ||
    operation.requiredClientAction ||
    policy.method !== "POST"
  ) {
    throw new AgentDispatchError(
      "invalid_continuation_policy",
      "Operation continuation policy is invalid",
      500,
    );
  }
  if (!responseOk) return { data: null, redacted: true };
  const parsed = parseBoundedResponseBody(text, contentType);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AgentDispatchError(
      "invalid_continuation_response",
      "Operation returned an invalid continuation",
      502,
    );
  }
  const envelope = parsed as { data?: unknown };
  const readPointer = (value: unknown, pointer: string): unknown => {
    if (!pointer.startsWith("/")) return undefined;
    let current = value;
    for (const rawSegment of pointer.slice(1).split("/")) {
      const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
      if (["__proto__", "prototype", "constructor"].includes(segment)) return undefined;
      if (typeof current !== "object" || current === null || Array.isArray(current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
    }
    return current;
  };
  const actionUrl = readPointer(envelope, policy.urlJsonPointer);
  const actionFields = readPointer(envelope, policy.fieldsJsonPointer);
  if (
    typeof actionUrl !== "string" ||
    typeof actionFields !== "object" ||
    actionFields === null ||
    Array.isArray(actionFields)
  ) {
    throw new AgentDispatchError(
      "invalid_continuation_response",
      "Operation returned an invalid continuation",
      502,
    );
  }
  let url: URL;
  let storefrontOrigin: string;
  try {
    url = new URL(actionUrl);
    const storefront = new URL(env.STOREFRONT_URL?.trim() ?? "");
    if (storefront.protocol !== "https:" && storefront.hostname !== "localhost") throw new Error();
    storefrontOrigin = storefront.origin;
  } catch {
    throw new AgentDispatchError(
      "invalid_continuation_response",
      "Operation returned an unsafe continuation URL",
      502,
    );
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    // The storefront's own origin, which is https or a developer's localhost.
    url.origin !== storefrontOrigin
  ) {
    throw new AgentDispatchError(
      "invalid_continuation_response",
      "Operation returned an unsafe continuation URL",
      502,
    );
  }
  const fields = actionFields as Record<string, unknown>;
  if (policy.sensitiveFields.some((field) => typeof fields[field] !== "string")) {
    throw new AgentDispatchError(
      "invalid_continuation_response",
      "Operation returned invalid continuation fields",
      502,
    );
  }
  for (const value of Object.values(fields)) {
    const hasUnsafeControl = typeof value === "string" && [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code === 127 || code < 32 && code !== 9 && code !== 10 && code !== 13;
    });
    if (typeof value !== "string" || value.length > 512 || hasUnsafeControl) {
      throw new AgentDispatchError(
        "invalid_continuation_response",
        "Operation returned invalid continuation fields",
        502,
      );
    }
  }
  return {
    data: {
      continuation: {
        url: url.href,
        method: "POST",
        fields,
      },
    },
    sensitiveContinuation: true,
    ...continuationIdOf(readPointer(envelope, "/data/id")),
  };
}

/**
 * The id of the hosted step a storefront continuation started, which its
 * status reads take: no credential (the browser's `continuationCode` is, and
 * stays out). A continuation without such a step (a theme preview) has none.
 */
function continuationIdOf(id: unknown): { continuationId?: string } {
  return typeof id === "string" && /^acn_[A-Za-z0-9_-]{20}$/.test(id) ? { continuationId: id } : {};
}

function parseAnswer(text: string | null): unknown {
  if (!text || text.length > 262_144) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function hashIdempotencyPrefix(value: string | undefined): Promise<string | null> {
  if (!value) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
}

/**
 * What differs between principal kinds when an operation is dispatched: how
 * authority is re-resolved, how an operation is authorized, the rate-limit
 * bucket and how the audit row names the actor. Everything else (request
 * construction, the in-process Hono call, response limits and output
 * policies) is shared, so agents and plugins can never diverge.
 */
export interface OperationDispatchAuthority<P extends OperationPrincipal> {
  /** Re-resolves relational authority immediately before the dispatch; null when inactive. */
  refresh(principal: P, env: Env): Promise<P | null>;
  authorize(principal: P, operation: AgentOperationManifestEntry, env: Env): Promise<boolean>;
  surface(principal: P): "dashboard" | "storefront";
  withinRateLimit(principal: P, env: Env): Promise<boolean>;
  inactive: { code: string; message: string };
  auditActor(principal: P): Pick<AgentAuditInput, "grantId" | "credentialId" | "ownerUserId" | "resource" | "pluginId">;
  /** More of who the call acted for, beside `auditActor` (an app: the rights that lent it access). */
  auditMetadata?(principal: P): Record<string, string>;
  writeAudit(event: AgentAuditInput, env: Env): Promise<void>;
  /**
   * A write's attribution for its audit row (an agent's connection, client
   * and approval); absent for principals whose writes record themselves.
   */
  writeAttribution?(principal: P, env: Env, approvalId: string | null): Promise<Record<string, string>>;
}

export interface DispatchOperationOptions<P extends OperationPrincipal> {
  operation: AgentOperationManifestEntry;
  input: AgentOperationInput;
  principal: P;
  env: Env;
  ctx: ExecutionContext;
  /** Recorded on the audit row when the call passed a confirmation step. */
  confirmedBy?: AgentConfirmation;
  /**
   * A native dry run: the route receives `dryRun: true` (in the JSON body, or
   * the query for body-less methods) and must validate, price and check its
   * guards without writing. Only for operations whose registry entry declares
   * native dry-run support.
   */
  dryRun?: "native";
  /**
   * Only ask the route whether it would take this input (its own validation,
   * answered by the admin boundary); nothing runs, and the check is neither
   * rate-limited nor audited (the call it precedes is). Dashboard operations only.
   */
  validateOnly?: true;
  /** For a `money_fields` write: the money fields this call changes, as the dispatcher found them. */
  moneyFieldsChanged?: readonly string[];
  /** The dashboard approval this call redeemed, recorded on the write's audit row and order timeline. */
  approvalId?: string;
  /** The caller charged this call before it used up its confirmation: a refusal here would lose it. */
  rateCharged?: true;
  /** A read asked for its file's text in the result (`inline: true`); only operations with an inline cap take it. */
  inlineArtifact?: true;
  /** The raw body of a direct-upload operation (upload-part.ts); a tool call never carries one. */
  bytes?: Uint8Array<ArrayBuffer>;
}

/** The input a native dry run sends: `dryRun: true` in the JSON body, or the query for GET/DELETE-style calls. */
function withNativeDryRun(
  operation: AgentOperationManifestEntry,
  input: AgentOperationInput,
): AgentOperationInput {
  const method = operation.method.toUpperCase();
  const bodyless = method === "GET" || method === "HEAD" || method === "DELETE";
  if (bodyless || (input.body !== undefined && (typeof input.body !== "object" || input.body === null || Array.isArray(input.body)))) {
    return { ...input, query: { ...(input.query ?? {}), dryRun: true } };
  }
  return { ...input, body: { ...((input.body as Record<string, unknown> | undefined) ?? {}), dryRun: true } };
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("Retry-After");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds * 1000), 3_600_000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 3_600_000)) : undefined;
}

function agentDispatchAuthority(backend: Awaited<ReturnType<typeof loadAgentAccessBackend>>): OperationDispatchAuthority<AgentPrincipal> {
  return {
    refresh: (principal, env) => backend.resolvePrincipal(
      {
        grantId: principal.grantId,
        credentialId: principal.credentialId ?? undefined,
        resource: principal.resource,
      },
      env,
    ),
    authorize: (principal, operation, env) => backend.authorizeOperation(
      principal,
      manifestAuthorizationInput(operation),
      env,
    ),
    surface: (principal) => principal.resource,
    withinRateLimit: (principal, env) => checkAgentGrantRateLimit(env, principal.grantId),
    inactive: { code: AGENT_GRANT_INACTIVE, message: AGENT_GRANT_INACTIVE_MESSAGE },
    auditActor: (principal) => ({
      grantId: principal.grantId,
      credentialId: principal.credentialId,
      ownerUserId: principal.ownerUserId,
      resource: principal.resource,
    }),
    writeAudit: (event, env) => backend.writeAudit(event, env),
    writeAttribution: async (principal, env, approvalId) => {
      const connection = await readAgentConnection(getDb(env), principal.grantId);
      return attributionMetadata({
        grantId: principal.grantId,
        connection: connection?.name ?? "",
        client: connection?.client ?? null,
        approvalId,
        approvedBy: approvalId ? principal.ownerUserId : null,
      });
    },
  };
}

export async function dispatchAgentOperation(
  options: DispatchAgentOperationOptions,
): Promise<AgentOperationResult> {
  return dispatchOperationAs(agentDispatchAuthority(await loadAgentAccessBackend()), options);
}

/** Dispatches one manifest operation in-process as `principal` (agents and plugins alike). */
export async function dispatchOperationAs<P extends OperationPrincipal>(
  authority: OperationDispatchAuthority<P>,
  options: DispatchOperationOptions<P>,
): Promise<AgentOperationResult> {
  const { operation, env, ctx } = options;
  const input = options.dryRun === "native" ? withNativeDryRun(operation, options.input) : options.input;
  const startedAt = Date.now();
  const requestId = crypto.randomUUID();
  let principal = options.principal;
  let auditOutcome: "success" | "denied" | "failed" = "failed";
  let auditStatus: number | null = null;
  let auditErrorClass: string | null = null;
  // A write's one audit row: the admin boundary records it under this id before the route runs, and this completes it.
  const auditEventId = authority.writeAttribution && operation.risk !== "read" && !options.validateOnly ? `aae_${nanoid(20)}` : undefined;
  // What it changes: an approval of the same change asked for later says that this one ran.
  const change = auditEventId && !options.dryRun ? await runMark(operation, input) : null;
  let answerText: string | null = null;
  const traceLabel = { operationId: operation.operationId };
  // A response the agent must see once (a minted credential, a continuation's fields) never reaches a trace log.
  if (operation.oneTimeSecretOutput || operation.sensitiveOutput) withholdMcpTraceResponse("sensitive_output");

  try {
    if (operation.exposure !== "execute" && operation.exposure !== "continuation") {
      throw new AgentDispatchError("operation_not_executable", "Operation is not executable", 404);
    }
    if (operation.surface !== authority.surface(principal)) {
      throw new AgentDispatchError("wrong_resource", "Operation is not available on this resource", 403);
    }
    if (options.inlineArtifact && operation.artifactOutput?.inlineMaxBytes === undefined) {
      throw new AgentDispatchError("invalid_input", `inline is not available for ${operation.operationId}: it returns no file small enough to inline`, 400);
    }
    // Generated-manifest validation is authoritative, but re-check the
    // one-time response shape here so a malformed runtime entry fails before
    // any credential mutation can execute.
    if (!(operation.exposure === "continuation" && operation.sensitiveOutput)) {
      getAgentOperationOutputPolicy(operation);
    }

    // Search/describe authorization is only advisory. Resolve relational
    // authority again immediately before every actual Hono dispatch.
    const freshPrincipal = await tracePhase("dispatch.refresh_principal", () => authority.refresh(principal, env), traceLabel);
    if (!freshPrincipal) {
      throw new AgentDispatchError(authority.inactive.code, authority.inactive.message, 401);
    }
    principal = freshPrincipal;
    if (!(await tracePhase("dispatch.authorize", () => authority.authorize(principal, operation, env), traceLabel))) {
      throw new AgentDispatchError("operation_forbidden", "Operation is not authorized", 403);
    }
    if (options.validateOnly) {
      // Only the admin boundary answers a validate-only request without running the route.
      if (principal.kind !== "agent" || operation.surface !== "dashboard") {
        throw new AgentDispatchError("validate_only_unsupported", "Only dashboard operations validate before they run", 500);
      }
    } else if (!options.rateCharged && !(await tracePhase("dispatch.rate_limit", () => authority.withinRateLimit(principal, env), traceLabel))) {
      throw new AgentDispatchError("rate_limited", "Operation rate limit exceeded", 429);
    }

    if (principal.kind === "agent") {
      assertDeclaredQuery(operation, options.input.query);
      assertNarrowedSelection(operation.operationId, options.input.body);
    }
    const internalRequest = buildInternalRequest(operation, input, env, requestId, options.bytes);
    const { fetchRuntimeApiApp } = await import("../runtime/fetch-runtime-app");
    // No bearer/cookie is forwarded. The Worker-created env carries the
    // principal on a symbol property; Hono auth resolves it to fresh
    // authority instead of accepting a synthetic HTTP header.
    let response: Response;
    try {
      response = await tracePhase(options.validateOnly ? "dispatch.route_validate" : options.dryRun ? "dispatch.route_dry_run" : "dispatch.route", () => fetchRuntimeApiApp(
        internalRequest,
        withOperationDispatchPrincipal(env, principal, {
          confirmed: options.confirmedBy !== undefined,
          dryRun: options.dryRun === "native",
          validateOnly: options.validateOnly === true,
          ...(options.moneyFieldsChanged ? { moneyFieldsChanged: options.moneyFieldsChanged } : {}),
          ...(options.approvalId ? { approvalId: options.approvalId } : {}),
          ...(change ? { change } : {}),
          ...(auditEventId ? { auditEventId } : {}),
        }),
        ctx,
      ), traceLabel);
    } catch {
      throw new AgentDispatchError(
        "operation_dispatch_failed",
        "Operation dispatch is temporarily unavailable",
        502,
      );
    }
    if (options.validateOnly && response.ok) {
      // 204 is the boundary's "valid"; any other success would mean the route ran.
      if (response.status !== 204) {
        throw new AgentDispatchError("validate_only_unsupported", "The operation ran instead of validating", 500);
      }
      return { operationId: operation.operationId, status: 204, ok: true, requestId, contentType: null, data: null };
    }
    auditStatus = response.status;
    auditOutcome = response.ok ? "success" : response.status === 401 || response.status === 403
      ? "denied"
      : "failed";

    if (operation.artifactOutput) {
      if (!response.ok) {
        // Error bodies from export routes may contain sensitive implementation
        // details and are not useful as artifacts.
        return {
          operationId: operation.operationId,
          status: response.status,
          ok: false,
          requestId,
          contentType: response.headers.get("Content-Type"),
          data: null,
          redacted: true,
        };
      }
      if (principal.kind !== "agent") {
        throw new AgentDispatchError("artifact_unsupported", "Artifact output needs an agent connection", 409);
      }
      const artifact = await stageAgentArtifact(operation, response, principal, env, { inline: options.inlineArtifact === true });
      return {
        operationId: operation.operationId,
        status: response.status,
        ok: true,
        requestId,
        contentType: artifact.mediaType,
        data: null,
        artifact,
      };
    }

    let answer: { text: string; contentType: string | null };
    try {
      answer = await tracePhase("dispatch.read_response", () => readBoundedResponse(
        response,
        clampAgentResultBytes(operation.maxResponseBytes, operation.operationId),
      ), traceLabel);
    } catch (error) {
      // The write already committed: an answer too long to carry is left out, never a
      // failure the agent would repeat. A one-time secret is still a failure (it is lost).
      const committed = response.ok && operation.risk !== "read" && !operation.oneTimeSecretOutput && !operation.sensitiveOutput;
      if (!(committed && error instanceof AgentDispatchError && error.code === "response_too_large")) throw error;
      return {
        operationId: operation.operationId,
        status: response.status,
        ok: true,
        requestId,
        contentType: response.headers.get("Content-Type"),
        data: null,
        answerOmitted: true,
      };
    }
    const { text, contentType } = answer;
    if (auditEventId && response.ok) answerText = text;
    const wait = response.ok ? undefined : retryAfterMs(response);
    const output = operation.exposure === "continuation" && operation.sensitiveOutput
      ? shapeSensitiveContinuation(operation, response.ok, text, contentType, env)
      : shapeAgentOperationOutput(operation, response.ok, text, contentType);
    // What a merchant's agent reads: buyer-written values labelled untrusted
    // (mcp/untrusted.ts). An app reads its own projection of the same body.
    if (principal.kind === "agent" && response.ok && output.data != null && !("oneTimeSecret" in output && output.oneTimeSecret)) {
      output.data = labelUntrustedResponse(operation, output.data);
    }

    return {
      operationId: operation.operationId,
      status: response.status,
      ok: response.ok,
      requestId,
      contentType,
      ...(wait !== undefined ? { retryAfterMs: wait } : {}),
      ...(response.headers.get("Idempotent-Replayed") === "true" ? { replayed: true as const } : {}),
      ...output,
    };
  } catch (error) {
    const dispatchError = error instanceof AgentDispatchError
      ? error
      : error instanceof AgentArtifactDeliveryError
        ? new AgentDispatchError(error.code, error.message, error.status)
      : new AgentDispatchError("operation_failed", "Operation execution failed", 500);
    auditStatus = dispatchError.status;
    auditOutcome = dispatchError.status === 401 || dispatchError.status === 403
      ? "denied"
      : "failed";
    auditErrorClass = dispatchError.code;
    throw dispatchError;
  } finally {
    try {
      // A validation check is not a call: the call it precedes is audited.
      const attribution = auditEventId && authority.writeAttribution
        ? await tracePhase("dispatch.attribution", () => authority.writeAttribution!(principal, env, options.approvalId ?? null), traceLabel)
        : null;
      // The W3C trace id the MCP client sent links its trace to this row (mcp/trace.ts).
      const w3cTraceId = currentMcpW3cTraceId();
      if (!options.validateOnly) await tracePhase("dispatch.audit", async () => authority.writeAudit({
        ...authority.auditActor(principal),
        ...(auditEventId ? {
          eventId: auditEventId,
          resourceIds: agentWriteResourceIds(Object.values(input.path ?? {}), parseAnswer(answerText)),
        } : {}),
        operationId: operation.operationId,
        risk: operation.risk,
        outcome: auditOutcome,
        httpStatus: auditStatus,
        errorClass: auditErrorClass,
        durationMs: Date.now() - startedAt,
        requestId,
        idempotencyKeyHashPrefix: await hashIdempotencyPrefix(input.idempotencyKey),
        metadata: {
          transport: operation.transport,
          ...(options.confirmedBy ? { confirmedBy: options.confirmedBy } : {}),
          ...(options.dryRun ? { dryRun: true } : {}),
          ...(w3cTraceId ? { w3cTraceId } : {}),
          ...(attribution ?? {}),
          ...(change ?? {}),
          ...(authority.auditMetadata?.(principal) ?? {}),
        },
      }, env), traceLabel);
    } catch {
      // Never turn an already-committed domain operation into an apparent
      // execution failure because its secondary audit write was unavailable.
    }
  }
}
