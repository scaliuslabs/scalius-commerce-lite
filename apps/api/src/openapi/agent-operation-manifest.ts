import type { AgentWorkflowCatalog } from "../agent-access/workflows/types";
import {
  inlineComponentSchemaRefs,
  referencedComponentSchemas,
  type ComponentSchemas,
} from "@scalius/shared/openapi-schema-refs";
import { isRecord } from "@scalius/shared/record";
import {
  operationResponseLimit,
  operationSurface,
} from "./operation-registry";

export const AGENT_OPERATION_ID_PATTERN =
  /^(?:(dashboard|storefront|system)(\.[a-z][a-z0-9_]*){2,}|objects\.(?:types\.(?:list|get|create|update|delete)|list|get|upsert|delete))$/;

const AGENT_OPERATION_HTTP_METHODS = [
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "TRACE",
] as const;

export type AgentOperationHttpMethod =
  (typeof AGENT_OPERATION_HTTP_METHODS)[number];

export type AgentOperationSurface = "dashboard" | "storefront" | "system";
export type AgentOperationExposure =
  | "execute"
  | "continuation"
  | "device"
  | "excluded";
/**
 * The app-API tier (operation-registry/entry.ts): apps call `stable`
 * operations only. Agents ignore it.
 */
export type AgentOperationStability = "stable" | "beta" | "internal";
export type AgentOperationPrincipal =
  | "admin"
  | "visitor"
  | "customer"
  | "app"
  | "internal";
export type AgentOperationRisk =
  | "read"
  | "write"
  | "destructive"
  | "financial"
  | "security";
export type AgentOperationIdempotency = "none" | "supported" | "required";
export type AgentOperationRevision = "none" | "optional" | "required";
export type AgentOperationBatch = "parallel" | "sequential" | "forbidden";
export type AgentOperationTransport =
  | "json"
  | "multipart"
  | "octet-stream"
  | "continuation";
/** How an agent previews a write: the route itself, a reviewed read, or not at all. */
export type AgentOperationDryRun = "native" | `preview:${string}` | "none";
/** Whether an agent must confirm the step before it runs (destructive and financial risk always do). */
type AgentOperationConfirmation = "required" | "none";
/**
 * `money`: the operation moves or forgoes money, or changes who is paid or
 * what is charged. `money_fields`: only some of its fields do
 * (`moneyFields`). `security`: it changes what code runs on the storefront,
 * where buyers are sent, or who receives store data.
 */
type AgentOperationImpact = "money" | "money_fields" | "security" | "none";
/** A write's money fields and where their stored values are read (operation-registry/entry.ts). */
export type AgentMoneyFields = {
  read?: string;
  readPath?: Record<string, string>;
  readQuery?: Record<string, string>;
  fields: Record<string, string | null>;
  /**
   * The write's preconditions (its revision, or the stored values it expects)
   * and where the read shows each: when every one is sent and equal, the
   * route's own check makes the comparison hold when the write lands.
   */
  preconditions?: Array<{ input: string; read: string }>;
  /**
   * The write can make a product, SKU or publication buyable (create it on
   * sale, activate, publish, restore): money when any condition holds, an
   * input value (`/body/isActive` true; `*` is any item; `any` any value at
   * all) or a value of the read (the product a new SKU joins is active).
   */
  buyable?: Array<{ input?: string; read?: string; equals?: Array<string | number | boolean>; any?: true }>;
  /**
   * A tag or segment write: money only when it touches a tag or segment that
   * net terms, a price list or a discount selects by. `tags` are the input
   * pointers holding tag lists (added, removed or set); `storedTagsOf` the
   * path parameter of the customer whose tags a set replaces; `segment` the
   * path parameter of the segment an edit changes.
   */
  references?: {
    tags?: string[];
    storedTagsOf?: string;
    segment?: string;
    /**
     * The collections whose members (or rules) the write changes: a path
     * parameter's name (the one collection an edit changes), or an input
     * pointer (`/body/collectionIds`) holding the ids a create joins.
     * `collectionWhen` the inputs that change them.
     */
    collection?: string;
    collectionWhen?: string[];
    /** Customer attributes the write can change, money only when a referenced segment reads one; `when` the inputs that must be sent. */
    customerAttributes?: { fields: string[]; when?: string[] };
  };
};
/** Opt-in grant scopes: reached only by a Custom grant, never by a preset. */
export type AgentOperationGrantScope = "customer_conversations" | "review_moderation";
const AGENT_OPERATION_GRANT_SCOPES: readonly AgentOperationGrantScope[] = [
  "customer_conversations",
  "review_moderation",
];
/** The registry's routing line ("Use when ..."), at most this long. */
const AGENT_OPERATION_WHEN_MAX_CHARS = 240;

export type AgentArtifactOutput = {
  mediaTypes: string[];
  disposition: "attachment" | "inline";
  filenamePolicy: "content-disposition";
  maxArtifactBytes: number;
  delivery: "direct-stream" | "authenticated-handle";
  /**
   * A staged artifact up to this many bytes also comes back in the tool
   * result, since most agent clients cannot fetch the authenticated link.
   * Without `inlineOnRequest` it always does: only for merchant-authored text
   * with no buyer input in it.
   */
  inlineMaxBytes?: number;
  /**
   * Inline only when the read asks (`inline: true`). The text then comes back
   * labelled `{"untrusted": ...}` unless the route answers
   * `X-Artifact-Buyer-Text: false`, so an export that names buyers never
   * reaches the agent unwrapped.
   */
  inlineOnRequest?: true;
};

/** The most an artifact may put inline in a tool result: a read's own largest budget. */
const AGENT_ARTIFACT_INLINE_MAX_BYTES = 65_536;
const AGENT_ARTIFACT_INLINE_MEDIA_TYPE_PATTERN = /^(?:text\/[a-z0-9.+-]+|application\/(?:[a-z0-9.-]+\+)?json)$/;

export type AgentContinuationOutput = {
  method: "POST";
  urlJsonPointer: string;
  fieldsJsonPointer: string;
  sensitiveFields: string[];
};

export type AgentOperationMetadata = {
  surface: AgentOperationSurface;
  exposure: AgentOperationExposure;
  stability: AgentOperationStability;
  principals: AgentOperationPrincipal[];
  risk: AgentOperationRisk;
  openWorld: boolean;
  idempotency: AgentOperationIdempotency;
  revision: AgentOperationRevision;
  batch: AgentOperationBatch;
  transport: AgentOperationTransport;
  maximumResponseBytes: number;
  maxRequestBytes: number;
  sensitiveOutput: boolean;
  oneTimeSecretOutput: boolean;
  requiredClientAction?: "direct-upload";
  artifactOutput?: AgentArtifactOutput;
  continuationOutput?: AgentContinuationOutput;
  exclusionReason?: string;
  /** One routing line, "Use when ..." (every executable operation has one). */
  when?: string;
  /** The generated manifest always carries it; absent reads as `"none"`. */
  dryRun?: AgentOperationDryRun;
  /** The generated manifest always carries it; absent reads as `"none"` (risk still gates). */
  confirmation?: AgentOperationConfirmation;
  /** The generated manifest always carries it; absent reads as `"none"`. Approval treats `money` as financial. */
  impact?: AgentOperationImpact;
  /** With impact `money_fields`: which fields move money and where their stored values are read. */
  moneyFields?: AgentMoneyFields;
  grantScope?: AgentOperationGrantScope;
};

