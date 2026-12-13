/**
 * Tracing of MCP requests, in one of two modes chosen by the API's own origin.
 *
 * - `local` (a loopback origin: `wrangler dev`): how long each phase of a
 *   request took (authority, authorization, validation, approval, the
 *   in-process route, shaping, audit) and what the agent got back, as one
 *   `mcp.trace` log line per request and, for a tool call, in the result's
 *   `_meta` under `MCP_TRACE_META_KEY`, so a client sees the server's own
 *   numbers. Request arguments and responses are logged with secret-looking
 *   fields redacted, a one-time secret or sensitive continuation is never
 *   logged, and each is cut to `TRACE_VALUE_MAX_BYTES`.
 * - `metrics` (every other origin: a deployed store): numbers only. The same
 *   `tracePhase` hooks add each phase's time to its group (auth, route, audit,
 *   approval, shape); arguments and responses are never stored and nothing is
 *   logged. Each tool call writes one Workers Analytics Engine data point
 *   (`AGENT_METRICS`, a no-op without the binding), every JSON answer carries
 *   a `Server-Timing` header, and a W3C `traceparent` the client sent is
 *   validated and its trace id carried to the audit row and the result.
 *
 * Workers clocks advance only across I/O, so a phase that does no I/O (input
 * validation, shaping) reads 0 ms: the numbers are the I/O-bound cost, which
 * is where an MCP request spends its time.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { logOpsEvent, type OpsLogMetadata } from "../../utils/ops-log";

/** Where a traced tool result carries its trace for the client. */
export const MCP_TRACE_META_KEY = "dev.scalius/trace";
/** The most bytes of a request's arguments or response one log line carries. */
export const TRACE_VALUE_MAX_BYTES = 4096;
/** The largest request body read for `params._meta.traceparent`; a larger one keeps only the header's. */
export const TRACEPARENT_PEEK_MAX_BYTES = 64 * 1024;

/** The phase groups the metrics, the `Server-Timing` header and the summary report, in this order. */
export const MCP_PHASE_GROUPS = ["auth", "route", "audit", "approval", "shape"] as const;
export type McpPhaseGroup = (typeof MCP_PHASE_GROUPS)[number];
export type McpTraceMode = "local" | "metrics";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const SECRET_FIELD = /secret|token|password|passphrase|apikey|api_key|privatekey|private_key|otp|cvv|cardnumber|pepper|^key$|signingkey|webhookkey/i;
/** A W3C trace context `traceparent` (version-traceid-parentid-flags), lowercase hex only. */
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const ALL_ZERO = /^0+$/;
/** What a metrics blob may carry: a manifest id or an error code, never free text. */
const METRIC_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const RISKS = ["read", "write", "destructive", "financial", "security"] as const;
const GRANT_KINDS = new Set(["oauth", "pat", "cli"]);

export interface McpTracePhase {
  phase: string;
  /** When the phase started, in ms from the request's start: nested and parallel phases read as a timeline. */
  at: number;
  ms: number;
  step?: string;
  operationId?: string;
}

export interface McpTrace {
  readonly traceId: string;
  readonly surface: string;
  readonly startedAt: number;
  readonly mode: McpTraceMode;
  method: string | null;
  tool?: string;
  /** Local mode: the operation the arguments name, for the log line. */
  operationId?: string;
  args?: unknown;
  /** Local mode only: every phase in order. Metrics mode keeps only `groupMs`. */
  phases: McpTracePhase[];
  /** Time spent per phase group; parallel phases add up. */
  groupMs: Record<McpPhaseGroup, number>;
  withheld?: string;
  emitted: boolean;
  /** The trace id of a valid W3C `traceparent` the client sent. */
  w3cTraceId?: string;
  /** The Analytics Engine dataset each tool call writes its data point to. */
  metrics?: AnalyticsEngineDataset;
  /** The store's API hostname, so stores sharing an account's dataset stay apart. */
  store?: string;
  /** Read from the authorized manifest entry and principal, never from the arguments. */
  observed: { operationId?: string; risk?: (typeof RISKS)[number]; grantKind?: string };
}

