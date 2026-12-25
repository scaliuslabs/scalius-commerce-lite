import { AGENT_COMPONENT_SCHEMAS, AGENT_OPERATIONS_BY_ID, AGENT_WORKFLOW_CATALOG } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";
import {
  referencedComponentSchemas,
  resolveComponentSchemaRef,
} from "@scalius/shared/openapi-schema-refs";
import { loadAgentAccessBackend } from "../backend";
import { AgentDispatchError } from "../dispatch-error";
import { requiresOptInGrantScope } from "../grant-scopes";
import { isAgentRiskAllowed } from "../types";
import type { AgentResource, AgentPrincipal } from "../types";

export function isMcpOperationExposure(operation: AgentOperationManifestEntry): boolean {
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
    const close = closeOperationIds(operationId, surface);
    return new AgentDispatchError("operation_not_found", `No operation has the id ${operationId.slice(0, 120)}.${close.length > 0 ? ` Close ids: ${close.join(", ")}.` : ""}`, 404);
  }
  if (operation.surface !== surface) {
    return new AgentDispatchError("wrong_resource", `${operationId} runs on the ${operation.surface} connection; this is the ${surface} one.`, 403);
  }
  if (!isMcpOperationExposure(operation)) {
    const why = operation.exclusionReason ?? (operation.transport === "multipart"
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
    next: `Describe the steps for their inputs: scalius_describe ${JSON.stringify(own.slice(0, 5))}${own.length > 5 ? " (5 at a time)" : ""}${answerable ? ", or ask the question with scalius_answer, which runs this workflow in one call" : ""}.`,
  };
}

function summarizeOperation(operation: AgentOperationManifestEntry) {
  return {
    operationId: operation.operationId,
    summary: operation.summary,
    tags: operation.tags,
    stability: operation.stability,
    risk: operation.risk,
    exposure: operation.exposure,
    idempotency: operation.idempotency,
    revision: operation.revision,
    batch: operation.batch,
    transport: operation.transport,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const MAX_COMPACT_SCHEMA_DEPTH = 7;

/** A schema node with a shared component reference resolved (shallow). */
function schemaNode(value: unknown): unknown {
  return resolveComponentSchemaRef(value, AGENT_COMPONENT_SCHEMAS);
}

function compactSchemaType(schema: Record<string, unknown>): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((value): value is string => typeof value === "string");
    if (types.length > 0) return types.join("|");
  }
  if (Array.isArray(schema.enum)) return "enum";
  if (schema.const !== undefined) return "literal";
  if (Array.isArray(schema.oneOf)) return "oneOf";
  if (Array.isArray(schema.anyOf)) return "anyOf";
  return "unknown";
}

function compactSchemaDetails(node: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const resolved = schemaNode(node);
  const schema = isRecord(resolved) ? resolved : node;
  const items = schemaNode(schema.items);
  const itemSchema = isRecord(items) ? items : null;
  const alternatives = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : [];
  return {
    type: compactSchemaType(schema),
    ...(typeof schema.description === "string"
      ? { description: schema.description.slice(0, 240) }
      : {}),
    ...(schema.nullable === true ? { nullable: true } : {}),
    ...(Array.isArray(schema.enum) && schema.enum.length <= 20 ? { enum: schema.enum } : {}),
    ...(schema.const !== undefined ? { value: schema.const } : {}),
    ...(typeof schema.format === "string" ? { format: schema.format } : {}),
    ...(typeof schema.pattern === "string" ? { pattern: schema.pattern } : {}),
    ...(typeof schema.minLength === "number" ? { minLength: schema.minLength } : {}),
    ...(typeof schema.maxLength === "number" ? { maxLength: schema.maxLength } : {}),
    ...(typeof schema.minimum === "number" ? { minimum: schema.minimum } : {}),
    ...(typeof schema.maximum === "number" ? { maximum: schema.maximum } : {}),
    ...(typeof schema.minItems === "number" ? { minItems: schema.minItems } : {}),
    ...(typeof schema.maxItems === "number" ? { maxItems: schema.maxItems } : {}),
    ...(schema.default !== undefined ? { default: schema.default } : {}),
    ...(itemSchema ? {
      itemsType: compactSchemaType(itemSchema),
      ...(depth < MAX_COMPACT_SCHEMA_DEPTH && compactSchemaType(itemSchema) === "object"
        ? { items: compactSchema(itemSchema, depth + 1) }
        : {}),
    } : {}),
    ...(depth < MAX_COMPACT_SCHEMA_DEPTH && alternatives.length > 0 && alternatives.length <= 4
      ? { variants: alternatives.map((candidate) => compactSchema(candidate, depth + 1)) }
      : {}),
  };
}