/** `app`: what an app needs beside the rule (`appPermission` in createRoute). `options`: what a body option needs beside it, by its top-level field (`optionPermissions`). `orOfApp`: also staff who hold a permission of an app; no agent or app does, so the manifest leaves it out. */
export type AgentOperationRbac =
  | { type: "public" }
  | { type: "agentGrant" }
  | { type: "allowAnyAdmin" }
  | { type: "permission"; permission: string; app?: string; options?: Record<string, string>; orOfApp?: true }
  | { type: "anyOf"; permissions: string[]; app?: string; options?: Record<string, string>; orOfApp?: true }
  | { type: "allOf"; permissions: string[]; app?: string; options?: Record<string, string>; orOfApp?: true }
  | { type: "unmapped" };

export type AgentOperationManifestEntry = Omit<
  AgentOperationMetadata,
  | "maximumResponseBytes"
  | "requiredClientAction"
  | "artifactOutput"
  | "continuationOutput"
  | "grantScope"
  | "moneyFields"
> & {
  /** With impact `money_fields`: its money fields; null otherwise. */
  moneyFields?: AgentMoneyFields | null;
  /** An opt-in grant scope; null (or absent in a hand-built entry) when none. */
  grantScope?: AgentOperationGrantScope | null;
  operationId: string;
  method: AgentOperationHttpMethod;
  pathTemplate: string;
  summary: string;
  description?: string;
  tags: string[];
  maxResponseBytes: number;
  maxRequestBytes: number;
  requiredClientAction: "direct-upload" | null;
  artifactOutput: AgentArtifactOutput | null;
  continuationOutput: AgentContinuationOutput | null;
  rbac: AgentOperationRbac;
  inputSchema: unknown;
  outputSchema: unknown;
};

type OpenApiOperationLike = {
  operationId?: unknown;
  summary?: unknown;
  description?: unknown;
  tags?: unknown;
  parameters?: unknown;
  requestBody?: unknown;
  responses?: unknown;
  "x-scalius-agent"?: unknown;
  "x-scalius-rbac"?: unknown;
};

export type AgentOperationOpenApiDocument = {
  paths?: Record<string, Record<string, unknown> | unknown>;
  components?: object & { schemas?: Record<string, unknown> };
  "x-scalius-workflows"?: AgentWorkflowCatalog;
};

const AGENT_OPERATION_SURFACES = new Set<AgentOperationSurface>([
  "dashboard",
  "storefront",
  "system",
]);
const AGENT_OPERATION_EXPOSURES = new Set<AgentOperationExposure>([
  "execute",
  "continuation",
  "device",
  "excluded",
]);
const AGENT_OPERATION_STABILITIES = new Set<AgentOperationStability>([
  "stable",
  "beta",
  "internal",
]);
const AGENT_OPERATION_PRINCIPALS = new Set<AgentOperationPrincipal>([
  "admin",
  "visitor",
  "customer",
  "app",
  "internal",
]);
const AGENT_OPERATION_RISKS = new Set<AgentOperationRisk>([
  "read",
  "write",
  "destructive",
  "financial",
  "security",
]);
const AGENT_OPERATION_IDEMPOTENCY = new Set<AgentOperationIdempotency>([
  "none",
  "supported",
  "required",
]);
const AGENT_OPERATION_REVISIONS = new Set<AgentOperationRevision>([
  "none",
  "optional",
  "required",
]);
const AGENT_OPERATION_BATCH = new Set<AgentOperationBatch>([
  "parallel",
  "sequential",
  "forbidden",
]);
const AGENT_OPERATION_TRANSPORTS = new Set<AgentOperationTransport>([
  "json",
  "multipart",
  "octet-stream",
  "continuation",
]);
const AGENT_OPERATION_METHOD_SET = new Set<string>(
  AGENT_OPERATION_HTTP_METHODS,
);
const ONE_TIME_SECRET_MAXIMUM_RESPONSE_BYTES = 16_384;
const AGENT_MAX_REQUEST_BYTES = 1024 * 1024;
const AGENT_ARTIFACT_DELIVERIES = new Set<AgentArtifactOutput["delivery"]>([
  "direct-stream",
  "authenticated-handle",
]);
const AGENT_ARTIFACT_DISPOSITIONS = new Set<AgentArtifactOutput["disposition"]>([
  "attachment",
  "inline",
]);
const AGENT_ARTIFACT_MEDIA_TYPE_PATTERN =
  /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const AGENT_JSON_POINTER_PATTERN = /^(?:\/(?:[^~/]|~[01])*)+$/;
const AGENT_CONTINUATION_FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MERCHANT_DESTRUCTIVE_ACTION_PATTERN =
  /(?:^|_)(?:trash|archive|delete)(?:_|$)/;
const MERCHANT_RESTORE_ACTION_PATTERN = /(?:^|_)restore(?:_|$)/;
function asEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  field: string,
  operationLabel: string,
): T {
  if (typeof value === "string" && allowed.has(value as T)) {
    return value as T;
  }
  throw new Error(`${operationLabel} has invalid x-scalius-agent.${field}.`);
}

function asBoolean(
  value: unknown,
  field: string,
  operationLabel: string,
): boolean {
  if (typeof value === "boolean") return value;
  throw new Error(`${operationLabel} has invalid x-scalius-agent.${field}.`);
}

function asPrincipals(value: unknown, operationLabel: string): AgentOperationPrincipal[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `${operationLabel} requires a non-empty x-scalius-agent.principals array.`,
    );
  }

  const principals = value.map((principal) =>
    asEnum(
      principal,
      AGENT_OPERATION_PRINCIPALS,
      "principals",
      operationLabel,
    ),
  );
  const uniquePrincipals = Array.from(new Set(principals));
  if (uniquePrincipals.length !== principals.length) {
    throw new Error(`${operationLabel} has duplicate x-scalius-agent.principals.`);
  }
  return uniquePrincipals.sort();
}

