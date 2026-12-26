import type { RoutePermission } from "@scalius/core/auth/rbac/route-permissions/shared";
import { GONE_OPERATIONS } from "@scalius/shared/gone";
import { MONEY_UNIT_SENTENCE, moneyMarkerOf } from "@scalius/shared/money-field";
import {
  buildAgentWorkflowCatalog,
  type AgentWorkflowCatalog,
} from "./agent-access/workflows";
import {
  AGENT_OPERATION_ID_PATTERN,
  buildAgentOperationManifest,
  type AgentOperationMetadata,
  type AgentOperationRbac,
} from "./openapi/agent-operation-manifest";
import { operationMetadata } from "./openapi/operation-registry";
import { takeOperationPolicy, type OperationPolicy } from "./openapi/route";

/**
 * Finalizes the `/api/v1` OpenAPI document.
 *
 * This module holds no operation policy: each route declares its permission,
 * agent row and "Use when" line (`openapi/route.ts`), and the metadata expands
 * from them. What stays here is the document-level seam: security schemes, the
 * shared error responses, the security requirement each route family uses,
 * operation-ID derivation for routes that do not declare one, and the
 * fail-closed fallback for a route that declares no policy yet.
 */

type OpenApiSecurityRequirement = Record<string, string[]>;

type OpenApiOperation = {
  operationId?: string;
  summary?: string;
  description?: string;
  security?: OpenApiSecurityRequirement[];
  responses?: Record<string, unknown>;
  "x-scalius-agent"?: AgentOperationMetadata;
  "x-scalius-rbac"?: AgentOperationRbac;
  [key: string]: unknown;
};

type OpenApiPathItem = Record<string, OpenApiOperation | unknown>;

export type OpenApiDocument = {
  components?: {
    securitySchemes?: Record<string, unknown>;
    [key: string]: unknown;
  };
  paths?: Record<string, OpenApiPathItem | unknown>;
  "x-scalius-workflows"?: AgentWorkflowCatalog;
  [key: string]: unknown;
};

const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

const SECURITY_SCHEMES = {
  apiTokenHeader: {
    type: "apiKey",
    in: "header",
    name: "X-API-Token",
    description: "Static service token used only to mint short-lived service JWTs through /auth/token.",
  },
  bearerAuth: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
    description: "Service JWT returned by /auth/token for protected API-to-API endpoints.",
  },
  adminSession: {
    type: "apiKey",
    in: "cookie",
    name: "better-auth.session_token",
    description: "Better Auth dashboard session cookie for admin/RBAC protected endpoints.",
  },
  scannerSession: {
    type: "apiKey",
    in: "cookie",
    name: "scanner_sid",
    description: "Limited scanner workflow cookie accepted only by exact inventory scanner endpoints.",
  },
  customerSession: {
    type: "apiKey",
    in: "cookie",
    name: "cs_tok",
    description: "Customer account session cookie for customer account endpoints.",
  },
  agentBearer: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "ScaliusAgentCredential",
    description: "Scoped PAT or CLI credential bound to a live agent grant.",
  },
} as const;

const ERROR_RESPONSE_CONTENT = {
  "application/json": {
    schema: {
      type: "object",
      required: ["success", "error"],
      properties: {
        success: { type: "boolean", enum: [false] },
        error: {
          type: "object",
          required: ["code", "message"],
          properties: {
            code: { type: "string" },
            message: { type: "string" },
            details: {},
          },
        },
      },
    },
  },
} as const;

const CONTRACT_ERROR_RESPONSES = {
  "409": {
    description: "Conflict",
    content: ERROR_RESPONSE_CONTENT,
  },
  "413": {
    description: "The request body is larger than this operation takes (`payload_too_large`, `details.maxBytes`)",
    content: ERROR_RESPONSE_CONTENT,
  },
  "503": {
    description: "Service unavailable",
    content: ERROR_RESPONSE_CONTENT,
  },
} as const;

