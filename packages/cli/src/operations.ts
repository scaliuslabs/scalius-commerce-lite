import { basename } from "node:path";
import { open, readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { writeAtomicOutput } from "./config.js";
import { openBrowserContinuation } from "./continuation.js";
import { CliError } from "./errors.js";
import { bearerHeaders, fetchWithNetworkErrors, responseError } from "./http.js";
import { findOperation, getIndexedOperations, searchOperations } from "./openapi.js";
import { parseFileAssignment } from "./input.js";
import { writeDiagnostic } from "./output.js";
import type {
  IndexedOperation,
  AgentArtifactOutput,
  OpenApiDocument,
  OpenApiRequestBody,
  OperationExecutionResult,
  ResolvedProfile,
  Runtime,
  StructuredInput,
} from "./types.js";

const MAX_MULTIPART_FILE_BYTES = 100 * 1024 * 1024;
const MAX_RAW_UPLOAD_ATTEMPTS = 2;
const MAX_BATCH_REFERENCES = 100;
const MAX_BATCH_REFERENCE_DEPTH = 32;
const MAX_BATCH_EXPANDED_BYTES = 1024 * 1024;
const FORBIDDEN_POINTER_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function operationsForProfile(
  profile: ResolvedProfile,
  operations: IndexedOperation[],
): IndexedOperation[] {
  if (profile.tokenSource !== "disk") return operations;
  const resource = profile.credential?.resource ?? "dashboard";
  return operations.filter(({ agent }) => agent.surface === resource);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveRef(document: OpenApiDocument, value: unknown): unknown {
  if (!isObject(value) || typeof value.$ref !== "string" || !value.$ref.startsWith("#/")) return value;
  let current: unknown = document;
  for (const segment of value.$ref.slice(2).split("/")) {
    if (!isObject(current)) return undefined;
    current = current[segment.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return current;
}

function requestBody(document: OpenApiDocument, operation: IndexedOperation): OpenApiRequestBody | undefined {
  return resolveRef(document, operation.operation.requestBody) as OpenApiRequestBody | undefined;
}

function compactSchemaType(schema: Record<string, unknown>): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) return schema.type.filter((value) => typeof value === "string").join("|");
  if (Array.isArray(schema.enum)) return "enum";
  if (schema.const !== undefined) return "literal";
  if (Array.isArray(schema.oneOf)) return "oneOf";
  if (Array.isArray(schema.anyOf)) return "anyOf";
  return "unknown";
}

const MAX_COMPACT_SCHEMA_DEPTH = 7;

function compactSchemaDetails(
  document: OpenApiDocument,
  value: unknown,
  depth = 0,
): Record<string, unknown> {
  const resolved = resolveRef(document, value);
  if (!isObject(resolved)) return { type: "unknown" };
  const alternatives = Array.isArray(resolved.oneOf)
    ? resolved.oneOf
    : Array.isArray(resolved.anyOf)
      ? resolved.anyOf
      : [];
  const item = resolveRef(document, resolved.items);
  return {
    type: compactSchemaType(resolved),
    ...(typeof resolved.description === "string"
      ? { description: resolved.description.slice(0, 240) }
      : {}),
    ...(resolved.nullable === true ? { nullable: true } : {}),
    // The amount's unit and currency (minor or major units), as the store declares it.
    ...(isObject(resolved["x-scalius-money"]) ? { money: resolved["x-scalius-money"] } : {}),
    ...(Array.isArray(resolved.enum) && resolved.enum.length <= 20 ? { enum: resolved.enum } : {}),
    ...(resolved.const !== undefined ? { value: resolved.const } : {}),
    ...(typeof resolved.format === "string" ? { format: resolved.format } : {}),
    ...(typeof resolved.pattern === "string" ? { pattern: resolved.pattern } : {}),
    ...(typeof resolved.minLength === "number" ? { minLength: resolved.minLength } : {}),
    ...(typeof resolved.maxLength === "number" ? { maxLength: resolved.maxLength } : {}),
    ...(typeof resolved.minimum === "number" ? { minimum: resolved.minimum } : {}),
    ...(typeof resolved.maximum === "number" ? { maximum: resolved.maximum } : {}),
    ...(typeof resolved.minItems === "number" ? { minItems: resolved.minItems } : {}),
    ...(typeof resolved.maxItems === "number" ? { maxItems: resolved.maxItems } : {}),
    ...(resolved.default !== undefined ? { default: resolved.default } : {}),
    ...(isObject(item) ? {
      itemsType: compactSchemaType(item),
      ...(depth < MAX_COMPACT_SCHEMA_DEPTH && compactSchemaType(item) === "object"
        ? { items: compactSchema(document, item, depth + 1) }
        : {}),
    } : {}),
    ...(depth < MAX_COMPACT_SCHEMA_DEPTH && alternatives.length > 0 && alternatives.length <= 4
      ? { variants: alternatives.map((candidate) => compactSchema(document, candidate, depth + 1)) }
      : {}),
  };
}

function compactSchema(
  document: OpenApiDocument,
  value: unknown,
  depth = 0,
): Record<string, unknown> {
  const resolved = resolveRef(document, value);
  if (!isObject(resolved)) return { type: "unknown" };
  const required = new Set(
    Array.isArray(resolved.required)
      ? resolved.required.filter((field): field is string => typeof field === "string")
      : [],
  );
  const properties = depth < MAX_COMPACT_SCHEMA_DEPTH && isObject(resolved.properties)
    ? Object.entries(resolved.properties).map(([name, property]) => {
      const field = resolveRef(document, property);
      return {
        name,
        required: required.has(name),
        ...compactSchema(document, field, depth + 1),
      };
    })
    : undefined;
  return {
    ...compactSchemaDetails(document, resolved, depth),
    ...(properties ? { fields: properties } : {}),
  };
}

function compactRequestBody(
  document: OpenApiDocument,
  operation: IndexedOperation,
): Record<string, unknown> | null {
  const body = requestBody(document, operation);
  if (!body?.content) return null;
  return {
    required: body.required === true,
    content: Object.entries(body.content).map(([mediaType, declaration]) => ({
      mediaType,
      schema: compactSchema(document, declaration.schema),
    })),
  };
}

function compactParameters(document: OpenApiDocument, operation: IndexedOperation): Record<string, unknown>[] {
  return operation.pathParameters.map((parameter) => {
    const schema = resolveRef(document, parameter.schema);
    const record = isObject(schema) ? schema : {};
    return {
      name: parameter.name ?? null,
      in: parameter.in ?? null,
      required: parameter.required === true,
      type: compactSchemaType(record),
      ...(Array.isArray(record.enum) && record.enum.length <= 20 ? { enum: record.enum } : {}),
    };
  });
}

function compactInputShape(
  document: OpenApiDocument,
  operation: IndexedOperation,
): Record<string, unknown> {
  const names = (location: "path" | "query") =>
    operation.pathParameters
      .filter((parameter) => parameter.in === location && parameter.name)
      .map((parameter) => parameter.name!);
  const body = requestBody(document, operation);
  return {
    path: names("path"),
    query: names("query"),
    body: body ? (body.required === true ? "required" : "optional") : "none",
    idempotencyKey: operation.agent.idempotency ?? "none",
  };
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new CliError(5, "invalid_input", `${field} must be an object.`);
  return value;
}

export function serializeQuery(query: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (["string", "number", "boolean"].includes(typeof item)) params.append(key, String(item));
      else throw new CliError(5, "invalid_query", `Query field '${key}' must contain primitive values.`);
    }
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function validateQuery(operation: IndexedOperation, query: Record<string, unknown>): void {
  const declared = new Set(
    operation.pathParameters
      .filter((parameter) => parameter.in === "query" && parameter.name)
      .map((parameter) => parameter.name!),
  );
  for (const key of Object.keys(query)) {
    if (!declared.has(key)) throw new CliError(5, "unknown_query_parameter", `Unknown query parameter '${key}'.`);
  }
}

export function buildPath(operation: IndexedOperation, input: StructuredInput): string {
  const values = requireRecord(input.path, "path");
  const declared = operation.pathParameters.filter((parameter) => parameter.in === "path" && parameter.name).map((parameter) => parameter.name!);
  for (const key of Object.keys(values)) {
    if (!declared.includes(key)) throw new CliError(5, "unknown_path_parameter", `Unknown path parameter '${key}'.`);
  }
  return operation.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = values[name];
    if (value === undefined || value === null || !["string", "number"].includes(typeof value)) {
      throw new CliError(5, "missing_path_parameter", `Path parameter '${name}' is required.`);
    }
    return encodeURIComponent(String(value));
  });
}