function parseArtifactOutput(
  value: unknown,
  operationLabel: string,
): AgentArtifactOutput | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${operationLabel} has invalid x-scalius-agent.artifactOutput.`);
  }
  if (
    !Array.isArray(value.mediaTypes) ||
    value.mediaTypes.length === 0 ||
    value.mediaTypes.some(
      (mediaType) =>
        typeof mediaType !== "string" ||
        !AGENT_ARTIFACT_MEDIA_TYPE_PATTERN.test(mediaType),
    )
  ) {
    throw new Error(
      `${operationLabel} requires valid x-scalius-agent.artifactOutput.mediaTypes.`,
    );
  }
  const mediaTypes = Array.from(new Set(value.mediaTypes as string[])).sort();
  if (mediaTypes.length !== value.mediaTypes.length) {
    throw new Error(
      `${operationLabel} has duplicate x-scalius-agent.artifactOutput.mediaTypes.`,
    );
  }
  if (
    typeof value.disposition !== "string" ||
    !AGENT_ARTIFACT_DISPOSITIONS.has(
      value.disposition as AgentArtifactOutput["disposition"],
    ) ||
    value.filenamePolicy !== "content-disposition" ||
    typeof value.delivery !== "string" ||
    !AGENT_ARTIFACT_DELIVERIES.has(
      value.delivery as AgentArtifactOutput["delivery"],
    ) ||
    typeof value.maxArtifactBytes !== "number" ||
    !Number.isSafeInteger(value.maxArtifactBytes) ||
    value.maxArtifactBytes < 1 ||
    value.maxArtifactBytes > 16 * 1024 * 1024
  ) {
    throw new Error(`${operationLabel} has invalid x-scalius-agent.artifactOutput policy.`);
  }
  if (
    value.inlineMaxBytes !== undefined &&
    (
      value.delivery !== "authenticated-handle" ||
      typeof value.inlineMaxBytes !== "number" ||
      !Number.isSafeInteger(value.inlineMaxBytes) ||
      value.inlineMaxBytes < 1 ||
      value.inlineMaxBytes > Math.min(AGENT_ARTIFACT_INLINE_MAX_BYTES, value.maxArtifactBytes) ||
      mediaTypes.some((mediaType) => !AGENT_ARTIFACT_INLINE_MEDIA_TYPE_PATTERN.test(mediaType))
    )
  ) {
    throw new Error(
      `${operationLabel} has invalid x-scalius-agent.artifactOutput.inlineMaxBytes: a text or JSON handle of at most ${AGENT_ARTIFACT_INLINE_MAX_BYTES} bytes.`,
    );
  }
  if (value.inlineOnRequest !== undefined && (value.inlineOnRequest !== true || value.inlineMaxBytes === undefined)) {
    throw new Error(
      `${operationLabel} has invalid x-scalius-agent.artifactOutput.inlineOnRequest: true, beside an inlineMaxBytes.`,
    );
  }
  return {
    mediaTypes,
    disposition: value.disposition as AgentArtifactOutput["disposition"],
    filenamePolicy: "content-disposition",
    maxArtifactBytes: value.maxArtifactBytes,
    delivery: value.delivery as AgentArtifactOutput["delivery"],
    ...(value.inlineMaxBytes === undefined ? {} : { inlineMaxBytes: value.inlineMaxBytes as number }),
    ...(value.inlineOnRequest === true ? { inlineOnRequest: true as const } : {}),
  };
}

function parseContinuationOutput(
  value: unknown,
  operationLabel: string,
): AgentContinuationOutput | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(
      `${operationLabel} has invalid x-scalius-agent.continuationOutput.`,
    );
  }
  const keys = Object.keys(value).sort();
  if (
    keys.length !== 4 ||
    keys.join(",") !==
      "fieldsJsonPointer,method,sensitiveFields,urlJsonPointer" ||
    value.method !== "POST" ||
    typeof value.urlJsonPointer !== "string" ||
    value.urlJsonPointer.length > 128 ||
    !AGENT_JSON_POINTER_PATTERN.test(value.urlJsonPointer) ||
    typeof value.fieldsJsonPointer !== "string" ||
    value.fieldsJsonPointer.length > 128 ||
    !AGENT_JSON_POINTER_PATTERN.test(value.fieldsJsonPointer) ||
    value.fieldsJsonPointer === value.urlJsonPointer ||
    !Array.isArray(value.sensitiveFields) ||
    value.sensitiveFields.length === 0 ||
    value.sensitiveFields.length > 8 ||
    value.sensitiveFields.some(
      (field) =>
        typeof field !== "string" ||
        !AGENT_CONTINUATION_FIELD_PATTERN.test(field),
    )
  ) {
    throw new Error(
      `${operationLabel} has invalid x-scalius-agent.continuationOutput.`,
    );
  }
  const sensitiveFields = Array.from(
    new Set(value.sensitiveFields as string[]),
  ).sort();
  if (sensitiveFields.length !== value.sensitiveFields.length) {
    throw new Error(
      `${operationLabel} has duplicate x-scalius-agent.continuationOutput.sensitiveFields.`,
    );
  }
  return {
    method: "POST",
    urlJsonPointer: value.urlJsonPointer,
    fieldsJsonPointer: value.fieldsJsonPointer,
    sensitiveFields,
  };
}

const MONEY_FIELD_POINTER = /^\/(?:path|query|body)(?:\/(?:[A-Za-z0-9_]+|\*))+$/;
const MONEY_READ_POINTER = /^(?:\/(?:[A-Za-z0-9_]+|\[[A-Za-z0-9_]+=(?:\{[A-Za-z0-9_]+\}|@[A-Za-z0-9_]+)\]))+$/;

function parseMoneyFields(value: unknown, operationLabel: string): AgentMoneyFields | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new Error(`${operationLabel} has invalid x-scalius-agent.moneyFields.`);
  if (!isRecord(value)) throw invalid();
  const buyable = value.buyable;
  if (buyable !== undefined && (
    !Array.isArray(buyable) || buyable.length === 0 ||
    buyable.some((item) => !isRecord(item) ||
      (item.any === true ? item.equals !== undefined : !Array.isArray(item.equals) || item.equals.length === 0) ||
      ((typeof item.input === "string") === (typeof item.read === "string")) ||
      (typeof item.input === "string" && !/^\/body(?:\/(?:[A-Za-z0-9_]+|\*))+$/.test(item.input)) ||
      (typeof item.read === "string" && !MONEY_READ_POINTER.test(item.read)))
  )) throw invalid();
  const references = value.references;
  if (references !== undefined && (
    !isRecord(references) ||
    (references.tags !== undefined && (!Array.isArray(references.tags) || references.tags.some((pointer) => typeof pointer !== "string" || !MONEY_FIELD_POINTER.test(pointer)))) ||
    (references.storedTagsOf !== undefined && typeof references.storedTagsOf !== "string") ||
    (references.segment !== undefined && typeof references.segment !== "string") ||
    (references.collection !== undefined && (typeof references.collection !== "string" ||
      (references.collection.startsWith("/") ? !MONEY_FIELD_POINTER.test(references.collection) : !/^[A-Za-z0-9_]+$/.test(references.collection)))) ||
    (references.customerAttributes !== undefined && (
      !isRecord(references.customerAttributes) || !Array.isArray(references.customerAttributes.fields) ||
      references.customerAttributes.fields.some((field) => typeof field !== "string") ||
      (references.customerAttributes.when !== undefined && (!Array.isArray(references.customerAttributes.when) ||
        references.customerAttributes.when.some((pointer) => typeof pointer !== "string" || !MONEY_FIELD_POINTER.test(pointer))))
    ))
  )) throw invalid();
  if (!isRecord(value) || !isRecord(value.fields) || (Object.keys(value.fields).length === 0 && !buyable && !references)) throw invalid();
  const fields: Record<string, string | null> = {};
  for (const [pointer, read] of Object.entries(value.fields)) {
    if (!MONEY_FIELD_POINTER.test(pointer) || (read !== null && (typeof read !== "string" || !MONEY_READ_POINTER.test(read)))) throw invalid();
    fields[pointer] = read as string | null;
  }
  const reads = Object.values(fields).some((read) => read !== null) ||
    (Array.isArray(buyable) && buyable.some((item) => isRecord(item) && typeof item.read === "string"));
  if (reads !== (typeof value.read === "string")) throw invalid();
  const params = (map: unknown) => map === undefined || (isRecord(map) && Object.values(map).every((name) =>
    typeof name === "string" && (/^=?[A-Za-z0-9_]+$/.test(name) || /^@\/body(?:\/(?:[A-Za-z0-9_]+|\*))+$/.test(name))));
  if (!params(value.readPath) || !params(value.readQuery)) throw invalid();
  const preconditions = value.preconditions;
  if (preconditions !== undefined && (
    !Array.isArray(preconditions) || preconditions.length === 0 || typeof value.read !== "string" ||
    preconditions.some((item) => !isRecord(item) || typeof item.input !== "string" || !MONEY_FIELD_POINTER.test(item.input) ||
      typeof item.read !== "string" || !MONEY_READ_POINTER.test(item.read))
  )) throw invalid();
  return {
    ...(typeof value.read === "string" ? { read: value.read } : {}),
    ...(value.readPath ? { readPath: value.readPath as Record<string, string> } : {}),
    ...(value.readQuery ? { readQuery: value.readQuery as Record<string, string> } : {}),
    fields,
    ...(preconditions ? { preconditions: (preconditions as Array<{ input: string; read: string }>).map(({ input, read }) => ({ input, read })) } : {}),
    ...(buyable ? { buyable: buyable as NonNullable<AgentMoneyFields["buyable"]> } : {}),
    ...(references ? { references: references as NonNullable<AgentMoneyFields["references"]> } : {}),
  };
}

const DRY_RUN_PREVIEW_PATTERN = /^preview:(?:dashboard|storefront)(?:\.[a-z][a-z0-9_]*){2,}$/;

/** `when`, `dryRun`, `confirmation`, `impact` and `grantScope`: how an agent finds and gates an operation. */
function parseAgentRoutingMetadata(
  value: Record<string, unknown>,
  operationLabel: string,
): Pick<Required<AgentOperationMetadata>, "dryRun" | "confirmation" | "impact"> & Pick<AgentOperationMetadata, "when" | "grantScope" | "moneyFields"> {
  const when = value.when;
  if (
    when !== undefined &&
    (
      typeof when !== "string" ||
      !when.startsWith("Use when ") ||
      when.length > AGENT_OPERATION_WHEN_MAX_CHARS ||
      when.trim() !== when
    )
  ) {
    throw new Error(
      `${operationLabel} requires x-scalius-agent.when to start "Use when " within ${AGENT_OPERATION_WHEN_MAX_CHARS} characters.`,
    );
  }
  // Absent reads as the default (no preview, no confirmation gate beyond the risk).
  const dryRun = value.dryRun ?? "none";
  if (
    typeof dryRun !== "string" ||
    !(dryRun === "native" || dryRun === "none" || DRY_RUN_PREVIEW_PATTERN.test(dryRun))
  ) {
    throw new Error(`${operationLabel} has invalid x-scalius-agent.dryRun.`);
  }
  const confirmation = value.confirmation ?? "none";
  if (confirmation !== "required" && confirmation !== "none") {
    throw new Error(`${operationLabel} has invalid x-scalius-agent.confirmation.`);
  }
  const impact = value.impact ?? "none";
  if (impact !== "money" && impact !== "money_fields" && impact !== "security" && impact !== "none") {
    throw new Error(`${operationLabel} has invalid x-scalius-agent.impact.`);
  }
  const moneyFields = parseMoneyFields(value.moneyFields, operationLabel);
  if ((impact === "money_fields") !== (moneyFields !== undefined)) {
    throw new Error(`${operationLabel} declares x-scalius-agent.moneyFields exactly when its impact is money_fields.`);
  }
  const grantScope = value.grantScope;
  if (
    grantScope !== undefined &&
    !AGENT_OPERATION_GRANT_SCOPES.includes(grantScope as AgentOperationGrantScope)
  ) {
    throw new Error(`${operationLabel} has invalid x-scalius-agent.grantScope.`);
  }
  return {
    ...(typeof when === "string" ? { when } : {}),
    dryRun: dryRun as AgentOperationDryRun,
    confirmation,
    impact,
    ...(moneyFields ? { moneyFields } : {}),
    ...(grantScope !== undefined ? { grantScope: grantScope as AgentOperationGrantScope } : {}),
  };
}

export function parseAgentOperationMetadata(
  value: unknown,
  operationLabel: string,
): AgentOperationMetadata {
  if (!isRecord(value)) {
    throw new Error(`${operationLabel} is missing x-scalius-agent metadata.`);
  }

  const exposure = asEnum(
    value.exposure,
    AGENT_OPERATION_EXPOSURES,
    "exposure",
    operationLabel,
  );
  const maximumResponseBytes = value.maximumResponseBytes;
  if (
    typeof maximumResponseBytes !== "number" ||
    !Number.isSafeInteger(maximumResponseBytes) ||
    maximumResponseBytes < 1 ||
    maximumResponseBytes > operationResponseLimit(operationLabel)
  ) {
    throw new Error(
      `${operationLabel} requires x-scalius-agent.maximumResponseBytes from 1 through ${operationResponseLimit(operationLabel)}.`,
    );
  }

  const exclusionReason = value.exclusionReason;
  if (
    exposure === "excluded" &&
    (typeof exclusionReason !== "string" || exclusionReason.trim().length === 0)
  ) {
    throw new Error(
      `${operationLabel} requires x-scalius-agent.exclusionReason when excluded.`,
    );
  }
  if (
    exposure !== "excluded" &&
    exclusionReason !== undefined
  ) {
    throw new Error(
      `${operationLabel} must omit x-scalius-agent.exclusionReason when ${exposure}.`,
    );
  }

  const artifactOutput = parseArtifactOutput(value.artifactOutput, operationLabel);
  const continuationOutput = parseContinuationOutput(
    value.continuationOutput,
    operationLabel,
  );
  const transport = asEnum(
    value.transport,
    AGENT_OPERATION_TRANSPORTS,
    "transport",
    operationLabel,
  );
  const maxRequestBytes = value.maxRequestBytes ?? AGENT_MAX_REQUEST_BYTES;
  if (
    typeof maxRequestBytes !== "number" ||
    !Number.isSafeInteger(maxRequestBytes) ||
    maxRequestBytes < 1 ||
    maxRequestBytes > 16 * 1024 * 1024
  ) {
    throw new Error(
      `${operationLabel} requires x-scalius-agent.maxRequestBytes from 1 through 16777216.`,
    );
  }
  const requiredClientAction = value.requiredClientAction;
  if (
    requiredClientAction !== undefined &&
    requiredClientAction !== "direct-upload"
  ) {
    throw new Error(
      `${operationLabel} has invalid x-scalius-agent.requiredClientAction.`,
    );
  }
  const metadata: AgentOperationMetadata = {
    surface: asEnum(
      value.surface,
      AGENT_OPERATION_SURFACES,
      "surface",
      operationLabel,
    ),
    exposure,
    stability: asEnum(
      value.stability,
      AGENT_OPERATION_STABILITIES,
      "stability",
      operationLabel,
    ),
    principals: asPrincipals(value.principals, operationLabel),
    risk: asEnum(value.risk, AGENT_OPERATION_RISKS, "risk", operationLabel),
    openWorld: asBoolean(value.openWorld, "openWorld", operationLabel),
    idempotency: asEnum(
      value.idempotency,
      AGENT_OPERATION_IDEMPOTENCY,
      "idempotency",
      operationLabel,
    ),
    revision: asEnum(
      value.revision,
      AGENT_OPERATION_REVISIONS,
      "revision",
      operationLabel,
    ),
    batch: asEnum(value.batch, AGENT_OPERATION_BATCH, "batch", operationLabel),
    transport,
    maximumResponseBytes,
    maxRequestBytes,
    sensitiveOutput: asBoolean(
      value.sensitiveOutput,
      "sensitiveOutput",
      operationLabel,
    ),
    oneTimeSecretOutput:
      value.oneTimeSecretOutput === undefined
        ? false
        : asBoolean(
            value.oneTimeSecretOutput,
            "oneTimeSecretOutput",
            operationLabel,
          ),
    ...(artifactOutput ? { artifactOutput } : {}),
    ...(continuationOutput ? { continuationOutput } : {}),
    ...(requiredClientAction === "direct-upload"
      ? { requiredClientAction }
      : {}),
    ...(typeof exclusionReason === "string"
      ? { exclusionReason: exclusionReason.trim() }
      : {}),
    ...parseAgentRoutingMetadata(value, operationLabel),
  };
  // Every executable registry operation has a `when` line: agent-operation-contract.test.ts.
  if ((metadata.dryRun ?? "none") !== "none" && metadata.risk === "read") {
    throw new Error(`${operationLabel} is a read, so it has no x-scalius-agent.dryRun.`);
  }
  if (metadata.impact !== "none" && metadata.impact !== undefined && metadata.risk === "read") {
    throw new Error(`${operationLabel} is a read, so it has no x-scalius-agent.impact ${metadata.impact}.`);
  }

  if (metadata.surface === "dashboard" && metadata.exposure !== "excluded") {
    const action = operationLabel.split(".").at(-1) ?? "";
    const expectedRisk = MERCHANT_DESTRUCTIVE_ACTION_PATTERN.test(action)
      ? "destructive"
      : MERCHANT_RESTORE_ACTION_PATTERN.test(action)
        ? "write"
        : null;
    if (expectedRisk && metadata.risk !== expectedRisk) {
      throw new Error(
        `${operationLabel} merchant resource ${action} must use ${expectedRisk} risk.`,
      );
    }
  }

  if (metadata.oneTimeSecretOutput) {
    const validOneTimeSecretPolicy =
      metadata.sensitiveOutput &&
      metadata.surface === "dashboard" &&
      metadata.exposure === "execute" &&
      metadata.principals.length === 1 &&
      metadata.principals[0] === "admin" &&
      metadata.transport === "json" &&
      metadata.idempotency === "none" &&
      metadata.revision === "none" &&
      metadata.batch === "forbidden" &&
      metadata.maximumResponseBytes <= ONE_TIME_SECRET_MAXIMUM_RESPONSE_BYTES;
    if (!validOneTimeSecretPolicy) {
      throw new Error(
        `${operationLabel} has invalid x-scalius-agent.oneTimeSecretOutput policy.`,
      );
    }
  }
  if (
    metadata.exposure === "device" &&
    (
      metadata.risk !== "security" ||
      metadata.batch !== "forbidden" ||
      metadata.transport !== "json" ||
      metadata.maximumResponseBytes > 16_384 ||
      metadata.oneTimeSecretOutput ||
      metadata.requiredClientAction !== undefined ||
      metadata.artifactOutput !== undefined ||
      metadata.continuationOutput !== undefined
    )
  ) {
    throw new Error(
      `${operationLabel} has invalid x-scalius-agent device operation policy.`,
    );
  }
  if (metadata.exposure === "excluded" && metadata.stability !== "internal") {
    throw new Error(`${operationLabel} is excluded, so its x-scalius-agent.stability must be internal.`);
  }
  if (
    metadata.stability === "stable" &&
    (
      metadata.surface !== "dashboard" ||
      metadata.exposure !== "execute" ||
      metadata.transport !== "json" ||
      metadata.risk === "security" ||
      metadata.sensitiveOutput ||
      metadata.oneTimeSecretOutput ||
      metadata.requiredClientAction !== undefined ||
      metadata.artifactOutput !== undefined ||
      metadata.continuationOutput !== undefined
    )
  ) {
    throw new Error(
      `${operationLabel} cannot be stable: the app API is plain JSON dashboard execution without security risk or secret output.`,
    );
  }
  if (metadata.risk !== "read" && metadata.batch === "parallel") {
    throw new Error(
      `${operationLabel} cannot use parallel batching for a ${metadata.risk} operation.`,
    );
  }
  if (
    metadata.artifactOutput &&
    (
      metadata.batch !== "forbidden" ||
      metadata.sensitiveOutput ||
      metadata.oneTimeSecretOutput ||
      metadata.transport === "continuation" ||
      !["execute", "excluded"].includes(metadata.exposure)
    )
  ) {
    throw new Error(
      `${operationLabel} has invalid x-scalius-agent.artifactOutput operation policy.`,
    );
  }
  if (metadata.continuationOutput) {
    const validContinuationPolicy =
      metadata.exposure === "continuation" &&
      metadata.transport === "continuation" &&
      metadata.batch === "forbidden" &&
      metadata.sensitiveOutput &&
      !metadata.oneTimeSecretOutput &&
      metadata.requiredClientAction === undefined &&
      metadata.artifactOutput === undefined &&
      metadata.maximumResponseBytes <= 8_192;
    if (!validContinuationPolicy) {
      throw new Error(
        `${operationLabel} has invalid x-scalius-agent.continuationOutput operation policy.`,
      );
    }
  }
  if (
    metadata.exposure === "continuation" &&
    metadata.sensitiveOutput &&
    metadata.continuationOutput === undefined
  ) {
    throw new Error(
      `${operationLabel} requires reviewed x-scalius-agent.continuationOutput for sensitive continuation output.`,
    );
  }
  if (
    (metadata.transport === "octet-stream" || metadata.requiredClientAction) &&
    (
      metadata.transport !== "octet-stream" ||
      metadata.requiredClientAction !== "direct-upload" ||
      metadata.batch !== "forbidden" ||
      metadata.idempotency !== "none" ||
      metadata.sensitiveOutput ||
      metadata.oneTimeSecretOutput
    )
  ) {
    throw new Error(
      `${operationLabel} has invalid octet-stream direct-upload policy.`,
    );
  }

  return metadata;
}

/**
 * What an operation's body is. One no agent calls (a browser's upload)
 * declares no transport, so its own contract says when it takes files: such
 * a body is left whole for its route (`replaysFirstResponse` reads only JSON).
 */
function bodyTransport(operation: Record<string, unknown>, declared: AgentOperationTransport): AgentOperationTransport {
  const body = isRecord(operation.requestBody) && isRecord(operation.requestBody.content) ? Object.keys(operation.requestBody.content) : [];
  if (declared !== "json" || body.length === 0 || body.includes("application/json")) return declared;
  return body.includes("multipart/form-data") ? "multipart" : "octet-stream";
}

function parseRbac(value: unknown, operationLabel: string): AgentOperationRbac {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new Error(`${operationLabel} is missing x-scalius-rbac metadata.`);
  }

  const { options, app } = value;
  if (options !== undefined && (!isRecord(options) || Object.values(options).some((permission) => typeof permission !== "string" || !permission))) {
    throw new Error(`${operationLabel} has invalid x-scalius-rbac options.`);
  }
  if (app !== undefined && (typeof app !== "string" || !app)) throw new Error(`${operationLabel} has an invalid x-scalius-rbac app permission.`);
  const withOptions = { ...(app === undefined ? {} : { app }), ...(options === undefined ? {} : { options: options as Record<string, string> }) };

  switch (value.type) {
    case "public":
    case "agentGrant":
    case "allowAnyAdmin":
    case "unmapped":
      if (Object.keys(withOptions).length > 0) break;
      return { type: value.type };
    case "permission":
      if (typeof value.permission !== "string" || value.permission.length === 0) {
        break;
      }
      return { type: "permission", permission: value.permission, ...withOptions };
    case "anyOf":
    case "allOf": {
      if (
        !Array.isArray(value.permissions) ||
        value.permissions.length === 0 ||
        value.permissions.some(
          (permission) => typeof permission !== "string" || permission.length === 0,
        )
      ) {
        break;
      }
      return {
        type: value.type,
        permissions: Array.from(new Set(value.permissions as string[])).sort(),
        ...withOptions,
      };
    }
  }

  throw new Error(`${operationLabel} has invalid x-scalius-rbac metadata.`);
}

function successOutputSchema(responses: unknown): unknown {
  if (!isRecord(responses)) return null;
  for (const status of Object.keys(responses).sort()) {
    if (!/^2\d\d$/.test(status)) continue;
    const response = responses[status];
    if (!isRecord(response)) return null;
    const content = response.content;
    if (!isRecord(content)) return null;
    const jsonContent = content["application/json"];
    if (!isRecord(jsonContent)) return null;
    return jsonContent.schema ?? null;
  }
  return null;
}

function decodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function assertRequiredJsonSchemaPointer(
  schema: unknown,
  pointer: string,
  operationLabel: string,
): unknown {
  let current = schema;
  for (const rawSegment of pointer.slice(1).split("/")) {
    const segment = decodeJsonPointerSegment(rawSegment);
    if (
      !isRecord(current) ||
      !isRecord(current.properties) ||
      !Array.isArray(current.required) ||
      !current.required.includes(segment)
    ) {
      throw new Error(
        `${operationLabel} continuationOutput pointer ${pointer} must resolve through required output fields.`,
      );
    }
    current = current.properties[segment];
  }
  return current;
}

function isBoundedStringSchema(
  value: unknown,
  maximumAllowedLength: number,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.type === "string" &&
    typeof value.maxLength === "number" &&
    Number.isSafeInteger(value.maxLength) &&
    value.maxLength >= 1 &&
    value.maxLength <= maximumAllowedLength
  );
}

function assertContinuationOutputSchema(
  outputSchema: unknown,
  policy: AgentContinuationOutput,
  operationLabel: string,
): void {
  const urlSchema = assertRequiredJsonSchemaPointer(
    outputSchema,
    policy.urlJsonPointer,
    operationLabel,
  );
  if (!isBoundedStringSchema(urlSchema, 2_048) || urlSchema.format !== "uri") {
    throw new Error(
      `${operationLabel} continuationOutput URL must be a required URI string bounded to 2048 characters.`,
    );
  }

  const fieldsSchema = assertRequiredJsonSchemaPointer(
    outputSchema,
    policy.fieldsJsonPointer,
    operationLabel,
  );
  if (!isRecord(fieldsSchema) || fieldsSchema.type !== "object") {
    throw new Error(
      `${operationLabel} continuationOutput fields pointer must resolve to a required object.`,
    );
  }
  for (const sensitiveField of policy.sensitiveFields) {
    const sensitiveSchema = isRecord(fieldsSchema.properties)
      ? fieldsSchema.properties[sensitiveField]
      : undefined;
    if (
      !Array.isArray(fieldsSchema.required) ||
      !fieldsSchema.required.includes(sensitiveField) ||
      !isBoundedStringSchema(sensitiveSchema, 4_096)
    ) {
      throw new Error(
        `${operationLabel} continuationOutput sensitive field ${sensitiveField} must be a required bounded string.`,
      );
    }
  }

  const fieldsSegments = policy.fieldsJsonPointer.split("/");
  const methodPointer = `${fieldsSegments.slice(0, -1).join("/")}/method`;
  const methodSchema = assertRequiredJsonSchemaPointer(
    outputSchema,
    methodPointer,
    operationLabel,
  );
  if (
    !isRecord(methodSchema) ||
    methodSchema.type !== "string" ||
    !Array.isArray(methodSchema.enum) ||
    methodSchema.enum.length !== 1 ||
    methodSchema.enum[0] !== policy.method
  ) {
    throw new Error(
      `${operationLabel} continuationOutput method must be the required literal ${policy.method}.`,
    );
  }


  if (operationLabel === "dashboard.theme.preview_session_create") {
    if ((urlSchema as Record<string, unknown>).maxLength !== 512) {
      throw new Error(
        `${operationLabel} continuationOutput URL must have maxLength 512.`,
      );
    }
    if (!isRecord(fieldsSchema.properties)) {
      throw new Error(
        `${operationLabel} continuationOutput fields require a closed reviewed schema.`,
      );
    }
    const fieldNames = Object.keys(fieldsSchema.properties).sort();
    const requiredFields = Array.isArray(fieldsSchema.required)
      ? [...fieldsSchema.required].sort()
      : [];
    if (
      fieldNames.join(",") !== "continuationCode,device,path" ||
      requiredFields.join(",") !== "continuationCode,device,path"
    ) {
      throw new Error(
        `${operationLabel} continuationOutput fields must match the reviewed form contract.`,
      );
    }
    const continuationCode = fieldsSchema.properties.continuationCode;
    const path = fieldsSchema.properties.path;
    const device = fieldsSchema.properties.device;
    if (
      !isRecord(continuationCode) ||
      continuationCode.type !== "string" ||
      continuationCode.minLength !== 52 ||
      continuationCode.maxLength !== 52 ||
      continuationCode.pattern !== "^tpc_[A-Za-z0-9_-]{48}$" ||
      !isRecord(path) ||
      path.type !== "string" ||
      path.minLength !== 1 ||
      path.maxLength !== 512 ||
      !isRecord(device) ||
      device.type !== "string" ||
      !Array.isArray(device.enum) ||
      device.enum.join(",") !== "full,desktop,mobile"
    ) {
      throw new Error(
        `${operationLabel} continuationOutput fields must remain bounded by the reviewed form grammar.`,
      );
    }
  }
}

function inputSchema(operation: OpenApiOperationLike): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  if (operation.parameters !== undefined) input.parameters = operation.parameters;
  if (operation.requestBody !== undefined) input.requestBody = operation.requestBody;
  return input;
}

export { inlineComponentSchemaRefs };

function assertSurfaceMatchesOperationId(
  operationId: string,
  surface: AgentOperationSurface,
): void {
  const operationIdSurface = operationSurface(operationId);
  if (operationIdSurface !== surface) {
    throw new Error(
      `${operationId} has surface ${surface}; its operationId prefix must match.`,
    );
  }
}

export function buildAgentOperationManifest(
  document: AgentOperationOpenApiDocument,
): AgentOperationManifestEntry[] {
  const manifest: AgentOperationManifestEntry[] = [];
  const operationIds = new Set<string>();
  const componentSchemas = document.components?.schemas ?? {};

  for (const pathTemplate of Object.keys(document.paths ?? {}).sort()) {
    const pathItem = document.paths?.[pathTemplate];
    if (!isRecord(pathItem)) continue;

    for (const rawMethod of Object.keys(pathItem).sort()) {
      const method = rawMethod.toUpperCase();
      if (!AGENT_OPERATION_METHOD_SET.has(method)) continue;
      const operation = pathItem[rawMethod] as OpenApiOperationLike;
      const operationLabel = `${method} ${pathTemplate}`;
      if (!isRecord(operation)) continue;

      if (
        typeof operation.operationId !== "string" ||
        !AGENT_OPERATION_ID_PATTERN.test(operation.operationId)
      ) {
        throw new Error(`${operationLabel} has an invalid operationId.`);
      }
      if (operationIds.has(operation.operationId)) {
        throw new Error(`Duplicate OpenAPI operationId ${operation.operationId}.`);
      }
      operationIds.add(operation.operationId);

      const metadata = parseAgentOperationMetadata(
        operation["x-scalius-agent"],
        operation.operationId,
      );
      assertSurfaceMatchesOperationId(operation.operationId, metadata.surface);
      // Shared component schemas stay `$ref`s (emitted once beside the
      // manifest); every reference must resolve.
      const operationOutputSchema = successOutputSchema(operation.responses);
      const operationInputSchema = inputSchema(operation);
      referencedComponentSchemas([operationInputSchema, operationOutputSchema], componentSchemas);
      if (metadata.continuationOutput) {
        assertContinuationOutputSchema(
          inlineComponentSchemaRefs(operationOutputSchema, componentSchemas),
          metadata.continuationOutput,
          operation.operationId,
        );
      }
      const rbac = parseRbac(
        operation["x-scalius-rbac"],
        operation.operationId,
      );
      if (metadata.exposure !== "excluded" && rbac.type === "unmapped") {
        throw new Error(
          `${operation.operationId} cannot be ${metadata.exposure} with unmapped RBAC.`,
        );
      }
      if (
        (metadata.exposure === "execute" || metadata.exposure === "continuation") &&
        metadata.surface === "dashboard" &&
        (
          metadata.principals.length !== 1 ||
          !["admin", "app"].includes(metadata.principals[0] ?? "") ||
          ["public", "agentGrant", "unmapped"].includes(rbac.type)
        )
      ) {
        throw new Error(
          `${operation.operationId} has invalid dashboard executable authority metadata.`,
        );
      }
      if (
        (metadata.exposure === "execute" || metadata.exposure === "continuation") &&
        metadata.surface === "storefront"
      ) {
        // A public operation is the buyer's; one only an agent grant reaches
        // is the store administrator's who owns that grant.
        const validPrincipals = rbac.type === "agentGrant"
          ? metadata.principals.length === 1 && metadata.principals[0] === "admin"
          : (metadata.principals.length === 1 &&
              ["visitor", "customer"].includes(metadata.principals[0] ?? "")) ||
            (metadata.principals.length === 2 &&
              metadata.principals[0] === "customer" &&
              metadata.principals[1] === "visitor");
        const validRbac = rbac.type === "public" || rbac.type === "agentGrant";
        if (!validPrincipals || !validRbac) {
          throw new Error(
            `${operation.operationId} has invalid storefront executable authority metadata.`,
          );
        }
      }
      if (
        (metadata.exposure === "execute" || metadata.exposure === "continuation") &&
        metadata.surface === "system"
      ) {
        throw new Error(
          `${operation.operationId} cannot expose a system operation for general execution.`,
        );
      }

      const summary =
        typeof operation.summary === "string" && operation.summary.length > 0
          ? operation.summary
          : `${method} ${pathTemplate}`;
      if (
        operation.description !== undefined &&
        (typeof operation.description !== "string" || operation.description.length > 4_096)
      ) {
        throw new Error(`${operation.operationId} requires a description of at most 4096 characters.`);
      }
      if (
        operation.tags !== undefined &&
        (!Array.isArray(operation.tags) ||
        operation.tags.some((tag) => typeof tag !== "string")
        )
      ) {
        throw new Error(`${operation.operationId} requires string tags.`);
      }

      manifest.push({
        operationId: operation.operationId,
        method: method as AgentOperationHttpMethod,
        pathTemplate,
        summary,
        ...(typeof operation.description === "string" && operation.description.length > 0
          ? { description: operation.description }
          : {}),
        tags: [...((operation.tags as string[] | undefined) ?? [])].sort(),
        surface: metadata.surface,
        exposure: metadata.exposure,
        stability: metadata.stability,
        principals: metadata.principals,
        risk: metadata.risk,
        openWorld: metadata.openWorld,
        idempotency: metadata.idempotency,
        revision: metadata.revision,
        batch: metadata.batch,
        transport: bodyTransport(operation, metadata.transport),
        maxResponseBytes: metadata.maximumResponseBytes,
        maxRequestBytes: metadata.maxRequestBytes,
        sensitiveOutput: metadata.sensitiveOutput,
        oneTimeSecretOutput: metadata.oneTimeSecretOutput,
        requiredClientAction: metadata.requiredClientAction ?? null,
        artifactOutput: metadata.artifactOutput ?? null,
        continuationOutput: metadata.continuationOutput ?? null,
        ...(metadata.exclusionReason
          ? { exclusionReason: metadata.exclusionReason }
          : {}),
        ...(metadata.when ? { when: metadata.when } : {}),
        dryRun: metadata.dryRun,
        confirmation: metadata.confirmation,
        impact: metadata.impact,
        moneyFields: metadata.moneyFields ?? null,
        grantScope: metadata.grantScope ?? null,
        rbac,
        inputSchema:
          metadata.exposure === "excluded"
            ? null
            : operationInputSchema,
        outputSchema:
          metadata.exposure === "excluded"
            ? null
            : operationOutputSchema,
      });
    }
  }

  // A preview names a reviewed executable read on the same surface.
  const byId = new Map(manifest.map((entry) => [entry.operationId, entry]));
  for (const entry of manifest) {
    const read = entry.moneyFields?.read;
    if (read === undefined) continue;
    const target = byId.get(read);
    if (!target || target.risk !== "read" || target.surface !== entry.surface || target.exposure !== "execute") {
      throw new Error(`${entry.operationId} x-scalius-agent.moneyFields.read must name an executable read on its surface.`);
    }
  }
  for (const entry of manifest) {
    if (!entry.dryRun?.startsWith("preview:")) continue;
    const preview = byId.get(entry.dryRun.slice("preview:".length));
    if (!preview || preview.risk !== "read" || preview.surface !== entry.surface || preview.exposure !== "execute") {
      throw new Error(`${entry.operationId} x-scalius-agent.dryRun must name an executable read on its surface.`);
    }
  }

  return manifest.sort((left, right) =>
    left.operationId.localeCompare(right.operationId),
  );
}

/**
 * The component schemas the manifest's operations refer to (directly or
 * through other components), emitted once as `AGENT_COMPONENT_SCHEMAS`.
 */
export function buildAgentComponentSchemas(
  document: AgentOperationOpenApiDocument,
  entries: readonly AgentOperationManifestEntry[],
): Record<string, unknown> {
  return referencedComponentSchemas(
    entries.map((entry) => [entry.inputSchema, entry.outputSchema]),
    (document.components?.schemas ?? {}) as ComponentSchemas,
  );
}

/** The manifest's data, as the generated Text module holds it. */
export type AgentOperationManifestData = {
  /** Shared schemas, referenced from operations as `#/components/schemas/<name>`. */
  componentSchemas: Readonly<Record<string, unknown>>;
  operations: readonly AgentOperationManifestEntry[];
  workflowCatalog: AgentWorkflowCatalog;
};

