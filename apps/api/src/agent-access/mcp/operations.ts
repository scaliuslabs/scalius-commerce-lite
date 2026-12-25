import { AGENT_COMPONENT_SCHEMAS, AGENT_OPERATIONS_BY_ID, AGENT_WORKFLOW_CATALOG } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";
import { goneOperationSentence } from "@scalius/shared/gone";
import { referencedComponentSchemas } from "@scalius/shared/openapi-schema-refs";
import { loadAgentAccessBackend } from "../backend";
import { AgentDispatchError } from "../dispatch-error";
import { requiresOptInGrantScope } from "../grant-scopes";
import { isAgentRiskAllowed } from "../types";
import type { AgentResource, AgentPrincipal } from "../types";

export function isMcpOperationExposure(operation: AgentOperationManifestEntry): boolean {
  // One only an app may call refuses every agent.
  if (operation.principals.includes("app")) return false;
  // A multipart operation is the CLI's (it sends local files); an MCP tool
  // call cannot carry the form, so it is not offered there.
  return (operation.exposure === "execute" ||
    operation.exposure === "continuation") && operation.transport !== "multipart";
}

function authorizationInput(operation: AgentOperationManifestEntry) {
  return {
    rbac: operation.rbac,
    risk: operation.risk,
    surface: operation.surface,
    exposure: operation.exposure,
    principals: operation.principals,
  };
}

export async function getAuthorizedOperation(
  operationId: string,
  surface: AgentResource,
  principal: AgentPrincipal,
): Promise<AgentOperationManifestEntry | null> {
  const operation = AGENT_OPERATIONS_BY_ID[operationId];
  if (!operation || operation.surface !== surface || !isMcpOperationExposure(operation)) {
    return null;
  }
  const backend = await loadAgentAccessBackend();
  return (await backend.authorizeOperation(principal, authorizationInput(operation)))
    ? operation
    : null;
}

/** Ids an agent may have meant: the surface's own operations sharing the most words with the id it sent. */
function closeOperationIds(operationId: string, surface: AgentResource): string[] {
  const words = new Set(operationId.toLowerCase().split(/[._]/).filter((word) => word !== surface));
  return Object.values(AGENT_OPERATIONS_BY_ID)
    .filter((operation) => operation.surface === surface && isMcpOperationExposure(operation))
    .map((operation) => ({ id: operation.operationId, shared: operation.operationId.split(/[._]/).filter((word) => words.has(word)).length }))
    .filter(({ shared }) => shared > 0 && shared * 2 >= words.size)
    .sort((left, right) => right.shared - left.shared || left.id.length - right.id.length || left.id.localeCompare(right.id))
    .slice(0, 3)
    .map(({ id }) => id);
}

/**
 * Why `getAuthorizedOperation` gave none, so the agent tells the owner the
 * truth instead of guessing another id: no such operation, one only a person
 * does in the dashboard (with the registry's reason), one on the other
 * connection, or one this connection was not given.
 */