async function multipartBody(document: OpenApiDocument, operation: IndexedOperation, input: StructuredInput, fileValues: string[]): Promise<FormData> {
  const declaration = requestBody(document, operation);
  const multipart = declaration?.content?.["multipart/form-data"];
  if (!multipart) {
    throw new CliError(5, "multipart_not_supported", `Operation '${operation.id}' does not declare multipart/form-data.`);
  }
  const schema = resolveRef(document, multipart.schema);
  const properties = isObject(schema) && isObject(schema.properties) ? schema.properties : undefined;
  if (!properties) {
    throw new CliError(8, "invalid_openapi", `Operation '${operation.id}' has no multipart field contract.`);
  }
  const form = new FormData();
  const body = requireRecord(input.body, "body");
  for (const [key, value] of Object.entries(body)) {
    if (!(key in properties)) throw new CliError(5, "unknown_multipart_field", `Unknown multipart field '${key}'.`);
    if (value === undefined || value === null) continue;
    if (typeof value === "string") form.append(key, value);
    else if (typeof value === "number" || typeof value === "boolean") form.append(key, String(value));
    else form.append(key, JSON.stringify(value));
  }
  // A contract may declare named binary parts (`properties`) or any number of
  // binary parts under names it derives (`additionalProperties`).
  const extraPartSchema = isObject(schema) ? resolveRef(document, schema.additionalProperties) : undefined;
  let totalBytes = 0;
  for (const fileValue of fileValues) {
    const assignment = parseFileAssignment(fileValue);
    const property = resolveRef(document, properties[assignment.field] ?? extraPartSchema);
    const itemSchema = isObject(property) && property.type === "array" ? resolveRef(document, property.items) : property;
    if (!isObject(itemSchema) || itemSchema.type !== "string" || itemSchema.format !== "binary") {
      throw new CliError(5, "unknown_multipart_file", `Field '${assignment.field}' is not a contract-declared binary upload.`);
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(assignment.path);
    } catch {
      throw new CliError(5, "file_read_failed", `Unable to read upload file '${assignment.path}'.`);
    }
    if (bytes.byteLength > MAX_MULTIPART_FILE_BYTES) {
      throw new CliError(5, "file_too_large", `File '${assignment.path}' exceeds 100 MiB.`);
    }
    totalBytes += bytes.byteLength;
    if (operation.agent.maxRequestBytes !== undefined && totalBytes > operation.agent.maxRequestBytes) {
      throw new CliError(5, "request_too_large", `Upload files for '${operation.id}' exceed the ${operation.agent.maxRequestBytes} byte request limit.`);
    }
    const copy = Uint8Array.from(bytes);
    form.append(assignment.field, new globalThis.Blob([copy]), basename(assignment.path));
  }
  return form;
}

