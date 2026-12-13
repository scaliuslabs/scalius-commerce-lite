import type { Readable, Writable } from "node:stream";
import type { InitHarness } from "./harness.js";

export type OutputMode = "human" | "json";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one local program (a harness CLI) with arguments, never through a shell. */
export type CommandRunner = (command: string, args: string[], options?: { timeoutMs?: number }) => Promise<CommandResult>;

/** A started program whose stdin and stdout carry newline-delimited messages (the stdio MCP bridge). */
export interface StdioProcess {
  stdin: Writable;
  stdout: Readable;
  /** Ends the program; resolves once it is gone. */
  stop: () => Promise<void>;
}

/** Starts one local program with piped stdin and stdout, never through a shell. */
export type ProcessSpawner = (command: string, args: string[], options?: { env?: Record<string, string> }) => StdioProcess;

export interface Runtime {
  env: NodeJS.ProcessEnv;
  fetch: typeof globalThis.fetch;
  homedir: () => string;
  now: () => number;
  openUrl: (url: string) => Promise<unknown>;
  platform: NodeJS.Platform;
  signal?: AbortSignal;
  sleep: (milliseconds: number) => Promise<void>;
  stdin: Readable & { isTTY?: boolean; setRawMode?: (enabled: boolean) => void };
  stdout: Writable & { isTTY?: boolean };
  stderr: Writable & { isTTY?: boolean };
  /** Local program runner for harness registration; absent means no harness CLI can be driven. */
  run?: CommandRunner;
  /** Absolute path of the running CLI entry script, for the stdio MCP launch command. */
  entryScript?: string;
  /** The working directory, where a project install (`node_modules/scalius`) is looked for; absent means none is. */
  cwd?: () => string;
  /** Starts the stdio bridge for `doctor --latency`; absent means it cannot be timed. */
  spawn?: ProcessSpawner;
}

export interface Profile {
  server: string;
  /** The agents `scalius init` connected with this profile; `scalius doctor` checks these by default. */
  harnesses?: InitHarness[];
}

export interface ConfigFile {
  version: 1;
  activeProfile?: string;
  activeProfiles?: Partial<Record<"dashboard" | "storefront", string>>;
  profiles: Record<string, Profile>;
}

export interface PendingAcknowledgement {
  deviceCode: string;
}

export interface StoredCredential {
  token: string;
  resource?: "dashboard" | "storefront";
  createdAt: string;
  credentialId?: string;
  expiresAt?: string;
  pendingAcknowledgement?: PendingAcknowledgement;
}

export interface CredentialsFile {
  version: 1;
  credentials: Record<string, StoredCredential>;
}

export interface ResolvedProfile {
  name: string;
  server: string;
  token?: string;
  tokenSource?: "environment" | "disk";
  credential?: StoredCredential;
}

export interface AgentMetadata {
  surface?: "dashboard" | "storefront" | "system";
  exposure?: "execute" | "continuation" | "device" | "excluded";
  /** The app-API tier: stable changes only additively; beta (every storefront operation) may change. */
  stability?: "stable" | "beta" | "internal";
  principals?: Array<"admin" | "visitor" | "customer" | "internal">;
  risk?: "read" | "write" | "destructive" | "financial" | "security";
  openWorld?: boolean;
  idempotency?: "none" | "supported" | "required";
  revision?: "none" | "optional" | "required";
  batch?: "parallel" | "sequential" | "forbidden";
  transport?: "json" | "multipart" | "octet-stream" | "continuation";
  maximumResponseBytes?: number;
  maxRequestBytes?: number;
  sensitiveOutput?: boolean;
  oneTimeSecretOutput?: boolean;
  requiredClientAction?: "direct-upload";
  artifactOutput?: AgentArtifactOutput;
  continuationOutput?: AgentContinuationOutput;
  exclusionReason?: string;
  /** Registry additions (S2): when to use, dry-run support, an extra confirmation gate, opt-in grant scope. */
  when?: string;
  dryRun?: string;
  confirmation?: "required" | "none";
  grantScope?: string;
}

export interface AgentArtifactOutput {
  mediaTypes: string[];
  disposition: "attachment" | "inline";
  filenamePolicy: "content-disposition";
  maxArtifactBytes: number;
  delivery: "direct-stream" | "authenticated-handle";
}

export interface AgentContinuationOutput {
  method: "POST";
  urlJsonPointer: string;
  fieldsJsonPointer: string;
  sensitiveFields: string[];
}

export interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: OpenApiParameter[];
  requestBody?: OpenApiRequestBody;
  responses?: Record<string, unknown>;
  security?: unknown;
  [key: string]: unknown;
  "x-scalius-agent"?: AgentMetadata;
  "x-scalius-rbac"?: unknown;
}

export interface OpenApiParameter {
  name?: string;
  in?: "path" | "query" | "header" | "cookie";
  required?: boolean;
  schema?: unknown;
  $ref?: string;
}

export interface OpenApiRequestBody {
  required?: boolean;
  content?: Record<string, { schema?: unknown }>;
  $ref?: string;
}

export interface OpenApiDocument {
  openapi?: string;
  paths?: Record<string, OpenApiPathItem>;
  components?: Record<string, unknown>;
  "x-scalius-workflows"?: unknown;
}

export interface OpenApiPathItem {
  parameters?: OpenApiParameter[];
  [method: string]: OpenApiOperation | OpenApiParameter[] | unknown;
}

export interface IndexedOperation {
  id: string;
  method: string;
  path: string;
  pathParameters: OpenApiParameter[];
  operation: OpenApiOperation;
  agent: AgentMetadata;
}

export interface StructuredInput {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
}

export interface FileAssignment {
  field: string;
  path: string;
}

export interface OperationExecutionResult {
  operationId: string;
  status: number;
  headers: Record<string, string>;
  data?: unknown;
  savedTo?: string;
  bytesWritten?: number;
}