export interface McpTraceSummary {
  /** Local mode: this server's own trace id, as in the log line. */
  traceId?: string;
  w3cTraceId?: string;
  totalMs: number;
  timing: Record<McpPhaseGroup, number>;
  /** Local mode only. */
  phases?: McpTracePhase[];
}

export interface StartMcpTraceOptions {
  mode?: McpTraceMode;
  metrics?: AnalyticsEngineDataset;
  w3cTraceId?: string;
  store?: string;
}

const storage = new AsyncLocalStorage<McpTrace>();

/** Full tracing (arguments, responses, logs) runs only on a loopback API origin, never on a deployed store. */
export function mcpTraceEnabled(env: Pick<Env, "PUBLIC_API_BASE_URL">): boolean {
  const configured = env.PUBLIC_API_BASE_URL?.trim();
  if (!configured) return false;
  try {
    const hostname = new URL(configured).hostname;
    return LOOPBACK_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost");
  } catch {
    return false;
  }
}

/** `local` on a loopback API origin; `metrics` (numbers only) everywhere else. */
export function mcpTraceMode(env: Pick<Env, "PUBLIC_API_BASE_URL">): McpTraceMode {
  return mcpTraceEnabled(env) ? "local" : "metrics";
}

function emptyGroups(): Record<McpPhaseGroup, number> {
  return { auth: 0, route: 0, audit: 0, approval: 0, shape: 0 };
}