interface RawFilePolicy {
  contentType: "application/octet-stream";
  minimumBytes: number;
  maximumBytes: number;
}

function rawFilePolicy(document: OpenApiDocument, operation: IndexedOperation): RawFilePolicy {
  const declaration = requestBody(document, operation);
  const content = declaration?.content?.["application/octet-stream"];
  const schema = resolveRef(document, content?.schema);
  if (
    declaration?.required !== true ||
    !isObject(schema) ||
    schema.type !== "string" ||
    schema.format !== "binary" ||
    !Number.isSafeInteger(schema.minLength) ||
    !Number.isSafeInteger(schema.maxLength) ||
    (schema.minLength as number) < 1 ||
    (schema.maxLength as number) < (schema.minLength as number) ||
    schema.maxLength !== operation.agent.maxRequestBytes
  ) {
    throw new CliError(
      8,
      "invalid_openapi",
      `Raw operation '${operation.id}' requires a bounded application/octet-stream binary request schema.`,
    );
  }
  return {
    contentType: "application/octet-stream",
    minimumBytes: schema.minLength as number,
    maximumBytes: schema.maxLength as number,
  };
}

function declaredJsonBodyProperties(
  document: OpenApiDocument,
  operation: IndexedOperation,
): Set<string> | undefined {
  const declaration = requestBody(document, operation)?.content?.["application/json"];
  const root = resolveRef(document, declaration?.schema);
  if (!isObject(root) || (root.additionalProperties !== undefined && root.additionalProperties !== false)) {
    return undefined;
  }
  const candidates = [root];
  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    if (Array.isArray(root[key])) {
      for (const candidate of root[key]) {
        const resolved = resolveRef(document, candidate);
        if (isObject(resolved)) candidates.push(resolved);
      }
    }
  }
  const declared = new Set<string>();
  for (const candidate of candidates) {
    const properties = isObject(candidate.properties) ? candidate.properties : undefined;
    if (properties) Object.keys(properties).forEach((key) => declared.add(key));
  }
  return declared.size > 0 ? declared : undefined;
}