const SCANNER_SECURITY: OpenApiSecurityRequirement[] = [
  { adminSession: [] },
  { scannerSession: [] },
];

const ADMIN_SECURITY: OpenApiSecurityRequirement[] = [{ adminSession: [] }];
const API_TOKEN_SECURITY: OpenApiSecurityRequirement[] = [{ apiTokenHeader: [] }];
const BEARER_SECURITY: OpenApiSecurityRequirement[] = [{ bearerAuth: [] }];
const CUSTOMER_SECURITY: OpenApiSecurityRequirement[] = [{ customerSession: [] }];
const AGENT_SECURITY: OpenApiSecurityRequirement[] = [{ agentBearer: [] }];
const ADMIN_OR_AGENT_SECURITY: OpenApiSecurityRequirement[] = [
  { adminSession: [] },
  { agentBearer: [] },
];
const SCANNER_ADMIN_OR_AGENT_SECURITY: OpenApiSecurityRequirement[] = [
  { adminSession: [] },
  { scannerSession: [] },
  { agentBearer: [] },
];

function normalizePath(path: string): string {
  const withoutBase = path.replace(/^\/api\/v1(?=\/|$)/, "");
  return withoutBase === "" ? "/" : withoutBase;
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isOperation(value: unknown): value is OpenApiOperation {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function operationAction(method: string, path: string): string {
  const segments = path.split("/").filter(Boolean);
  const terminal = segments.at(-1) ?? "root";
  const terminalIsParameter = /^\{[^}]+\}$/.test(terminal);
  if (method === "get") return terminalIsParameter ? "get" : `get_${terminal}`;
  if (method === "post") return terminalIsParameter ? "create" : terminal;
  if (method === "put") return terminalIsParameter ? "replace" : `replace_${terminal}`;
  if (method === "patch") return terminalIsParameter ? "update" : terminal;
  if (method === "delete") return terminalIsParameter ? "delete" : `delete_${terminal}`;
  return `${method}_${terminal}`;
}

function agentSurface(path: string): AgentOperationMetadata["surface"] {
  if (
    path === "/admin" ||
    path.startsWith("/admin/") ||
    path === "/cache" ||
    path.startsWith("/cache/")
  ) {
    return "dashboard";
  }
  if (
    path === "/agent-artifacts" ||
    path.startsWith("/agent-artifacts/") ||
    path === "/storefront/theme-preview/resolve" ||
    path === "/storefront/agent-continuations" ||
    path.startsWith("/storefront/agent-continuations/") ||
    path.startsWith("/agent-auth") ||
    path.startsWith("/auth") ||
    path === "/setup" ||
    path === "/meta"
  ) {
    return "system";
  }
  return "storefront";
}

function generatedOperationId(path: string, method: string): string {
  const surface = agentSurface(path);
  const withoutSurface = surface === "dashboard"
    ? path.replace(/^\/admin(?=\/|$)/, "")
    : path;
  const segments = withoutSurface
    .split("/")
    .filter(Boolean)
    .filter((segment) => !/^\{[^}]+\}$/.test(segment));
  const resource = (segments.length > 0 ? segments : ["root"])
    .map((segment) => segment
      .replace(/[^a-zA-Z0-9_]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, ""))
    .filter(Boolean)
    .join("_");
  const action = operationAction(method, path)
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "") || "run";
  const candidate = `${surface}.${resource}.${action}`.toLowerCase();
  if (!AGENT_OPERATION_ID_PATTERN.test(candidate)) {
    throw new Error(`Cannot derive stable operationId for ${method.toUpperCase()} ${path}.`);
  }
  return candidate;
}

/**
 * Fail-closed metadata for a route that declares neither `agent` nor `when`. It
 * is deliberately generic so `assertNoGenericPendingAgentOperations()` rejects
 * the generated manifest until the route says who may call it.
 */
