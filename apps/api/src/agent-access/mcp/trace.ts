/**
 * Local-development tracing of MCP requests: how long each phase of a request
 * took (authority, authorization, validation, approval, the in-process route,
 * shaping, audit) and what the agent got back, as one `mcp.trace` log line per
 * request and, for a tool call, in the result's `_meta` under
 * `MCP_TRACE_META_KEY`, so a client sees the server's own numbers.
 *
 * On only when the API's own origin is loopback (`wrangler dev`): a deployed
 * store never records phases nor logs a response. Request arguments and
 * responses are logged with secret-looking fields redacted, a one-time secret
 * or sensitive continuation is never logged, and each is cut to
 * `TRACE_VALUE_MAX_BYTES`.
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

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const SECRET_FIELD = /secret|token|password|passphrase|apikey|api_key|privatekey|private_key|otp|cvv|cardnumber|pepper|^key$|signingkey|webhookkey/i;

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
  method: string | null;
  tool?: string;
  operationId?: string;
  args?: unknown;
  phases: McpTracePhase[];
  withheld?: string;
  emitted: boolean;
}

export interface McpTraceSummary {
  traceId: string;
  totalMs: number;
  phases: McpTracePhase[];
}

const storage = new AsyncLocalStorage<McpTrace>();

/** Tracing runs only on a loopback API origin, never on a deployed store. */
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

export function startMcpTrace(surface: string): McpTrace {
  return {
    traceId: `mtr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    surface,
    startedAt: performance.now(),
    method: null,
    phases: [],
    emitted: false,
  };
}

export function runWithMcpTrace<T>(trace: McpTrace, run: () => T): T {
  return storage.run(trace, run);
}

/** The trace of the request in progress, or undefined (tracing off). */
export function currentMcpTrace(): McpTrace | undefined {
  return storage.getStore();
}

type PhaseLabel = Pick<McpTracePhase, "step" | "operationId">;

function record(trace: McpTrace, phase: string, started: number, label?: PhaseLabel): void {
  trace.phases.push({
    phase,
    at: Math.round((started - trace.startedAt) * 10) / 10,
    ms: Math.round((performance.now() - started) * 10) / 10,
    ...(label?.step ? { step: label.step } : {}),
    ...(label?.operationId ? { operationId: label.operationId } : {}),
  });
}

/** Times one asynchronous phase of the request; runs `work` untouched when tracing is off. */
export async function tracePhase<T>(phase: string, work: () => Promise<T> | T, label?: PhaseLabel): Promise<T> {
  const trace = storage.getStore();
  if (!trace) return work();
  const started = performance.now();
  try {
    return await work();
  } finally {
    record(trace, phase, started, label);
  }
}

/** Times one synchronous phase (validation, shaping); runs `work` untouched when tracing is off. */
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

/** Names the tool, its operation and its arguments (redacted) on the trace. */
export function noteMcpTraceTool(tool: string, args: unknown): void {
  const trace = storage.getStore();
  if (!trace) return;
  trace.tool = tool;
  const operationId = args && typeof args === "object" ? (args as { operationId?: unknown }).operationId : undefined;
  if (typeof operationId === "string") trace.operationId = operationId;
  trace.args = redactSecrets(args);
}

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

/**
 * Logs the request's trace once (later calls do nothing) and returns its
 * summary. `result` is what the client receives; `status` an HTTP status
 * when there is no tool result (a handshake, a listing).
 */
export function finishMcpTrace(result?: unknown, status?: number): McpTraceSummary | null {
  const trace = storage.getStore();
  if (!trace || trace.emitted) return null;
  trace.emitted = true;
  const totalMs = Math.round((performance.now() - trace.startedAt) * 10) / 10;
  const summary: McpTraceSummary = { traceId: trace.traceId, totalMs, phases: trace.phases };
  const isError = Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError);
  const response = trace.withheld
    ? { withheld: trace.withheld }
    : result === undefined
      ? undefined
      : boundedTraceValue(redactSecrets(resultPayload(result)));
  const readable = trace.phases.map((phase) => `${phase.phase}${phase.step ? `[${phase.step}]` : ""}=${phase.ms}`).join(" ");
  console.log(`[mcp-trace] ${trace.traceId} ${trace.surface} ${trace.tool ?? trace.method ?? "?"}${trace.operationId ? ` ${trace.operationId}` : ""} ${totalMs}ms${isError ? " ERROR" : ""} | ${readable}`);
  logOpsEvent("info", "mcp.trace", {
    traceId: trace.traceId,
    surface: trace.surface,
    method: trace.method,
    tool: trace.tool,
    operationId: trace.operationId,
    totalMs,
    ...(status !== undefined ? { status } : {}),
    ...(result !== undefined ? { isError } : {}),
    phases: trace.phases.map((phase) => ({ ...phase })),
    ...(trace.args !== undefined ? { args: boundedTraceValue(trace.args) } : {}),
    ...(response !== undefined ? { response } : {}),
  });
  return summary;
}

/**
 * Runs one tool call under the trace: names it, logs it when it finishes, and
 * adds the summary to the result's `_meta` for the client. Without a trace
 * the tool runs exactly as it would untraced.
 */
export async function traceTool<R>(tool: string, args: unknown, run: () => Promise<R>): Promise<R> {
  if (!storage.getStore()) return run();
  noteMcpTraceTool(tool, args);
  const result = await run();
  const summary = finishMcpTrace(result);
  if (!summary || !result || typeof result !== "object" || !Array.isArray((result as { content?: unknown }).content)) return result;
  const existing = (result as { _meta?: Record<string, unknown> })._meta;
  return { ...result, _meta: { ...(existing ?? {}), [MCP_TRACE_META_KEY]: summary } } as R;
}