function validateJsonBodyProperties(
  document: OpenApiDocument,
  operation: IndexedOperation,
  value: unknown,
): void {
  if (!isObject(value)) return;
  const declared = declaredJsonBodyProperties(document, operation);
  if (!declared) return;
  const unknown = Object.keys(value).filter((key) => !declared.has(key)).sort();
  if (unknown.length === 0) return;
  throw new CliError(
    5,
    "unknown_body_property",
    `Unknown body property '${unknown[0]}'. Allowed properties: ${[...declared].sort().join(", ")}.`,
  );
}

function serializeJsonBody(document: OpenApiDocument, operation: IndexedOperation, value: unknown): string {
  validateJsonBodyProperties(document, operation, value);
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new CliError(5, "invalid_input", "Request body cannot be serialized as JSON.");
  }
  if (serialized === undefined) {
    throw new CliError(5, "invalid_input", "Request body cannot be serialized as JSON.");
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  const maximumBytes = operation.agent.maxRequestBytes!;
  if (bytes > maximumBytes) {
    throw new CliError(5, "request_too_large", `Serialized JSON request exceeds the ${maximumBytes}-byte operation limit.`);
  }
  return serialized;
}

async function openRawFile(path: string, policy: RawFilePolicy, expectedSize?: number) {
  let handle;
  try {
    handle = await open(path, "r");
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) throw new CliError(5, "file_not_regular", `Upload source '${path}' is not a regular file.`);
    if (!Number.isSafeInteger(fileStat.size) || fileStat.size < policy.minimumBytes || fileStat.size > policy.maximumBytes) {
      throw new CliError(
        5,
        "file_size_out_of_bounds",
        `Upload file must contain ${policy.minimumBytes}-${policy.maximumBytes} bytes.`,
      );
    }
    if (expectedSize !== undefined && fileStat.size !== expectedSize) {
      throw new CliError(5, "file_changed", "Upload file changed size between retry attempts.");
    }
    return { handle, size: fileStat.size };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error instanceof CliError) throw error;
    throw new CliError(5, "file_read_failed", `Unable to read upload file '${path}'.`);
  }
}

async function executeRawFileRequest(
  runtime: Runtime,
  profile: ResolvedProfile,
  operation: IndexedOperation,
  url: URL,
  baseHeaders: Headers,
  filePath: string,
  policy: RawFilePolicy,
): Promise<Response> {
  let expectedSize: number | undefined;
  let lastError: CliError | undefined;
  const retryable = operation.agent.idempotency === "supported" || operation.agent.idempotency === "required";
  const attempts = retryable ? MAX_RAW_UPLOAD_ATTEMPTS : 1;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (runtime.signal?.aborted) throw new CliError(130, "interrupted", "Operation interrupted.");
    const { handle, size } = await openRawFile(filePath, policy, expectedSize);
    expectedSize ??= size;
    const stream = handle.createReadStream({ autoClose: true });
    const headers = new Headers(baseHeaders);
    headers.set("Content-Type", policy.contentType);
    headers.set("Content-Length", String(size));
    writeDiagnostic(runtime, `Uploading ${size} bytes${attempt > 1 ? ` (retry ${attempt - 1})` : ""}.`);
    try {
      const init = {
        method: operation.method,
        headers,
        body: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
        redirect: "error" as const,
        signal: runtime.signal,
        duplex: "half" as const,
      } satisfies RequestInit & { duplex: "half" };
      const response = await fetchWithNetworkErrors(runtime, url.toString(), init);
      if (response.ok || !retryable || ![408, 425, 429, 502, 503, 504].includes(response.status) || attempt === attempts) {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      lastError = await responseError(response, `Operation '${operation.id}' temporarily failed.`);
    } catch (error) {
      const cliError = error instanceof CliError ? error : new CliError(7, "network_error", "Upload request failed.");
      if (cliError.exitCode === 130 || !retryable || cliError.exitCode !== 7 || attempt === attempts) throw cliError;
      lastError = cliError;
    } finally {
      stream.destroy();
      await handle.close().catch(() => undefined);
    }
  }
  throw lastError ?? new CliError(7, "upload_failed", "Upload request failed.");
}

function responseHeaders(response: Response): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of ["content-type", "content-length", "etag", "retry-after", "x-request-id"]) {
    const value = response.headers.get(name);
    if (value) result[name] = value;
  }
  return result;
}

async function responseData(response: Response, maximumBytes: number): Promise<unknown> {
  if (response.status === 204) return null;
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new CliError(5, "output_too_large", `Response exceeds the ${maximumBytes}-byte structured output limit.`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maximumBytes) {
    throw new CliError(5, "output_too_large", `Response exceeds the ${maximumBytes}-byte structured output limit.`);
  }
  const type = response.headers.get("content-type")?.toLocaleLowerCase() ?? "";
  const text = new TextDecoder().decode(bytes);
  if (type.includes("json")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new CliError(8, "invalid_server_response", "Server returned invalid JSON.");
    }
  }
  return text;
}