/**
 * The generated Text module (`generated/agent-operations.gen.txt`): compact
 * JSON, parsed by `generated/agent-operations.gen.ts` when an agent route
 * first needs it. workerd compiles every JavaScript module of the Worker at
 * isolate start; a Text module is only a string.
 */
export function renderAgentOperationManifestModule(
  entries: readonly AgentOperationManifestEntry[],
  workflowCatalog: AgentWorkflowCatalog,
  componentSchemas: Readonly<Record<string, unknown>> = {},
): string {
  const data: AgentOperationManifestData = { componentSchemas, operations: entries, workflowCatalog };
  return `${JSON.stringify(data)}\n`;
}

/** The generated loader (`generated/agent-operations.gen.ts`) of the Text module. */
export const AGENT_OPERATION_MANIFEST_LOADER_SOURCE = `// This file is generated from the finalized /api/v1 OpenAPI contract.
// Do not edit by hand.

import type { AgentOperationManifestData, AgentOperationManifestEntry } from "../openapi/agent-operation-manifest";
import manifest from "./agent-operations.gen.txt";

// A Text module (a string, not compiled at isolate start), parsed when an
// agent route first loads this module. Vitest hands over the same text.
const data = JSON.parse(manifest) as AgentOperationManifestData;

/** Shared schemas, referenced from operations as \`#/components/schemas/<name>\`. */
export const AGENT_COMPONENT_SCHEMAS = data.componentSchemas;

export const AGENT_OPERATIONS = data.operations;

export const AGENT_OPERATIONS_BY_ID: Readonly<Record<string, AgentOperationManifestEntry>> = Object.freeze(
  Object.fromEntries(AGENT_OPERATIONS.map((operation) => [operation.operationId, operation])),
);

export const AGENT_WORKFLOW_CATALOG = data.workflowCatalog;
`;