function compactSchema(node: unknown, depth = 0): Record<string, unknown> {
  const schema = schemaNode(node);
  if (!isRecord(schema)) return { type: "unknown" };
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((field): field is string => typeof field === "string")
      : [],
  );
  const fields = depth < MAX_COMPACT_SCHEMA_DEPTH && isRecord(schema.properties)
    ? Object.entries(schema.properties).map(([name, value]) => ({
      name,
      required: required.has(name),
      ...compactSchema(isRecord(value) ? value : {}, depth + 1),
    }))
    : null;
  return {
    ...compactSchemaDetails(schema, depth),
    ...(fields ? { fields } : {}),
  };
}

function compactInputContract(inputSchema: unknown) {
  if (!isRecord(inputSchema)) return null;
  const parameters = Array.isArray(inputSchema.parameters) ? inputSchema.parameters : [];
  const parameter = (location: "path" | "query") => parameters.flatMap((candidate) => {
    if (!isRecord(candidate) || candidate.in !== location || typeof candidate.name !== "string") return [];
    const schema = isRecord(candidate.schema) ? candidate.schema : {};
    return [{
      name: candidate.name,
      required: candidate.required === true,
      ...compactSchemaDetails(schema),
      ...(typeof candidate.description === "string" ? { description: candidate.description } : {}),
    }];
  });
  const requestBody = isRecord(inputSchema.requestBody) ? inputSchema.requestBody : null;
  const content = requestBody && isRecord(requestBody.content) ? requestBody.content : null;
  const contentTypes = content ? Object.keys(content) : [];
  const jsonMedia = content && isRecord(content["application/json"])
    ? content["application/json"]
    : null;
  const jsonSchema = jsonMedia ? schemaNode(jsonMedia.schema) : null;
  const bodySchema = isRecord(jsonSchema) ? jsonSchema : null;
  const properties = bodySchema && isRecord(bodySchema.properties)
    ? Object.keys(bodySchema.properties)
    : [];
  const required = bodySchema && Array.isArray(bodySchema.required)
    ? bodySchema.required.filter((value): value is string => typeof value === "string")
    : [];
  return {
    path: parameter("path"),
    query: parameter("query"),
    body: requestBody
      ? {
        required: requestBody.required === true,
        contentTypes,
        requiredProperties: required,
        optionalProperties: properties.filter((name) => !required.includes(name)),
        content: content
          ? Object.entries(content).map(([mediaType, declaration]) => ({
            mediaType,
            schema: compactSchema(isRecord(declaration) ? declaration.schema : null),
          }))
          : [],
      }
      : null,
  };
}

export function describeOperation(operation: AgentOperationManifestEntry, full: true): ReturnType<typeof describeOperationFull>;
export function describeOperation(operation: AgentOperationManifestEntry, full?: false): ReturnType<typeof describeOperationCompact>;
export function describeOperation(operation: AgentOperationManifestEntry, full = false) {
  return full ? describeOperationFull(operation) : describeOperationCompact(operation);
}

function describeOperationCompact(operation: AgentOperationManifestEntry) {
  const description = {
    ...summarizeOperation(operation),
    description: operation.description ?? null,
    method: operation.method,
    pathTemplate: operation.pathTemplate,
    principals: operation.principals,
    openWorld: operation.openWorld,
    maxResponseBytes: operation.maxResponseBytes,
    maxRequestBytes: operation.maxRequestBytes,
    sensitiveOutput: operation.sensitiveOutput,
    oneTimeSecretOutput: operation.oneTimeSecretOutput,
    requiredClientAction: operation.requiredClientAction,
    artifactOutput: operation.artifactOutput,
    continuationOutput: operation.continuationOutput,
    rbac: operation.rbac,
    inputContract: compactInputContract(operation.inputSchema),
    input: {
      path: "Object containing only named path-template parameters",
      query: "Object containing query keys and primitive values or arrays",
      body: "JSON body when the operation contract permits it",
      idempotencyKey: "Required or optional only as declared by idempotency",
    },
  };
  return description;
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
 * The full description: the operation's exact schemas, and the shared
 * schemas they refer to (`bundleComponentSchemas`): small ones inline under
 * `components.schemas`, large ones as `componentResources` to read once.
 */
function describeOperationFull(operation: AgentOperationManifestEntry) {
  // The exact schemas replace the compact input contract: the same facts,
  // stated once, so a large write (the whole theme document) fits one result.
  const { inputContract: _inputContract, ...compact } = describeOperationCompact(operation);
  return {
    ...compact,
    inputSchema: operation.inputSchema,
    outputSchema: operation.outputSchema,
    ...bundleComponentSchemas([operation.inputSchema, operation.outputSchema]),
  };
}