const SAFE_ARTIFACT_FILENAME = /^[\x20-\x7E]{1,160}$/;

function artifactMediaType(value: string | null): string {
  return value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function validateArtifactDisposition(value: string | null, expected: AgentArtifactOutput["disposition"]): void {
  if (!value) throw new CliError(8, "invalid_artifact_response", "Artifact response is missing Content-Disposition.");
  const [rawDisposition, ...parameters] = value.split(";");
  if (rawDisposition?.trim().toLowerCase() !== expected) {
    throw new CliError(8, "invalid_artifact_response", "Artifact response disposition does not match its contract.");
  }
  const filenameParameter = parameters.find((parameter) => /^\s*filename\s*=/i.test(parameter));
  let filename = filenameParameter?.replace(/^\s*filename\s*=\s*/i, "").trim() ?? "";
  if (filename.startsWith('"') && filename.endsWith('"')) filename = filename.slice(1, -1);
  const unsafe = [...filename].some((character) => {
    const code = character.charCodeAt(0);
    return character === "/" || character === "\\" || character === '"' || code < 32 || code === 127;
  });
  if (!SAFE_ARTIFACT_FILENAME.test(filename) || unsafe) {
    throw new CliError(8, "invalid_artifact_response", "Artifact response filename is invalid.");
  }
}

export function validateArtifactResponse(
  response: Response,
  policy: AgentArtifactOutput,
): { expectedBytes?: number } {
  const mediaType = artifactMediaType(response.headers.get("Content-Type"));
  if (!policy.mediaTypes.includes(mediaType)) {
    throw new CliError(8, "invalid_artifact_response", "Artifact response media type does not match its contract.");
  }
  validateArtifactDisposition(response.headers.get("Content-Disposition"), policy.disposition);
  if (!response.body) throw new CliError(8, "invalid_artifact_response", "Artifact response is empty.");
  const declaredLength = response.headers.get("Content-Length");
  if (declaredLength === null) return {};
  if (!/^(?:0|[1-9][0-9]*)$/.test(declaredLength)) {
    throw new CliError(8, "invalid_artifact_response", "Artifact Content-Length is invalid.");
  }
  const expectedBytes = Number(declaredLength);
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > policy.maxArtifactBytes) {
    throw new CliError(8, "invalid_artifact_response", "Artifact Content-Length is outside its contract bounds.");
  }
  return { expectedBytes };
}

function requiresConfirmation(operation: IndexedOperation): boolean {
  return ["write", "destructive", "financial", "security"].includes(operation.agent.risk ?? "read");
}

export interface RunOperationOptions {
  input: StructuredInput;
  files: string[];
  idempotencyKey?: string;
  yes: boolean;
  /** The approval the merchant gave in the dashboard for exactly this request (`Scalius-Approval`). */
  approval?: string;
  save?: string;
  overwrite: boolean;
}