export function operationRefusal(operationId: string, surface: AgentResource, principal: AgentPrincipal): AgentDispatchError {
  const operation = Object.hasOwn(AGENT_OPERATIONS_BY_ID, operationId) ? AGENT_OPERATIONS_BY_ID[operationId] : undefined;
  if (!operation || (operation.surface !== "dashboard" && operation.surface !== "storefront")) {
    const gone = goneOperationSentence(operationId);
    if (gone) return new AgentDispatchError("operation_not_found", gone, 404);
    const close = closeOperationIds(operationId, surface);
    return new AgentDispatchError("operation_not_found", `No operation has the id ${operationId.slice(0, 120)}.${close.length > 0 ? ` Close ids: ${close.join(", ")}.` : ""}`, 404);
  }
  if (operation.surface !== surface) {
    return new AgentDispatchError("wrong_resource", `${operationId} runs on the ${operation.surface} connection; this is the ${surface} one.`, 403);
  }
  if (!isMcpOperationExposure(operation)) {
    const why = operation.principals.includes("app") ? "only an app may call it." : operation.exclusionReason ?? (operation.transport === "multipart"
      ? "it sends files from a computer, which the Scalius CLI does."
      : "it is a signed-in person's own step in their browser.");
    return new AgentDispatchError("operation_not_for_agents", `No agent can run ${operationId}: ${why}`, 403);
  }
  if (!isAgentRiskAllowed(principal.riskCeiling, operation.risk)) {
    return new AgentDispatchError("operation_forbidden", `${operationId} is a ${operation.risk} operation; this connection goes up to ${principal.riskCeiling}.`, 403);
  }
  const permissions = operation.rbac.type === "permission" ? [operation.rbac.permission]
    : operation.rbac.type === "allOf" || operation.rbac.type === "anyOf" ? operation.rbac.permissions : [];
  const missing = permissions.filter((permission) => !principal.permissions.has(permission));
  const needed = (missing.length > 0 ? missing : permissions).slice(0, 4).join(operation.rbac.type === "anyOf" ? " or " : " and ");
  return new AgentDispatchError("operation_forbidden", operation.grantScope || requiresOptInGrantScope(operation.rbac)
    ? `${operationId} needs a Custom connection that was given ${needed}; no preset includes it.`
    : `${operationId} needs ${needed || "a Super Admin's connection"}, which this connection was not given.`, 403);
}

/**
 * A workflow id scalius_search returns (a reviewed route, or the workflow card
 * it runs), when this connection can run every step: what it does, its steps
 * in order (describe those for their inputs) and its rules. Null otherwise, so
 * an id search would never return reads as not found.
 */
export async function describeAuthorizedWorkflow(
  id: string,
  surface: AgentResource,
  principal: AgentPrincipal,
): Promise<Record<string, unknown> | null> {
  const routes = AGENT_WORKFLOW_CATALOG.routes.filter((route) => route.surface === surface);
  const route = routes.find((candidate) => candidate.id === id) ?? routes.find((candidate) => candidate.workflowId === id);
  if (!route) return null;
  // A dashboard workflow may verify on the storefront with a buyer read: that
  // step needs the storefront connection, as the search plan says.
  const storefrontVerification: string[] = [];
  for (const operationId of route.operationIds) {
    const step = AGENT_OPERATIONS_BY_ID[operationId];
    if (surface === "dashboard" && step?.surface === "storefront" && step.risk === "read" && isMcpOperationExposure(step)) {
      storefrontVerification.push(operationId);
      continue;
    }
    if (!(await getAuthorizedOperation(operationId, surface, principal))) return null;
  }
  const own = route.operationIds.filter((operationId) => !storefrontVerification.includes(operationId));
  const answerable = route.kind === "read" && route.workflowId !== undefined;
  return {
    id: route.id,
    kind: "workflow",
    title: route.title,
    purpose: route.summary,
    steps: own,
    ...(storefrontVerification.length > 0 ? { storefrontVerification } : {}),
    requiresFacts: route.requiresFacts,
    requiresConfirmation: route.requiresConfirmation,
    requiresVerification: route.requiresVerification,
    rules: route.rules,
    next: `Describe the steps for their inputs: scalius_describe ${JSON.stringify(own.slice(0, 5))}${own.length > 5 ? " (5 at a time)" : ""}${answerable ? `, or run it whole: scalius_answer ${JSON.stringify(route.id)}` : ""}.`,
  };
}

/** Where one shared schema is served on its own: `scalius://schemas/<name>`. */
export const COMPONENT_SCHEMA_RESOURCE_PREFIX = "scalius://schemas/";

/**
 * How many bytes of shared schemas a description carries inline. The
 * smallest come first; a larger one is linked as its own resource instead,
 * so a description is its operation's own schemas plus at most this much,
 * however many shared shapes (a theme document, a section list) grow.
 */
