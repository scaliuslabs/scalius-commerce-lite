import { createInterface } from "node:readline";
import { MCP_PROTOCOL_VERSION, type Audience } from "./mcp-client.js";
import { launchesThroughNpx, type LaunchCommand } from "./plugin.js";
import type { Runtime, StdioProcess } from "./types.js";
import { packageVersion } from "./version.js";

// `scalius doctor --latency`: what an agent session waits for, measured the
// way a harness pays it. Each run starts the stdio bridge with the launch
// command a harness registered, then times the handshake, `tools/list` and
// one bounded read through it. The server's own time for the read sits beside
// the client's when the store returns its trace (local stacks only).

/** Where a traced tool result carries the server's own timing (local stacks). */
export const TRACE_META_KEY = "dev.scalius/trace";
const REQUEST_TIMEOUT_MS = 60_000;
const READ_OPERATIONS: Record<Audience, string> = { dashboard: "dashboard.orders.list", storefront: "storefront.products.list" };

export interface LatencyPhase {
  phase: string;
  samplesMs: number[];
  minMs: number;
  medianMs: number;
  /** The server's own `totalMs` for the same requests, when it sent its trace. */
  server?: { samplesMs: number[]; minMs: number; medianMs: number };
}

export interface LatencyReport {
  runs: number;
  launch: LaunchCommand & { source: string; npx: boolean };
  handshake: "server/discover" | "initialize";
  readOperation: string;
  phases: LatencyPhase[];
  notes: string[];
  /** Set when a run could not finish; the phases hold what was measured before it. */
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function summary(samples: readonly number[]): { samplesMs: number[]; minMs: number; medianMs: number } {
  return { samplesMs: samples.map(round), minMs: round(Math.min(...samples)), medianMs: round(median(samples)) };
}

/** JSON-RPC over a started bridge's stdin and stdout, one line per message. */
class StdioClient {
  private nextId = 1;
  private readonly waiting = new Map<number, (message: Record<string, unknown>) => void>();
  private closed?: string;

  constructor(private readonly child: StdioProcess) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on("line", (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(message) || typeof message.id !== "number") return;
      this.waiting.get(message.id)?.(message);
      this.waiting.delete(message.id);
    });
    lines.on("close", () => {
      this.closed = "The MCP server process ended before it answered.";
      for (const [id, resolve] of this.waiting) resolve({ id, error: { code: -32000, message: this.closed } });
      this.waiting.clear();
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) return { error: { code: -32000, message: this.closed } };
    const id = this.nextId++;
    let timer: NodeJS.Timeout | undefined;
    const answer = new Promise<Record<string, unknown>>((resolve) => {
      this.waiting.set(id, resolve);
      timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve({ id, error: { code: -32000, message: `No answer to ${method} within ${REQUEST_TIMEOUT_MS / 1000} s.` } });
      }, REQUEST_TIMEOUT_MS);
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    try {
      return await answer;
    } finally {
      clearTimeout(timer);
    }
  }
}

function errorText(reply: Record<string, unknown>): string | undefined {
  if (!isRecord(reply.error)) return undefined;
  return typeof reply.error.message === "string" ? reply.error.message : "The MCP request failed.";
}

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

/**
 * Starts the bridge `runs` times with `launch` and times, per run: process
 * start to ready (the first answer, less a warm handshake), the handshake
 * (`server/discover`, or `initialize` for a server that lacks it),
 * `tools/list`, and a `scalius_read` of one list row.
 */