/**
 * What only describes an operation to an agent (its prose and schemas), never
 * how it is authorized, gated or bounded. The policy index leaves it out but
 * keeps the one-line `summary`, which names a gated change in its approval.
 */
const AGENT_OPERATION_CONTENT_FIELDS = [
  "description",
  "tags",
  "when",
  "exclusionReason",
  "inputSchema",
  "outputSchema",
] as const;

/**
 * An operation's policy: identity, route, summary, risk, scopes, stability,
 * confirmation and bounds. Hot paths (plugin authority, admin agent checks,
 * idempotent replay) read only this, from the small generated policy index
 * (`generated/agent-operation-policies.gen.ts`); the full manifest with its
 * schemas loads when an agent describes or calls an operation.
 */
export type AgentOperationPolicy = Omit<
  AgentOperationManifestEntry,
  (typeof AGENT_OPERATION_CONTENT_FIELDS)[number]
>;

/** The value most operations have, left out of their policy row. Fixed, so regeneration is stable. */
const AGENT_OPERATION_POLICY_DEFAULTS = {
  surface: "dashboard",
  exposure: "execute",
  stability: "beta",
  principals: ["admin"],
  openWorld: false,
  idempotency: "none",
  revision: "none",
  batch: "forbidden",
  transport: "json",
  maxResponseBytes: 65536,
  maxRequestBytes: 1048576,
  sensitiveOutput: false,
  oneTimeSecretOutput: false,
  requiredClientAction: null,
  artifactOutput: null,
  continuationOutput: null,
  dryRun: "none",
  confirmation: "none",
  impact: "none",
  moneyFields: null,
  grantScope: null,
} as const;