export async function executeOperation(
  runtime: Runtime,
  profile: ResolvedProfile,
  document: OpenApiDocument,
  operation: IndexedOperation,
  options: RunOperationOptions,
): Promise<OperationExecutionResult> {
  if (!profile.token) throw new CliError(3, "not_authenticated", "Authentication is required.");
  if (requiresConfirmation(operation) && !options.yes) {
    throw new CliError(2, "confirmation_required", `Operation '${operation.id}' has ${operation.agent.risk} risk. Re-run with --yes after reviewing the input.`);
  }
  const idempotency = operation.agent.idempotency ?? "none";
  if (idempotency === "required" && !options.idempotencyKey) {
    throw new CliError(5, "idempotency_key_required", `Operation '${operation.id}' requires --idempotency-key.`);
  }
  if (options.idempotencyKey && idempotency === "none") {
    throw new CliError(5, "idempotency_not_supported", `Operation '${operation.id}' does not support idempotency keys.`);
  }
  if (options.idempotencyKey && (!/^[\x21-\x7E]{1,200}$/.test(options.idempotencyKey))) {
    throw new CliError(5, "invalid_idempotency_key", "Idempotency keys must contain 1-200 visible ASCII characters.");
  }
  if (options.files.length > 0 && operation.agent.transport !== "multipart" && operation.agent.transport !== "octet-stream") {
    throw new CliError(5, "file_not_supported", `Operation '${operation.id}' does not declare a file request transport.`);
  }
  if (operation.agent.transport === "octet-stream" && options.files.length !== 1) {
    throw new CliError(5, "raw_file_required", `Raw operation '${operation.id}' requires exactly one --file path.`);
  }
  if (operation.agent.artifactOutput && !options.save) {
    throw new CliError(5, "save_required", `Artifact operation '${operation.id}' requires --save.`);
  }
  if (options.save && !operation.agent.artifactOutput) {
    throw new CliError(5, "save_not_supported", `Operation '${operation.id}' does not declare an artifact output.`);
  }
  const declaration = requestBody(document, operation);
  if (options.input.body !== undefined && operation.agent.transport !== "multipart" && operation.agent.transport !== "octet-stream" && !declaration?.content?.["application/json"]) {
    throw new CliError(5, "body_not_supported", `Operation '${operation.id}' does not declare an application/json body.`);
  }
  if (declaration?.required && options.input.body === undefined && operation.agent.transport !== "multipart" && operation.agent.transport !== "octet-stream") {
    throw new CliError(5, "body_required", `Operation '${operation.id}' requires a request body.`);
  }

  const query = requireRecord(options.input.query, "query");
  validateQuery(operation, query);
  const relative = `${buildPath(operation, options.input)}${serializeQuery(query)}`;
  const url = new URL(relative, `${profile.server}/api/v1/`);
  if (url.origin !== profile.server || !url.pathname.startsWith("/api/v1/")) {
    throw new CliError(8, "invalid_openapi", "Server contract attempted to escape the configured API origin.");
  }
  const headers = bearerHeaders(profile.token);
  if (options.idempotencyKey) headers.set("Idempotency-Key", options.idempotencyKey);
  if (options.approval) headers.set("Scalius-Approval", options.approval);
  let body: BodyInit | undefined;
  let response: Response;
  if (options.files.length > 0 || operation.agent.transport === "multipart") {
    if (operation.agent.transport === "octet-stream") {
      if (options.input.body !== undefined) throw new CliError(5, "body_not_supported", "Raw file operations cannot also send JSON body input.");
      response = await executeRawFileRequest(
        runtime,
        profile,
        operation,
        url,
        headers,
        options.files[0]!,
        rawFilePolicy(document, operation),
      );
    } else {
      body = await multipartBody(document, operation, options.input, options.files);
      response = await fetchWithNetworkErrors(runtime, url.toString(), {
        method: operation.method,
        headers,
        body,
        redirect: "error",
        signal: runtime.signal,
      });
    }
  } else if (options.input.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = serializeJsonBody(document, operation, options.input.body);
    response = await fetchWithNetworkErrors(runtime, url.toString(), {
      method: operation.method,
      headers,
      body,
      redirect: "error",
      signal: runtime.signal,
    });
  } else {
    response = await fetchWithNetworkErrors(runtime, url.toString(), {
      method: operation.method,
      headers,
      redirect: "error",
      signal: runtime.signal,
    });
  }
  if (!response.ok) throw await responseError(response, `Operation '${operation.id}' failed.`);
  const result: OperationExecutionResult = {
    operationId: operation.id,
    status: response.status,
    headers: responseHeaders(response),
  };
  if (options.save) {
    const artifact = operation.agent.artifactOutput!;
    const { expectedBytes } = validateArtifactResponse(response, artifact);
    const bytesWritten = await writeAtomicOutput(options.save, response.body, options.overwrite, {
      maximumBytes: artifact.maxArtifactBytes,
      minimumBytes: 1,
      expectedBytes,
    });
    result.savedTo = options.save;
    result.bytesWritten = bytesWritten;
  } else {
    const maximumBytes = operation.agent.maximumResponseBytes ?? 10 * 1024 * 1024;
    const data = await responseData(response, maximumBytes);
    result.data = operation.agent.exposure === "continuation" && operation.agent.sensitiveOutput === true
      ? await openBrowserContinuation(runtime, data, operation.agent.continuationOutput!)
      : data;
  }
  return result;
}

export async function operationsSearch(
  runtime: Runtime,
  profile: ResolvedProfile,
  query?: string,
  limit = 20,
): Promise<Record<string, unknown>> {
  const { operations } = await getIndexedOperations(runtime, profile);
  const matches = searchOperations(operationsForProfile(profile, operations), query)
    .slice(0, limit).map(({ id, method, path, operation, agent }) => ({
    operationId: id,
    summary: operation.summary ?? null,
    tags: operation.tags ?? [],
    method,
    path,
    surface: agent.surface,
    stability: agent.stability ?? "beta",
    exposure: agent.exposure,
    risk: agent.risk,
    openWorld: agent.openWorld,
    transport: agent.transport,
  }));
  return { query: query ?? null, count: matches.length, operations: matches };
}