export async function measureLatency(
  runtime: Runtime,
  audience: Audience,
  launch: LaunchCommand,
  source: string,
  runs = 3,
): Promise<LatencyReport> {
  const readOperation = READ_OPERATIONS[audience];
  const report: LatencyReport = {
    runs: 0,
    launch: { ...launch, source, npx: launchesThroughNpx(launch.command) },
    handshake: "server/discover",
    readOperation,
    phases: [],
    notes: [],
  };
  if (report.launch.npx) {
    report.notes.push(`This launch resolves the package through npx on every agent start: 'start' includes it. Install the CLI (npm install -g scalius@${packageVersion()}) and run 'scalius init' to start it directly.`);
  }
  if (!runtime.spawn) {
    report.error = "This environment cannot start the MCP server process.";
    return report;
  }
  const samples = { start: [] as number[], handshake: [] as number[], list: [] as number[], read: [] as number[], server: [] as number[] };
  const handshakeParams = () => report.handshake === "server/discover"
    ? { _meta: ENVELOPE }
    : { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "scalius-doctor", version: packageVersion() } };
  const params = (value: Record<string, unknown>) => report.handshake === "server/discover" ? { ...value, _meta: ENVELOPE } : value;

  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    const child = runtime.spawn(launch.command, launch.args, launch.env ? { env: launch.env } : {});
    const client = new StdioClient(child);
    try {
      let first = await client.request(report.handshake, handshakeParams());
      if (run === 0 && report.handshake === "server/discover" && isRecord(first.error) && first.error.code === -32601) {
        // An older server: the handshake a 2025 harness sends.
        report.handshake = "initialize";
        first = await client.request("initialize", handshakeParams());
      }
      const ready = performance.now() - started;
      const firstError = errorText(first);
      if (firstError) throw new Error(firstError);
      if (report.handshake === "initialize") client.notify("notifications/initialized");

      const time = async (method: string, value: Record<string, unknown>) => {
        const at = performance.now();
        const reply = await client.request(method, value);
        const elapsed = performance.now() - at;
        const failure = errorText(reply);
        if (failure) throw new Error(`${method}: ${failure}`);
        return { elapsed, reply };
      };
      const warm = await time(report.handshake, handshakeParams());
      const list = await time("tools/list", params({}));
      const read = await time("tools/call", params({ name: "scalius_read", arguments: { operationId: readOperation, input: {}, limit: 1 } }));
      samples.start.push(Math.max(0, ready - warm.elapsed));
      samples.handshake.push(warm.elapsed);
      samples.list.push(list.elapsed);
      samples.read.push(read.elapsed);
      const result = isRecord(read.reply.result) ? read.reply.result : {};
      const trace = isRecord(result._meta) ? result._meta[TRACE_META_KEY] : undefined;
      if (isRecord(trace) && typeof trace.totalMs === "number") samples.server.push(trace.totalMs);
      if (result.isError === true && !report.notes.some((note) => note.startsWith("The read"))) {
        report.notes.push(`The read of ${readOperation} answered with a tool error; its time is still the round trip.`);
      }
      report.runs += 1;
    } catch (error) {
      report.error = `Run ${run + 1}: ${error instanceof Error ? error.message : "the MCP server failed"}`;
      break;
    } finally {
      await child.stop();
    }
  }
  if (report.runs > 0) {
    report.phases = [
      { phase: "start", ...summary(samples.start) },
      { phase: report.handshake, ...summary(samples.handshake) },
      { phase: "tools/list", ...summary(samples.list) },
      {
        phase: "scalius_read",
        ...summary(samples.read),
        ...(samples.server.length > 0 ? { server: summary(samples.server) } : {}),
      },
    ];
  }
  return report;
}

export function renderLatency(report: LatencyReport): string {
  const command = [report.launch.command, ...report.launch.args].join(" ");
  const lines = [`Latency (${report.runs} run${report.runs === 1 ? "" : "s"} of: ${command}; from ${report.launch.source})`];
  if (report.phases.length > 0) {
    const ms = (value: number) => `${value.toFixed(1)} ms`.padStart(10);
    const traced = report.phases.some((phase) => phase.server);
    lines.push(`  ${"phase".padEnd(18)}${"min".padStart(10)}${"median".padStart(10)}${traced ? "  server median (min)" : ""}`);
    for (const phase of report.phases) {
      const server = phase.server ? `  ${phase.server.medianMs.toFixed(1)} ms (${phase.server.minMs.toFixed(1)} ms)` : "";
      lines.push(`  ${phase.phase.padEnd(18)}${ms(phase.minMs)}${ms(phase.medianMs)}${server}`);
    }
  }
  if (report.error) lines.push(`  FAIL  ${report.error}`);
  for (const note of report.notes) lines.push(`  note: ${note}`);
  return lines.join("\n");
}