/** The policy index's data, as its generated Text module holds it. */
export type AgentOperationPolicyData = {
  defaults: typeof AGENT_OPERATION_POLICY_DEFAULTS;
  operations: readonly Partial<AgentOperationPolicy>[];
};

/** An entry without its content fields. */
export function agentOperationPolicyOf(entry: AgentOperationManifestEntry): AgentOperationPolicy {
  const policy: Record<string, unknown> = { ...entry };
  for (const field of AGENT_OPERATION_CONTENT_FIELDS) delete policy[field];
  return policy as AgentOperationPolicy;
}

/**
 * The generated policy index (`generated/agent-operation-policies.gen.txt`):
 * one row per operation, each field equal to its default left out.
 */
export function renderAgentOperationPolicyModule(entries: readonly AgentOperationManifestEntry[]): string {
  const defaults: Readonly<Record<string, unknown>> = AGENT_OPERATION_POLICY_DEFAULTS;
  const operations = entries.map((entry) => Object.fromEntries(
    Object.entries(agentOperationPolicyOf(entry)).filter(([field, value]) =>
      !(field in defaults) || JSON.stringify(value) !== JSON.stringify(defaults[field])),
  ));
  return `${JSON.stringify({ defaults, operations })}\n`;
}

/** The generated loader (`generated/agent-operation-policies.gen.ts`) of the policy index. */
export const AGENT_OPERATION_POLICY_LOADER_SOURCE = `// This file is generated from the finalized /api/v1 OpenAPI contract.
// Do not edit by hand.

import type { AgentOperationPolicy, AgentOperationPolicyData } from "../openapi/agent-operation-manifest";
import index from "./agent-operation-policies.gen.txt";

// The policy index (no prose, no schemas): a small Text module that plugin
// authority and admin agent checks parse instead of the full manifest.
const data = JSON.parse(index) as AgentOperationPolicyData;

export const AGENT_OPERATION_POLICIES: readonly AgentOperationPolicy[] = Object.freeze(
  data.operations.map((row) => Object.freeze({ ...data.defaults, ...row }) as AgentOperationPolicy),
);

export const AGENT_OPERATION_POLICIES_BY_ID: Readonly<Record<string, AgentOperationPolicy>> = Object.freeze(
  Object.fromEntries(AGENT_OPERATION_POLICIES.map((operation) => [operation.operationId, operation])),
);
`;