export async function operationsRefresh(
  runtime: Runtime,
  profile: ResolvedProfile,
): Promise<Record<string, unknown>> {
  const { operations } = await getIndexedOperations(runtime, profile, true);
  const visible = operationsForProfile(profile, operations);
  return {
    status: "refreshed",
    profile: profile.name,
    surface: profile.credential?.resource ?? "dashboard",
    operationCount: visible.length,
  };
}

export async function operationsDescribe(
  runtime: Runtime,
  profile: ResolvedProfile,
  id: string,
  full = false,
): Promise<Record<string, unknown>> {
  const { document, operations } = await getIndexedOperations(runtime, profile);
  const selected = findOperation(operationsForProfile(profile, operations), id, document);
  return {
    operationId: selected.id,
    summary: selected.operation.summary ?? null,
    description: selected.operation.description ?? null,
    tags: selected.operation.tags ?? [],
    method: selected.method,
    path: selected.path,
    agent: selected.agent,
    rbac: selected.operation["x-scalius-rbac"] ?? null,
    parameters: full ? selected.pathParameters : compactParameters(document, selected),
    requestBody: full ? requestBody(document, selected) ?? null : compactRequestBody(document, selected),
    ...(full ? { responses: selected.operation.responses ?? {} } : {
      inputShape: compactInputShape(document, selected),
      responseStatuses: Object.keys(selected.operation.responses ?? {}).sort(),
      constructionHint: "Group URL values under input.path or input.query and JSON payload fields under input.body; use --full only for exact nested schemas.",
    }),
  };
}

export async function operationsRun(runtime: Runtime, profile: ResolvedProfile, id: string, options: RunOperationOptions): Promise<OperationExecutionResult> {
  const { document, operations } = await getIndexedOperations(runtime, profile);
  return executeOperation(runtime, profile, document, findOperation(operationsForProfile(profile, operations), id, document), options);
}

interface BatchStep {
  id?: string;
  operationId: string;
  input?: StructuredInput;
  idempotencyKey?: string;
}

interface BatchInput {
  steps: BatchStep[];
  stopOnError?: boolean;
}

interface BatchReferenceBudget {
  count: number;
}

function pointerSegments(value: string, currentIndex: number): string[] {
  if (!value.startsWith("#/results/")) {
    throw new CliError(5, "invalid_batch_reference", `Batch reference '${value}' must start with #/results/.`);
  }
  const rawSegments = value.slice(2).split("/");
  if (rawSegments.some((segment) => /~(?:[^01]|$)/.test(segment))) {
    throw new CliError(5, "invalid_batch_reference", `Batch reference '${value}' has invalid JSON Pointer escaping.`);
  }
  const segments = rawSegments.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  const index = Number(segments[1]);
  if (!Number.isSafeInteger(index) || index < 0 || index >= currentIndex) {
    throw new CliError(5, "invalid_batch_reference", `Batch reference '${value}' must target a completed prior result.`);
  }
  if (segments.some((segment) => FORBIDDEN_POINTER_SEGMENTS.has(segment))) {
    throw new CliError(5, "invalid_batch_reference", `Batch reference '${value}' contains a forbidden property.`);
  }
  return segments;
}

function readBatchPointer(results: unknown[], pointer: string, currentIndex: number): unknown {
  const segments = pointerSegments(pointer, currentIndex);
  let current: unknown = { results };
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(segment)) throw new CliError(5, "batch_reference_not_found", `Batch reference '${pointer}' was not found.`);
      current = current[Number(segment)];
      continue;
    }
    if (!isObject(current) || !Object.hasOwn(current, segment)) {
      throw new CliError(5, "batch_reference_not_found", `Batch reference '${pointer}' was not found.`);
    }
    current = current[segment];
  }
  return current;
}