export const INLINE_COMPONENT_SCHEMA_BYTES = 12 * 1024;

/** The most a full description or a schema resource may hold: half of one agent result. */
export const FULL_DESCRIBE_MAX_BYTES = 32 * 1024;
/** What a schema resource's envelope (its name, the links to the rest) takes besides the schemas. */
const SCHEMA_RESOURCE_ENVELOPE_BYTES = 2 * 1024;

const schemaBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * The shared schemas `roots` refer to, split into those carried inline under
 * `components.schemas` (where `#/components/schemas/<name>` references point)
 * and those linked as `scalius://schemas/<name>` resources. `always` is
 * carried inline whatever its size (a schema resource carries itself).
 */
function bundleComponentSchemas(roots: unknown[], always?: string, budget = INLINE_COMPONENT_SCHEMA_BYTES) {
  const referenced = referencedComponentSchemas(roots, AGENT_COMPONENT_SCHEMAS);
  const sized = Object.entries(referenced)
    .map(([name, schema]) => ({ name, schema, bytes: schemaBytes(schema) }))
    .sort((left, right) => left.bytes - right.bytes || left.name.localeCompare(right.name));
  const schemas: Record<string, unknown> = {};
  const linked: Record<string, string> = {};
  let used = 0;
  for (const entry of sized) {
    if (entry.name === always || used + entry.bytes <= budget) {
      schemas[entry.name] = entry.schema;
      if (entry.name !== always) used += entry.bytes;
    } else {
      linked[entry.name] = `${COMPONENT_SCHEMA_RESOURCE_PREFIX}${entry.name}`;
    }
  }
  const sorted = <T,>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));
  return {
    ...(Object.keys(schemas).length > 0 ? { components: { schemas: sorted(schemas) } } : {}),
    ...(Object.keys(linked).length > 0 ? { componentResources: sorted(linked) } : {}),
  };
}

/**
 * One shared schema as its own resource: itself, plus the shared schemas it
 * refers to (bundled the same way), fewer inline when it is large itself, so
 * the resource stays within FULL_DESCRIBE_MAX_BYTES however they grow.
 */
export function describeComponentSchema(name: string) {
  if (!Object.hasOwn(AGENT_COMPONENT_SCHEMAS, name)) return null;
  const ref = { $ref: `#/components/schemas/${name}` };
  const own = schemaBytes(AGENT_COMPONENT_SCHEMAS[name as keyof typeof AGENT_COMPONENT_SCHEMAS]);
  const budget = Math.max(0, Math.min(INLINE_COMPONENT_SCHEMA_BYTES, FULL_DESCRIBE_MAX_BYTES - SCHEMA_RESOURCE_ENVELOPE_BYTES - own));
  return { name, schema: ref, ...bundleComponentSchemas([ref], name, budget) };
}

/**
 * One operation's exact contract: its words, its schemas, and the shared
 * schemas they refer to (`bundleComponentSchemas`): small ones inline under
 * `components.schemas`, large ones as `componentResources` to read once. How
 * the store routes, limits and authorizes it is not the agent's to use.
 */
export function describeOperation(operation: AgentOperationManifestEntry) {
  return {
    operationId: operation.operationId,
    purpose: operation.summary,
    ...(operation.description ?? operation.when ? { description: operation.description ?? operation.when } : {}),
    risk: operation.risk,
    stability: operation.stability,
    revision: operation.revision,
    idempotency: operation.idempotency,
    ...(operation.requiredClientAction ? { requiredClientAction: operation.requiredClientAction } : {}),
    ...(operation.oneTimeSecretOutput ? { oneTimeSecretOutput: true } : {}),
    inputSchema: operation.inputSchema,
    outputSchema: operation.outputSchema,
    ...bundleComponentSchemas([operation.inputSchema, operation.outputSchema]),
  };
}