function excludedMetadata(path: string, method: string): AgentOperationMetadata {
  const surface = agentSurface(path);
  const internalStorefrontContinuation =
    path === "/storefront/agent-continuations" ||
    path.startsWith("/storefront/agent-continuations/");
  return {
    surface,
    exposure: "excluded",
    stability: "internal",
    principals: internalStorefrontContinuation
      ? ["internal"]
      : surface === "storefront"
        ? ["visitor"]
        : ["admin"],
    risk: method === "get" || method === "head" ? "read" : "write",
    openWorld: false,
    idempotency: "none",
    revision: "none",
    batch: "forbidden",
    transport: "json",
    maximumResponseBytes: 65_536,
    maxRequestBytes: 1024 * 1024,
    sensitiveOutput: false,
    oneTimeSecretOutput: false,
    exclusionReason: internalStorefrontContinuation
      ? "Internal service-JWT browser continuation bridge; use the protected context continuation operations."
      : "Pending operation-specific parity, authority, and output review.",
    dryRun: "none",
    confirmation: "none",
  };
}

function operationRbac(path: string, { permission, appPermission, optionPermissions }: Pick<OperationPolicy, "permission" | "appPermission" | "optionPermissions">): AgentOperationRbac {
  if (path === "/agent-artifacts" || path.startsWith("/agent-artifacts/")) {
    return { type: "agentGrant" };
  }
  if (path === "/storefront/theme-preview/resolve") {
    return { type: "unmapped" };
  }
  if (
    path === "/storefront/agent-continuations" ||
    path.startsWith("/storefront/agent-continuations/")
  ) {
    return { type: "unmapped" };
  }
  if (path === "/agent-auth/revoke") {
    return { type: "agentGrant" };
  }
  if (
    path === "/storefront/agent-contexts" ||
    path.startsWith("/storefront/agent-contexts/")
  ) {
    return { type: "agentGrant" };
  }
  const dashboardPath =
    path === "/admin" ||
    path.startsWith("/admin/") ||
    path === "/cache" ||
    path.startsWith("/cache/");
  if (!dashboardPath) {
    return { type: "public" };
  }
  if (!permission) return { type: "unmapped" };
  const routePermission: RoutePermission = typeof permission === "string" ? { permission } : permission;
  const options = {
    ...(appPermission ? { app: appPermission } : {}),
    ...(optionPermissions ? { options: { ...optionPermissions } } : {}),
    ...(routePermission.orOfApp ? { orOfApp: true as const } : {}),
  };
  if (routePermission.allowAnyAdmin) return { type: "allowAnyAdmin" };
  if (routePermission.permission) {
    return { type: "permission", permission: routePermission.permission, ...options };
  }
  if (routePermission.anyOf) {
    return { type: "anyOf", permissions: [...routePermission.anyOf].sort(), ...options };
  }
  if (routePermission.allOf) {
    return { type: "allOf", permissions: [...routePermission.allOf].sort(), ...options };
  }
  return { type: "unmapped" };
}

function assertRequiredMutationBody(operation: OpenApiOperation, operationId: string): void {
  const metadata = operation["x-scalius-agent"];
  if (
    metadata?.exposure !== "execute" ||
    metadata.risk === "read" ||
    !("requestBody" in operation)
  ) {
    return;
  }
  const requestBody = operation.requestBody;
  if (!isOperation(requestBody) || requestBody.required !== true) {
    throw new Error(`${operationId} has a request body that is not marked required.`);
  }
}

function isScannerEndpoint(path: string, method: string): boolean {
  return (
    (method === "get" && path === "/admin/inventory/scanner/lookup") ||
    (method === "post" && path === "/admin/inventory/stock-adjust") ||
    (method === "post" && path === "/admin/inventory/stock-set")
  );
}

function isCustomerSessionEndpoint(path: string): boolean {
  return (
    path === "/customer-auth/me" ||
    path === "/customer-auth/logout" ||
    path === "/customer-auth/profile" ||
    path.startsWith("/customer-auth/orders")
  );
}