function cloneBatchInput(
  value: unknown,
  results: unknown[],
  currentIndex: number,
  budget: BatchReferenceBudget,
  depth = 0,
): unknown {
  if (depth > MAX_BATCH_REFERENCE_DEPTH) throw new CliError(5, "batch_reference_too_deep", "Batch reference expansion is too deeply nested.");
  if (Array.isArray(value)) return value.map((item) => cloneBatchInput(item, results, currentIndex, budget, depth + 1));
  if (!isObject(value)) return value;
  if (Object.keys(value).length === 1 && typeof value.$ref === "string") {
    budget.count += 1;
    if (budget.count > MAX_BATCH_REFERENCES) throw new CliError(5, "too_many_batch_references", `A batch can contain at most ${MAX_BATCH_REFERENCES} references.`);
    return structuredClone(readBatchPointer(results, value.$ref, currentIndex));
  }
  const clone: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_POINTER_SEGMENTS.has(key)) throw new CliError(5, "invalid_batch_input", `Batch input contains forbidden property '${key}'.`);
    clone[key] = cloneBatchInput(child, results, currentIndex, budget, depth + 1);
  }
  return clone;
}

function resolveBatchInput(step: BatchStep, results: unknown[], currentIndex: number, budget: BatchReferenceBudget): StructuredInput {
  const resolved = cloneBatchInput(step.input ?? {}, results, currentIndex, budget) as StructuredInput;
  const bytes = Buffer.byteLength(JSON.stringify(resolved));
  if (bytes > MAX_BATCH_EXPANDED_BYTES) {
    throw new CliError(5, "batch_expansion_too_large", `Expanded batch input exceeds ${MAX_BATCH_EXPANDED_BYTES} bytes.`);
  }
  return resolved;
}

function parseBatch(value: StructuredInput): BatchInput {
  const raw = value.body ?? value;
  if (!isObject(raw) || !Array.isArray(raw.steps)) throw new CliError(5, "invalid_batch", "Batch input must contain a steps array.");
  if (raw.steps.length < 1 || raw.steps.length > 20) throw new CliError(5, "invalid_batch", "A batch must contain 1-20 steps.");
  const steps = raw.steps.map((candidate, index) => {
    if (!isObject(candidate) || typeof candidate.operationId !== "string") {
      throw new CliError(5, "invalid_batch", `Batch step ${index + 1} requires operationId.`);
    }
    if (candidate.id !== undefined && (typeof candidate.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(candidate.id))) {
      throw new CliError(5, "invalid_batch", `Batch step ${index + 1} has an invalid id.`);
    }
    return candidate as unknown as BatchStep;
  });
  const ids = steps.flatMap((step) => step.id ? [step.id] : []);
  if (new Set(ids).size !== ids.length) throw new CliError(5, "invalid_batch", "Batch step ids must be unique.");
  return { steps, stopOnError: raw.stopOnError !== false };
}

export async function operationsBatch(runtime: Runtime, profile: ResolvedProfile, input: StructuredInput, yes: boolean): Promise<Record<string, unknown>> {
  const { document, operations } = await getIndexedOperations(runtime, profile);
  const batch = parseBatch(input);
  const selectedSteps = batch.steps.map((step) => {
    const selected = findOperation(operations, step.operationId, document);
    if (selected.agent.batch === "forbidden") throw new CliError(5, "batch_forbidden", `Operation '${selected.id}' cannot run in a batch.`);
    if (selected.agent.transport === "octet-stream") throw new CliError(5, "batch_forbidden", `Raw file operation '${selected.id}' cannot run in a batch.`);
    return { step, selected };
  });
  const hasRisk = selectedSteps.some(({ selected }) => requiresConfirmation(selected));
  if (hasRisk && !yes) {
    throw new CliError(2, "confirmation_required", "Batch contains write, destructive, financial, or security operations. Re-run with --yes after reviewing every step.");
  }
  const results: unknown[] = [];
  let firstError: CliError | undefined;
  const referenceBudget = { count: 0 };
  for (const [index, { step, selected }] of selectedSteps.entries()) {
    try {
      const result = await executeOperation(runtime, profile, document, selected, {
        input: resolveBatchInput(step, results, index, referenceBudget),
        files: [],
        idempotencyKey: step.idempotencyKey,
        yes,
        overwrite: false,
      });
      results.push({ index, ...(step.id ? { id: step.id } : {}), ok: true, ...result });
    } catch (error) {
      const cliError = error instanceof CliError ? error : new CliError(8, "unexpected_error", error instanceof Error ? error.message : "Unexpected error.");
      firstError ??= cliError;
      results.push({ index, ...(step.id ? { id: step.id } : {}), ok: false, operationId: step.operationId, error: { code: cliError.errorCode, message: cliError.message } });
      if (batch.stopOnError) throw new CliError(cliError.exitCode, "batch_step_failed", `Batch stopped at step ${index + 1}: ${cliError.message}`, { results });
    }
  }
  if (firstError) {
    throw new CliError(firstError.exitCode, "batch_steps_failed", "One or more batch steps failed.", { results });
  }
  return { count: results.length, results };
}
