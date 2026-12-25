// What a route declares about its operation (`agent` and `when`,
// openapi/route.ts), expanded into the contract's `x-scalius-agent` metadata.
import type {
    AgentOperationBatch,
    AgentOperationExposure,
    AgentOperationHttpMethod,
    AgentOperationMetadata,
    AgentOperationPrincipal,
    AgentOperationRbac,
    AgentOperationRisk,
    AgentOperationStability,
    AgentOperationSurface,
} from "../agent-operation-manifest";
import { OBJECT_OPERATION_RESPONSE_MAX_BYTES } from "@scalius/shared/plugins/objects";
import type { OperationRegistryEntry } from "./entry";
import { STABLE_OPERATION_IDS } from "@scalius/shared/plugins/app-operations";

export type { OperationRegistryEntry } from "./entry";

const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 65_536;

/**
 * One checkout language is every checkout wording: about 90 KiB in Bangla,
 * whose letters take three bytes. What reaches the agent is still cut to its
 * own budget (agent-access/mcp/shape.ts); this only lets the answer be read.
 */
export const CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES = 128 * 1024;

/** The reviewed operations whose one record may be longer than 64 KiB. */
const WIDE_ANSWERS: Readonly<Record<string, number>> = {
  "objects.list": OBJECT_OPERATION_RESPONSE_MAX_BYTES,
  "objects.get": OBJECT_OPERATION_RESPONSE_MAX_BYTES,
  "objects.upsert": OBJECT_OPERATION_RESPONSE_MAX_BYTES,
  "dashboard.checkout_languages.list": CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES,
  "dashboard.checkout_languages.active_get": CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES,
  "dashboard.checkout_languages.get": CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES,
  "dashboard.checkout_languages.create": CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES,
  "dashboard.checkout_languages.update": CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES,
  "storefront.checkout_language.get_active": CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES,
};

/** The most bytes an operation may answer an agent with: 64 KiB, and more for the reviewed ones. */
export function operationResponseLimit(operationId?: string): number {
  return operationId !== undefined && Object.hasOwn(WIDE_ANSWERS, operationId) ? WIDE_ANSWERS[operationId]! : DEFAULT_MAX_RESPONSE_BYTES;
}

const DEFAULT_PRINCIPALS: Readonly<
  Record<AgentOperationSurface, readonly AgentOperationPrincipal[]>
> = {
  dashboard: ["admin"],
  storefront: ["visitor", "customer"],
  system: ["admin"],
};

/**
 * Who can call it: the surface's default, except a storefront operation only
 * an agent grant reaches (the agent contexts): such a grant resolves only for
 * a 2FA store administrator (agent-access/principal.ts), so its caller is an
 * admin, never a visitor or customer.
 */
function defaultPrincipals(surface: AgentOperationSurface, rbac: AgentOperationRbac | undefined): readonly AgentOperationPrincipal[] {
  return surface === "storefront" && rbac?.type === "agentGrant" ? ["admin"] : DEFAULT_PRINCIPALS[surface];
}

export function operationSurface(operationId: string): AgentOperationSurface {
  // Object records are named by their own noun, without the surface.
  if (operationId.startsWith("objects.")) return "dashboard";
  const prefix = operationId.split(".", 1)[0];
  if (prefix === "dashboard" || prefix === "storefront" || prefix === "system") {
    return prefix;
  }
  throw new Error(`${operationId} has no recognised surface prefix.`);
}

/** `GET`/`HEAD` routes read; every other method mutates. */
function methodRisk(method: string): AgentOperationRisk {
  const upper = method.toUpperCase();
  return upper === "GET" || upper === "HEAD" ? "read" : "write";
}

/**
 * Expands what a route declares about its operation into the full
 * `x-scalius-agent` metadata document.
 * Property order is the reviewed contract order and must stay stable: it is
 * serialized into the generated OpenAPI contract bytes.
 */
export function operationMetadata(
  operationId: string,
  method: AgentOperationHttpMethod | string,
  { agent: entry = {}, when }: { agent?: OperationRegistryEntry; when?: string },
  rbac?: AgentOperationRbac,
): AgentOperationMetadata {
  const surface = operationSurface(operationId);
  // The stable tier is the sealed app-name table (STABLE_APP_OPERATIONS).
  const sealed = STABLE_OPERATION_IDS.has(operationId);
  // v2.0 locks the app API only: the headless storefront contract is beta
  // until a later 2.x seals it (README.md beside this file).
  if (surface === "storefront" && sealed) {
    throw new Error(`${operationId}: the storefront API is beta; no storefront operation is stable.`);
  }
  if (sealed && entry.stability === "internal") throw new Error(`${operationId}: a sealed app operation cannot be internal.`);
  const exposure: AgentOperationExposure = entry.exposure ?? "execute";
  const stability: AgentOperationStability = sealed
    ? "stable"
    : entry.stability ?? (exposure === "execute" && surface !== "system" ? "beta" : "internal");
  const risk = entry.risk ?? methodRisk(method);
  const batch: AgentOperationBatch =
    entry.batch ??
    (exposure !== "execute" ? "forbidden" : risk === "read" ? "parallel" : "sequential");
  return {
    surface,
    exposure,
    stability,
    principals: [...(entry.principals ?? defaultPrincipals(surface, rbac))],
    risk,
    openWorld: entry.openWorld ?? false,
    // Every stable mutation takes an Idempotency-Key (README.md beside this file).
    idempotency: entry.idempotency ?? (stability === "stable" && risk !== "read" ? "supported" : "none"),
    revision: entry.revision ?? "none",
    batch,
    transport: entry.transport ?? "json",
    maximumResponseBytes: entry.limits?.response ?? DEFAULT_MAX_RESPONSE_BYTES,
    maxRequestBytes: entry.limits?.request ?? DEFAULT_MAX_REQUEST_BYTES,
    sensitiveOutput: entry.sensitive ?? false,
    oneTimeSecretOutput: entry.oneTimeSecret ?? false,
    ...(entry.clientAction ? { requiredClientAction: entry.clientAction } : {}),
    ...(entry.artifact ? { artifactOutput: entry.artifact } : {}),
    ...(entry.continuation ? { continuationOutput: entry.continuation } : {}),
    ...(exposure === "excluded" && entry.reason ? { exclusionReason: entry.reason } : {}),
    ...(exposure !== "excluded" && when ? { when } : {}),
    dryRun: entry.dryRun ?? "none",
    confirmation: entry.confirmation ?? (risk === "destructive" || risk === "financial" ? "required" : "none"),
    impact: entry.moneyFields ? "money_fields" : entry.impact ?? (risk === "financial" ? "money" : "none"),
    ...(entry.moneyFields ? { moneyFields: entry.moneyFields } : {}),
    ...(entry.grantScope ? { grantScope: entry.grantScope } : {}),
  };
}