function securityForOperation(path: string, method: string): OpenApiSecurityRequirement[] | null {
  if (isScannerEndpoint(path, method)) return SCANNER_SECURITY;
  if (path === "/auth/token") return API_TOKEN_SECURITY;
  if (isCustomerSessionEndpoint(path)) return CUSTOMER_SECURITY;
  if (path === "/agent-artifacts" || path.startsWith("/agent-artifacts/")) {
    return AGENT_SECURITY;
  }
  if (
    path === "/storefront/agent-continuations" ||
    path.startsWith("/storefront/agent-continuations/")
  ) {
    return BEARER_SECURITY;
  }
  if (path === "/agent-auth/revoke") return AGENT_SECURITY;
  // The private preview token is the request-body proof; it is not an HTTP
  // authentication scheme and therefore has an explicit empty requirement.
  if (path === "/storefront/theme-preview/resolve") return [];
  if (
    path === "/storefront/agent-contexts" ||
    path.startsWith("/storefront/agent-contexts/")
  ) {
    return AGENT_SECURITY;
  }
  if (path === "/admin" || path.startsWith("/admin/")) return ADMIN_SECURITY;
  if (path === "/cache" || path.startsWith("/cache/")) return ADMIN_SECURITY;
  return null;
}

function documentedContractStatuses(path: string, method: string): Array<keyof typeof CONTRACT_ERROR_RESPONSES> {
  const statuses: Array<keyof typeof CONTRACT_ERROR_RESPONSES> = [];

  if (method === "post" && path === "/setup") statuses.push("409", "503");
  if (method === "post" && path === "/admin/rbac/roles") statuses.push("409");
  if (method === "delete" && path === "/admin/rbac/roles/{id}") statuses.push("409");
  if (method === "post" && path === "/admin/rbac/user-roles") statuses.push("409");
  if (
    method === "post" &&
    /^\/payment\/[^/]+\/session$/.test(path)
  ) {
    statuses.push("409", "503");
  }
  // A buyer's staged files are capped until they are sent or ordered:
  // `attachments_pending` and `uploads_pending`.
  if (method === "post" && (path === "/orders/uploads" || /attachments$/.test(path))) statuses.push("409");

  return statuses;
}

function applySecuritySchemes(spec: OpenApiDocument): void {
  spec.components ??= {};
  spec.components.securitySchemes = {
    ...(spec.components.securitySchemes ?? {}),
    ...SECURITY_SCHEMES,
  };
}

/**
 * Every stable mutation takes the optional header (routes/admin/idempotency.ts
 * replays its first response); the shared middleware reads it, so the
 * contract states it here once, in one shape, replacing a route's own.
 */
function documentIdempotencyKeyHeader(operation: OpenApiOperation): void {
  const parameters = (Array.isArray(operation.parameters) ? operation.parameters as Record<string, unknown>[] : [])
    .filter((parameter) => !(parameter.in === "header" && String(parameter.name).toLowerCase() === "idempotency-key"));
  operation.parameters = [...parameters, {
    schema: { type: "string", pattern: "^[\\x20-\\x7E]{8,200}$", minLength: 8, maxLength: 200 },
    required: false,
    description: "Retry key (8 to 200 printable characters): repeating the request with it within 24 hours returns the first response (Idempotent-Replayed: true) instead of acting twice.",
    name: "idempotency-key",
    in: "header",
  }];
}

/**
 * The tiers, stated once at the document level (operation-registry/README.md):
 * each operation carries its own in `x-scalius-agent.stability`.
 */
export const API_STABILITY = {
  stable: "The frozen app API (v2.0): resource-shaped dashboard operations, the only ones an app may call. They change only additively.",
  beta: "May change in any release: the dashboard's own projections and editor flows, and every storefront operation. The headless storefront contract stabilises in a later 2.x.",
  internal: "Private: staff, team, agent access, security, webhooks and app management.",
} as const;