export function startMcpTrace(surface: string, options: StartMcpTraceOptions = {}): McpTrace {
  return {
    traceId: `mtr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    surface,
    startedAt: performance.now(),
    mode: options.mode ?? "local",
    method: null,
    phases: [],
    groupMs: emptyGroups(),
    emitted: false,
    observed: {},
    ...(options.w3cTraceId ? { w3cTraceId: options.w3cTraceId } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.store ? { store: options.store } : {}),
  };
}

export function runWithMcpTrace<T>(trace: McpTrace, run: () => T): T {
  return storage.run(trace, run);
}

/** The trace of the request in progress, or undefined (not an MCP request). */
export function currentMcpTrace(): McpTrace | undefined {
  return storage.getStore();
}

/** The W3C trace id the client sent with the request in progress, for its audit row. */
export function currentMcpW3cTraceId(): string | undefined {
  return storage.getStore()?.w3cTraceId;
}

// ─── Phases ──────────────────────────────────────────────────────────────────

const groupCache = new Map<string, McpPhaseGroup | null>();

/**
 * The group a phase's time counts toward. Only leaf phases are grouped: a
 * phase that wraps others (`http.respond`, `step`, `dry_run`,
 * `write.confirmation`, `write.validate_before_approval`, `answer.*`) counts
 * toward none, so nested time is never counted twice.
 */
export function mcpPhaseGroup(phase: string): McpPhaseGroup | null {
  const cached = groupCache.get(phase);
  if (cached !== undefined) return cached;
  let group: McpPhaseGroup | null = null;
  if (phase === "auth.principal" || phase === "auth.rate_limit" || phase === "operation.authorize"
    || phase === "dispatch.refresh_principal" || phase === "dispatch.authorize" || phase === "dispatch.rate_limit") group = "auth";
  else if (phase.startsWith("dispatch.route") || phase === "dispatch.read_response") group = "route";
  else if (phase === "dispatch.audit" || phase === "dispatch.attribution" || phase === "approval.audit_denied") group = "audit";
  else if (phase.startsWith("approval.") || phase === "write.confirm_policy") group = "approval";
  else if (phase === "result.shape") group = "shape";
  groupCache.set(phase, group);
  return group;
}

type PhaseLabel = Pick<McpTracePhase, "step" | "operationId">;

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function record(trace: McpTrace, phase: string, started: number, label?: PhaseLabel): void {
  const ms = performance.now() - started;
  const group = mcpPhaseGroup(phase);
  if (group) trace.groupMs[group] += ms;
  if (trace.mode !== "local") return;
  trace.phases.push({
    phase,
    at: round(started - trace.startedAt),
    ms: round(ms),
    ...(label?.step ? { step: label.step } : {}),
    ...(label?.operationId ? { operationId: label.operationId } : {}),
  });
}

/**
 * Two phases name what the call is: the principal it resolved (its grant
 * kind) and the manifest entry it authorized (operation id and risk). Both
 * are server values; nothing here reads the client's arguments.
 */
function observe(trace: McpTrace, phase: string, value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (phase === "auth.principal") {
    const kind = (value as { grantKind?: unknown }).grantKind;
    if (typeof kind === "string" && GRANT_KINDS.has(kind)) trace.observed.grantKind = kind;
  } else if (phase === "operation.authorize") {
    const { operationId, risk } = value as { operationId?: unknown; risk?: unknown };
    if (typeof operationId !== "string" || !METRIC_ID.test(operationId)) return;
    const seen = trace.observed.operationId;
    trace.observed.operationId = seen === undefined || seen === operationId ? operationId : "multiple";
    // A call that touches several operations reports its highest risk.
    const rank = RISKS.indexOf(risk as (typeof RISKS)[number]);
    if (rank >= RISKS.indexOf(trace.observed.risk ?? "read")) trace.observed.risk = RISKS[rank];
  }
}

/** Times one asynchronous phase of the request; runs `work` untouched outside a trace. */
export async function tracePhase<T>(phase: string, work: () => Promise<T> | T, label?: PhaseLabel): Promise<T> {
  const trace = storage.getStore();
  if (!trace) return work();
  const started = performance.now();
  try {
    const value = await work();
    observe(trace, phase, value);
    return value;
  } finally {
    record(trace, phase, started, label);
  }
}

/** Times one synchronous phase (validation, shaping); runs `work` untouched outside a trace. */
export function tracePhaseSync<T>(phase: string, work: () => T, label?: PhaseLabel): T {
  const trace = storage.getStore();
  if (!trace) return work();
  const started = performance.now();
  try {
    return work();
  } finally {
    record(trace, phase, started, label);
  }
}

/** Keeps this request's response out of the log (a one-time secret, a sensitive continuation). */
export function withholdMcpTraceResponse(reason: string): void {
  const trace = storage.getStore();
  if (trace) trace.withheld = reason;
}

/** Names the tool, its operation and its arguments (redacted) on a local trace; a metrics trace keeps only the tool. */
export function noteMcpTraceTool(tool: string, args: unknown): void {
  const trace = storage.getStore();
  if (!trace) return;
  trace.tool = tool;
  if (trace.mode !== "local") return;
  const operationId = args && typeof args === "object" ? (args as { operationId?: unknown }).operationId : undefined;
  if (typeof operationId === "string") trace.operationId = operationId;
  trace.args = redactSecrets(args);
}

// ─── Local log values ────────────────────────────────────────────────────────

/** Replaces the value of every secret-looking field, at any depth. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth]";
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      SECRET_FIELD.test(key) && entry !== null && entry !== undefined && typeof entry !== "boolean"
        ? "[redacted]"
        : redactSecrets(entry, depth + 1),
    ]));
  }
  return value;
}

/** A value for the log: itself when it fits `TRACE_VALUE_MAX_BYTES`, else its JSON cut to that size. */
export function boundedTraceValue(value: unknown): OpsLogMetadata[string] {
  const json = JSON.stringify(value) ?? "null";
  const bytes = new TextEncoder().encode(json).byteLength;
  if (bytes <= TRACE_VALUE_MAX_BYTES) return JSON.parse(json) as OpsLogMetadata[string];
  let cut = json.slice(0, TRACE_VALUE_MAX_BYTES);
  while (new TextEncoder().encode(cut).byteLength > TRACE_VALUE_MAX_BYTES) cut = cut.slice(0, -16);
  return { truncated: true, bytes, preview: `${cut}...` };
}

function resultPayload(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const value = result as { structuredContent?: unknown; content?: unknown; isError?: unknown };
  if (value.structuredContent !== undefined) return value.structuredContent;
  return value.content ?? value;
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

/** `ok`, `input_required`, `exception`, or the error code the agent received (`error` when it has none). */
export function mcpToolOutcome(result: unknown, thrown = false): string {
  if (thrown) return "exception";
  if (!result || typeof result !== "object") return "ok";
  const value = result as { isError?: unknown; resultType?: unknown; structuredContent?: { ok?: unknown; error?: { code?: unknown } } };
  if (value.resultType === "input_required") return "input_required";
  if (value.isError !== true && value.structuredContent?.ok !== false) return "ok";
  const code = value.structuredContent?.error?.code;
  return typeof code === "string" && METRIC_ID.test(code) ? code : "error";
}

/** The UTF-8 size of the text the agent received (resource links and other parts count nothing). */
function resultBytes(result: unknown): number {
  const content = result && typeof result === "object" ? (result as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  for (const part of content) {
    const text = part && typeof part === "object" ? (part as { text?: unknown }).text : undefined;
    if (typeof text === "string") bytes += new TextEncoder().encode(text).byteLength;
  }
  return bytes;
}

/**
 * The one data point a tool call writes. Blobs: tool, operation id (or ""),
 * risk, outcome, surface, grant kind, store host; doubles: total ms, each
 * phase group's ms, result bytes; index: surface. Every value is a server
 * name or a number: never arguments, responses, record ids or tokens.
 */
export function mcpMetricsDataPoint(trace: McpTrace, totalMs: number, outcome: string, bytes: number): AnalyticsEngineDataPoint {
  return {
    indexes: [trace.surface],
    blobs: [
      trace.tool ?? "",
      trace.observed.operationId ?? "",
      trace.observed.risk ?? "",
      outcome,
      trace.surface,
      trace.observed.grantKind ?? "",
      trace.store ?? "",
    ],
    doubles: [totalMs, ...MCP_PHASE_GROUPS.map((group) => round(trace.groupMs[group])), bytes],
  };
}

function writeMetrics(trace: McpTrace, totalMs: number, outcome: string, bytes: number): void {
  if (!trace.metrics || !trace.tool) return;
  try {
    // Fire-and-forget: the runtime sends it after the response, and a failed write never fails the call.
    trace.metrics.writeDataPoint(mcpMetricsDataPoint(trace, totalMs, outcome, bytes));
  } catch {
    // Metrics are best effort.
  }
}

function timing(trace: McpTrace): Record<McpPhaseGroup, number> {
  const groups = emptyGroups();
  for (const group of MCP_PHASE_GROUPS) groups[group] = round(trace.groupMs[group]);
  return groups;
}

/** `Server-Timing` for the request so far: total and each phase group, numbers only. */
export function mcpServerTiming(trace: McpTrace): string {
  return [
    `total;dur=${round(performance.now() - trace.startedAt)}`,
    ...MCP_PHASE_GROUPS.map((group) => `${group};dur=${round(trace.groupMs[group])}`),
  ].join(", ");
}

/** `response` with `Server-Timing`; a stream is returned as is, its tool still running. */
export function withServerTiming(response: Response, trace: McpTrace): Response {
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) return response;
  const headers = new Headers(response.headers);
  headers.set("Server-Timing", mcpServerTiming(trace));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// ─── Trace correlation ───────────────────────────────────────────────────────

/** The trace id of a valid W3C `traceparent`, or null for anything malformed. */
export function parseTraceparent(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 512) return null;
  const match = TRACEPARENT.exec(value.trim());
  if (!match) return null;
  const [, version, traceId, parentId, , rest] = match;
  if (version === "ff" || (version === "00" && rest !== undefined)) return null;
  if (ALL_ZERO.test(traceId!) || ALL_ZERO.test(parentId!)) return null;
  return traceId!;
}

/**
 * The W3C trace id a request carries: its JSON-RPC `params._meta.traceparent`
 * (what an MCP client sets per call), else its `traceparent` header. Only a
 * tool call's body of known size up to `TRACEPARENT_PEEK_MAX_BYTES` is read.
 */
export async function requestW3cTraceId(request: Request): Promise<string | undefined> {
  const header = parseTraceparent(request.headers.get("traceparent")) ?? undefined;
  const method = request.headers.get("Mcp-Method")?.trim();
  if (request.method !== "POST" || request.body === null || (method && method !== "tools/call")) return header;
  const length = Number(request.headers.get("Content-Length") ?? Number.NaN);
  if (!Number.isFinite(length) || length > TRACEPARENT_PEEK_MAX_BYTES) return header;
  try {
    const text = await request.clone().text();
    if (!text.includes("traceparent")) return header;
    const body = JSON.parse(text) as { params?: { _meta?: { traceparent?: unknown } } } | null;
    return parseTraceparent(body?.params?._meta?.traceparent) ?? header;
  } catch {
    return header;
  }
}

// ─── Finishing ───────────────────────────────────────────────────────────────

function emit(trace: McpTrace, result: unknown, status: number | undefined, thrown: boolean): McpTraceSummary {
  trace.emitted = true;
  const totalMs = round(performance.now() - trace.startedAt);
  const summary: McpTraceSummary = {
    ...(trace.mode === "local" ? { traceId: trace.traceId } : {}),
    ...(trace.w3cTraceId ? { w3cTraceId: trace.w3cTraceId } : {}),
    totalMs,
    timing: timing(trace),
    ...(trace.mode === "local" ? { phases: trace.phases } : {}),
  };
  const outcome = mcpToolOutcome(result, thrown);
  writeMetrics(trace, totalMs, outcome, resultBytes(result));
  if (trace.mode !== "local") return summary;

  const isError = Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError);
  const response = trace.withheld
    ? { withheld: trace.withheld }
    : result === undefined
      ? undefined
      : boundedTraceValue(redactSecrets(resultPayload(result)));
  const readable = trace.phases.map((phase) => `${phase.phase}${phase.step ? `[${phase.step}]` : ""}=${phase.ms}`).join(" ");
  console.log(`[mcp-trace] ${trace.traceId} ${trace.surface} ${trace.tool ?? trace.method ?? "?"}${trace.operationId ? ` ${trace.operationId}` : ""} ${totalMs}ms${isError || thrown ? " ERROR" : ""} | ${readable}`);
  logOpsEvent("info", "mcp.trace", {
    traceId: trace.traceId,
    ...(trace.w3cTraceId ? { w3cTraceId: trace.w3cTraceId } : {}),
    surface: trace.surface,
    method: trace.method,
    tool: trace.tool,
    operationId: trace.operationId,
    totalMs,
    ...(status !== undefined ? { status } : {}),
    ...(result !== undefined || thrown ? { isError: isError || thrown } : {}),
    phases: trace.phases.map((phase) => ({ ...phase })),
    ...(trace.args !== undefined ? { args: boundedTraceValue(trace.args) } : {}),
    ...(response !== undefined ? { response } : {}),
  });
  return summary;
}

/**
 * Closes the request's trace once (later calls do nothing) and returns its
 * summary: a local trace logs, a tool call writes its data point. `result`
 * is what the client receives; `status` an HTTP status when there is no tool
 * result (a handshake, a listing).
 */
export function finishMcpTrace(result?: unknown, status?: number): McpTraceSummary | null {
  const trace = storage.getStore();
  if (!trace || trace.emitted) return null;
  return emit(trace, result, status, false);
}

/**
 * Runs one tool call under the trace: names it, closes the trace when it
 * finishes (or throws), and adds the summary to the result's `_meta`: always
 * on a local trace, on a metrics trace only when the client sent a
 * `traceparent` (the summary then carries its trace id). Without a trace the
 * tool runs exactly as it would untraced.
 */
export async function traceTool<R>(tool: string, args: unknown, run: () => Promise<R>): Promise<R> {
  const trace = storage.getStore();
  if (!trace) return run();
  noteMcpTraceTool(tool, args);
  let result: R;
  try {
    result = await run();
  } catch (error) {
    if (!trace.emitted) emit(trace, undefined, undefined, true);
    throw error;
  }
  const summary = finishMcpTrace(result);
  if (!summary || (trace.mode !== "local" && !trace.w3cTraceId)) return result;
  if (!result || typeof result !== "object" || !Array.isArray((result as { content?: unknown }).content)) return result;
  const existing = (result as { _meta?: Record<string, unknown> })._meta;
  return { ...result, _meta: { ...(existing ?? {}), [MCP_TRACE_META_KEY]: summary } } as R;
}