function applyApiStability(spec: OpenApiDocument): void {
  const info = (spec.info && typeof spec.info === "object" ? spec.info : {}) as Record<string, unknown>;
  const note = "v2.0 locks the app API only (x-scalius-agent.stability: stable); the storefront API is beta.";
  const description = typeof info.description === "string" ? info.description : "";
  spec.info = {
    ...info,
    description: description.includes(note) ? description : [description, note].filter(Boolean).join(" "),
    "x-scalius-stability": API_STABILITY,
    "x-scalius-gone": GONE_OPERATIONS,
  };
}

function applyOperationContract(spec: OpenApiDocument): void {
  if (!spec.paths) return;

  for (const [rawPath, pathItem] of Object.entries(spec.paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;

    const path = normalizePath(rawPath);
    for (const [rawMethod, operation] of Object.entries(pathItem)) {
      const method = rawMethod.toLowerCase();
      if (!HTTP_METHODS.has(method) || !isOperation(operation)) continue;

      const security = securityForOperation(path, method);
      if (security && !hasOwn(operation, "security")) {
        operation.security = security;
      }

      const statuses = documentedContractStatuses(path, method);
      // Every route's body is bounded (runtime/route-limits.ts ROUTE_BODY_RULES).
      if (hasOwn(operation, "requestBody")) statuses.push("413");
      if (statuses.length > 0) {
        operation.responses ??= {};
        for (const status of statuses) {
          operation.responses[status] ??= CONTRACT_ERROR_RESPONSES[status];
        }
      }

      const operationId = operation.operationId ?? generatedOperationId(path, method);
      const { permission, appPermission, optionPermissions, agent, when } = takeOperationPolicy(operation);
      const rbac = operationRbac(path, { permission, appPermission, optionPermissions });
      const metadata = agent || when
        ? operationMetadata(operationId, method, { agent, when }, rbac)
        : excludedMetadata(path, method);
      if (
        (metadata.exposure === "execute" || metadata.exposure === "continuation") &&
        metadata.surface === "dashboard"
      ) {
        operation.security = isScannerEndpoint(path, method)
          ? SCANNER_ADMIN_OR_AGENT_SECURITY
          : ADMIN_OR_AGENT_SECURITY;
      }
      if (metadata.stability === "stable" && metadata.risk !== "read") documentIdempotencyKeyHeader(operation);
      operation.operationId ??= operationId;
      operation["x-scalius-agent"] ??= metadata;
      operation["x-scalius-rbac"] ??= rbac;
      // OpenAPI has no root security requirement. Make intentional public
      // access explicit instead of relying on the implicit empty default.
      // Proof-bearing receipt/payment endpoints still document their proof
      // headers and bodies independently; they do not use an auth scheme.
      if (!hasOwn(operation, "security") && operation["x-scalius-rbac"]?.type === "public") {
        operation.security = [];
      }
      if (
        metadata.exposure === "execute" &&
        metadata.risk !== "read" &&
        "requestBody" in operation &&
        isOperation(operation.requestBody)
      ) {
        // @hono/zod-openapi currently omits this OpenAPI flag unless each
        // route repeats it. Executable agent mutations make the contract
        // explicit at the single finalization seam.
        operation.requestBody.required ??= true;
      }
      assertRequiredMutationBody(operation, operation.operationId);
    }
  }

  // This validates identity uniqueness, metadata shape, surface prefixes, and
  // RBAC structure on every finalized contract. The returned catalog is built
  // separately so OpenAPI serving never depends on generated runtime state.
  buildAgentOperationManifest(spec);
}

/**
 * Hono's OpenAPI 3.0 serializer represents unconstrained Zod values as the
 * schema fragment `{ nullable: true }`. `nullable` modifies a declared type in
 * OpenAPI 3.0 and is not a schema by itself, so validators correctly reject
 * that fragment. An empty schema is the accurate OpenAPI 3.0 representation
 * of the same unconstrained value (including null).
 */
function normalizeUnconstrainedOpenApiSchemas(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) normalizeUnconstrainedOpenApiSchemas(item);
    return;
  }
  if (!value || typeof value !== "object") return;

  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length === 1 &&
    record.nullable === true
  ) {
    delete record.nullable;
    return;
  }
  // `z.null()` in a union is written as a `{ nullable: true }` option. In
  // OpenAPI 3.0 null is `nullable` on the union itself: an option of its own
  // would read as "anything" (an empty schema) and match every value. A shared
  // component that may be null (`z.union([Named, z.null()])`, since
  // `.nullable()` on a named schema would make the component itself
  // nullable) is OpenAPI 3.0's nullable reference: `allOf` with `nullable`.
  for (const key of ["anyOf", "oneOf"] as const) {
    const options = record[key];
    if (!Array.isArray(options)) continue;
    const isNull = (option: unknown) =>
      Boolean(option) && typeof option === "object" && Object.keys(option as object).length === 1 && (option as { nullable?: unknown }).nullable === true;
    const rest = options.filter((option) => !isNull(option));
    if (rest.length === options.length || rest.length === 0) continue;
    record.nullable = true;
    const only = rest.length === 1 ? rest[0] as Record<string, unknown> : null;
    if (only && typeof only.$ref === "string" && Object.keys(only).length === 1) {
      delete record[key];
      record.allOf = [only];
    } else {
      record[key] = rest;
    }
  }
  for (const item of Object.values(record)) {
    normalizeUnconstrainedOpenApiSchemas(item);
  }
}

/**
 * `@asteasolutions/zod-to-openapi` writes a Zod regex as `regex.toString()`
 * with only the slashes trimmed, so `/^[A-Z]{3}$/u` becomes `^[A-Z]{3}$/u`, a
 * pattern no value can match. OpenAPI `pattern` is the bare ECMA-262 source:
 * strip the trailing `/<flags>` once here, for every generated document.
 */
export function stripRegexFlagsFromPatterns(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) stripRegexFlagsFromPatterns(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.pattern === "string") record.pattern = record.pattern.replace(/(?<!\\)\/[dgimsuvy]+$/u, "");
  for (const item of Object.values(record)) stripRegexFlagsFromPatterns(item);
}

/**
 * Every field marked `x-scalius-money` (`minorMoney`, `majorMoney`) says its
 * unit in its description too, in one wording, for readers that skip
 * extensions; a description that already names the unit is kept.
 */
export function describeMoneyUnits(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) describeMoneyUnits(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  const marker = moneyMarkerOf(record);
  if (marker) {
    const description = typeof record.description === "string" ? record.description.trim() : "";
    if (!/\b(?:minor|major) units\b/i.test(description)) {
      const sentence = `${MONEY_UNIT_SENTENCE[marker.unit]} of the ${marker.currency === "named" ? "named" : marker.currency} currency.`;
      record.description = description ? `${description}${/[.!?]$/.test(description) ? "" : "."} ${sentence}` : sentence;
    }
  }
  for (const item of Object.values(record)) describeMoneyUnits(item);
}

export function finalizeOpenApiContract<T extends { components?: unknown; paths?: unknown }>(spec: T): T {
  const document = spec as OpenApiDocument;
  applyApiStability(document);
  applySecuritySchemes(document);
  applyOperationContract(document);
  normalizeUnconstrainedOpenApiSchemas(document);
  stripRegexFlagsFromPatterns(document);
  describeMoneyUnits(document);
  document["x-scalius-workflows"] = buildAgentWorkflowCatalog(
    buildAgentOperationManifest(document),
    { componentSchemas: document.components?.schemas as Record<string, unknown> | undefined },
  );
  return spec;
}
