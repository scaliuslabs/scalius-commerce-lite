import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { ConfigStore } from "./config.js";
import { CliError, asCliError } from "./errors.js";
import { compileJq } from "./jq.js";
import { callTool, toolError, type Audience, type ToolResult } from "./mcp-client.js";
import { findOperation, getIndexedOperations, isObjectOperationId } from "./openapi.js";
import { renderHuman, renderTable, rowsOf, writeDiagnostic, writeLines, writeRawValues, writeResult } from "./output.js";
import { MAX_SELECT_POINTERS, selectPointers } from "./select.js";
import type { IndexedOperation, OutputMode, ResolvedProfile, Runtime, StructuredInput } from "./types.js";

// The agent-first commands: ask, search, describe, read, write and batch.
// Each prints one envelope `{ok, data, meta}` (JSON when piped, text on a
// terminal), and every change follows search -> describe -> dry run ->
// approve -> write -> verify. A gated change runs only after a person
// approves it in the dashboard: the server answers 428 with an approval link
// for the store owner. With --wait-approval the CLI prints the link and
// repeats the call until the approval is given, declined or the wait ends; on
// a terminal it waits for Enter; otherwise (a pipe, an agent) the command
// ends with exit 10 until it is run again with --approval <id>. --yes never
// approves a gated change.

export interface OutputOptions {
  mode: OutputMode;
  select?: string[];
  jq?: string;
  profile?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function audienceForOperation(operationId: string): Audience {
  if (operationId.startsWith("dashboard.") || isObjectOperationId(operationId)) return "dashboard";
  if (operationId.startsWith("storefront.")) return "storefront";
  throw new CliError(2, "invalid_operation_id", "Use a dashboard., storefront. or objects. operation ID.");
}

export async function profileFor(runtime: Runtime, audience: Audience, requested?: string): Promise<ResolvedProfile> {
  return new ConfigStore(runtime).resolveProfileForResource(audience, requested, true);
}

/** Prints an envelope: `--jq` over its data, else JSON or human text. */
export function emit(runtime: Runtime, output: OutputOptions, envelope: Record<string, unknown>, human?: () => string): void {
  let value = envelope;
  if (output.select && "data" in envelope && !envelope.selected) {
    value = { ...envelope, data: selectPointers(envelope.data, output.select) };
  }
  if (output.jq) {
    writeRawValues(runtime, compileJq(output.jq)("data" in value ? value.data : value));
    return;
  }
  if (output.mode === "json") {
    const { selected: _selected, ...rest } = value;
    writeResult(runtime, "json", rest);
    return;
  }
  writeResult(runtime, "human", value, human ? human() : renderHuman("data" in value ? value.data : value));
}

function okEnvelope(result: ToolResult, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const { ok: _ok, meta, ...rest } = result.value;
  const data = "data" in rest ? rest.data : rest;
  return { ok: true, data, ...(isRecord(meta) ? { meta } : {}), ...extra };
}

async function tool(
  runtime: Runtime,
  profile: ResolvedProfile,
  audience: Audience,
  name: string,
  args: Record<string, unknown>,
  retry: boolean,
): Promise<ToolResult> {
  const result = await callTool(runtime, profile, audience, name, args, { retry });
  if (result.isError) throw toolError(result.value);
  return result;
}

// ─── ask / search / describe ─────────────────────────────────────────────────

export async function ask(runtime: Runtime, output: OutputOptions, question: string, audience: Audience): Promise<void> {
  const profile = await profileFor(runtime, audience, output.profile);
  const result = await tool(runtime, profile, audience, "scalius_answer", { question }, true);
  const value = result.value;
  emit(runtime, output, { ok: true, data: (({ ok: _ok, ...rest }) => rest)(value) }, () => {
    if (value.kind === "unavailable") {
      const hits = Array.isArray(value.hits) ? value.hits.filter(isRecord) : [];
      const message = typeof value.message === "string" ? value.message : "No reviewed answer covers this question.";
      if (hits.length === 0) return message;
      return [
        `${message}`,
        renderTable(hits, ["id", "kind", "title"]),
        "Next: scalius describe <id> (a workflow lists its read steps), then scalius read <operationId>.",
      ].join("\n");
    }
    const outputs = isRecord(value.outputs) ? value.outputs : value;
    return `${String(value.workflowId ?? "answer")}\n${JSON.stringify(outputs, null, 2)}`;
  });
}

export async function search(runtime: Runtime, output: OutputOptions, query: string, audience: Audience, limit?: number): Promise<void> {
  const profile = await profileFor(runtime, audience, output.profile);
  const result = await tool(runtime, profile, audience, "scalius_search", { query, ...(limit ? { limit } : {}) }, true);
  const hits = Array.isArray(result.value.hits) ? result.value.hits.filter(isRecord) : [];
  emit(runtime, output, okEnvelope(result), () => {
    const rows = hits.map((hit) => ({
      id: hit.id,
      kind: hit.kind,
      risk: hit.risk ?? "",
      confirm: hit.confirm === true ? "yes" : "",
      title: hit.title,
    }));
    const lines = [renderTable(rows)];
    const top = hits[0];
    if (Array.isArray(top?.operationIds)) lines.push("", `Steps for ${String(top.id)}: ${top.operationIds.join(" -> ")}`);
    for (const rule of Array.isArray(top?.rules) ? top.rules.slice(0, 4) : []) lines.push(`  - ${String(rule)}`);
    const notes = Array.isArray(result.value.notes) ? result.value.notes : [];
    for (const note of notes) lines.push(`Note: ${String(note)}`);
    lines.push("", "Next: scalius describe <id>: an operation's inputs and an example, or a workflow's steps.");
    return lines.join("\n");
  });
}

export async function describe(
  runtime: Runtime,
  output: OutputOptions,
  ids: string[],
  detail: "compact" | "full" | "examples",
): Promise<void> {
  if (ids.length < 1 || ids.length > 5) throw new CliError(2, "invalid_input", "Describe 1 to 5 operation IDs at a time.");
  const audiences = new Set(ids.map(audienceForOperation));
  if (audiences.size !== 1) throw new CliError(2, "mixed_audience", "Describe dashboard and storefront operations separately.");
  const audience = [...audiences][0]!;
  const profile = await profileFor(runtime, audience, output.profile);
  const result = await tool(runtime, profile, audience, "scalius_describe", { ids, detail }, true);
  const operations = Array.isArray(result.value.operations) ? result.value.operations.filter(isRecord) : [];
  emit(runtime, output, okEnvelope(result), () => operations.map((operation) => {
    if (operation.kind === "workflow") {
      const steps = Array.isArray(operation.steps) ? operation.steps.map(String) : [];
      return [
        `${String(operation.id)} [workflow]`,
        ...(operation.purpose ? [`  ${String(operation.purpose)}`] : []),
        `  Steps: ${steps.join(" -> ")}`,
        ...(Array.isArray(operation.storefrontVerification) ? [`  Storefront check (storefront connection): ${operation.storefrontVerification.join(", ")}`] : []),
        ...(Array.isArray(operation.rules) ? operation.rules.map((rule) => `  Rule: ${String(rule)}`) : []),
        `  Next: scalius describe ${steps.slice(0, 5).join(" ")}`,
      ].join("\n");
    }
    const lines = [`${String(operation.operationId)} [${String(operation.risk ?? "")}${operation.dryRun ? `, dry run ${String(operation.dryRun)}` : ""}]`];
    if (isRecord(operation.error)) return `${lines[0]}\n  ${String(operation.error.message)}`;
    if (operation.purpose) lines.push(`  ${String(operation.purpose)}`);
    if (operation.when) lines.push(`  When: ${String(operation.when)}`);
    const inputs = isRecord(operation.inputs) ? operation.inputs : {};
    for (const [location, fields] of Object.entries(inputs)) {
      if (Array.isArray(fields)) lines.push(`  ${location}: ${fields.join(", ")}`);
    }
    for (const rule of Array.isArray(operation.rules) ? operation.rules : []) lines.push(`  Rule: ${String(rule)}`);
    if (operation.example !== undefined) lines.push(`  Example --input: ${JSON.stringify(operation.example)}`);
    if (Array.isArray(operation.returns)) lines.push(`  Returns: ${operation.returns.join(", ")}`);
    return lines.join("\n");
  }).join("\n\n"));
}

// ─── read ────────────────────────────────────────────────────────────────────

export interface ReadOptions {
  input: StructuredInput;
  select?: string[];
  limit?: number;
  cursor?: string;
  maxBytes?: number;
  all: boolean;
  ndjson: boolean;
}

const ALL_PAGE_BYTES = 64 * 1024;
const MAX_PAGES = 10_000;
const MAX_RATE_WAITS = 6;

function hasQueryParameter(operation: IndexedOperation, name: string): boolean {
  return operation.pathParameters.some((parameter) => parameter.in === "query" && parameter.name === name);
}

/** A cursor that encodes a page number cannot survive a changed page size. */
function isPageCursor(cursor: string | undefined): boolean {
  if (!cursor?.startsWith("sc1.")) return false;
  try {
    const decoded = JSON.parse(Buffer.from(cursor.slice(4), "base64url").toString("utf8")) as unknown;
    return isRecord(decoded) && "page" in decoded;
  } catch {
    return false;
  }
}

/** The query parameters a list continues from, in the order they are looked for. */
const CURSOR_PARAMETERS = ["cursor", "after", "before", "movementCursor"] as const;
/** Where a list that hands out no `meta.nextCursor` says which page this is and whether another follows. */
const PAGING_FACTS = ["/pagination", "/pageInfo", "/page", "/limit", "/pageSize", "/total", "/totalPages", "/hasMore", "/next", "/nextOffset"];

/**
 * The query of the page after this one, in the way the list itself pages: a
 * cursor, an offset or a page number. null on the last page. "unreachable"
 * when the answer says more rows follow and the operation takes nothing that
 * asks for them.
 */
function nextPageQuery(operation: IndexedOperation, query: Record<string, unknown>, data: unknown, rows: number, next?: string): Record<string, unknown> | "unreachable" | null {
  if (!isRecord(data)) return null;
  const paging = { ...data, ...(isRecord(data.pagination) ? data.pagination : {}) } as Record<string, unknown>;
  const info = isRecord(data.pageInfo) ? data.pageInfo : {};
  const more = info.hasNextPage ?? info.hasMore ?? paging.hasNextPage ?? paging.hasMore;
  const { page: _page, ...rest } = query;
  const parameter = CURSOR_PARAMETERS.find((name) => hasQueryParameter(operation, name));
  const cursor = more === false ? undefined : [next, info.nextCursor, info.endCursor, paging.nextCursor, paging.next].find((value) => typeof value === "string" && value);
  if (parameter && cursor) return { ...rest, [parameter]: cursor };
  if (typeof paging.nextOffset === "number" && hasQueryParameter(operation, "offset")) return { ...rest, offset: paging.nextOffset };
  const page = Number(query.page ?? 1);
  const size = Number(paging.limit ?? paging.pageSize);
  const follows = typeof more === "boolean" ? more
    : typeof paging.totalPages === "number" ? page < paging.totalPages || (paging.totalIsCapped === true && rows >= size)
      : typeof paging.total === "number" && page * size < paging.total;
  if (!follows) return null;
  return hasQueryParameter(operation, "page") ? { ...query, page: page + 1 } : "unreachable";
}

async function localOperation(runtime: Runtime, profile: ResolvedProfile, operationId: string): Promise<IndexedOperation> {
  const { document, operations } = await getIndexedOperations(runtime, profile);
  return findOperation(operations, operationId, document);
}

export async function readPage(
  runtime: Runtime,
  profile: ResolvedProfile,
  audience: Audience,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  for (let wait = 0; ; wait += 1) {
    const result = await callTool(runtime, profile, audience, "scalius_read", args, { retry: true });
    if (!result.isError) return result;
    const error = toolError(result.value);
    const temporary = error.envelope.retry === "same" && (error.envelope.status === 429 || error.envelope.status === 503);
    if (!temporary || wait >= MAX_RATE_WAITS) throw error;
    await runtime.sleep(error.envelope.retryAfterMs ?? Math.min(2_000 * 2 ** wait, 30_000));
  }
}

export async function read(runtime: Runtime, output: OutputOptions, operationId: string, options: ReadOptions): Promise<void> {
  const audience = audienceForOperation(operationId);
  const profile = await profileFor(runtime, audience, output.profile);
  const operation = await localOperation(runtime, profile, operationId);
  if (operation.agent.risk !== "read") {
    throw new CliError(2, "operation_risk_mismatch", `${operationId} changes the store; use scalius write.`);
  }
  const base: Record<string, unknown> = {
    operationId,
    input: options.input,
    ...(options.select ? { select: options.select } : {}),
  };
  if (!options.all) {
    const result = await readPage(runtime, profile, audience, {
      ...base,
      ...(options.limit ? { limit: options.limit } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
    });
    const envelope: Record<string, unknown> = { ...okEnvelope(result), selected: true };
    if (options.ndjson && !output.jq) {
      writeLines(runtime, rowsOf(envelope.data) ?? [envelope.data]);
      return;
    }
    emit(runtime, output, envelope, () => {
      const meta = isRecord(envelope.meta) ? envelope.meta : {};
      const footer = [
        meta.truncated ? `Truncated: ${String(meta.hint ?? "use --select or --limit")}` : "",
        meta.hasMore && meta.nextCursor ? `More: --cursor ${String(meta.nextCursor)} (or --all)` : "",
      ].filter(Boolean).join("\n");
      return `${renderHuman(envelope.data)}${footer ? `\n\n${footer}` : ""}`;
    });
    return;
  }

  // --all: follow the list to its end, one record per line: nextCursor, else
  // the list's own page, cursor or offset parameter. A page cut to the byte
  // budget is fetched again with fewer rows, so no row is skipped.
  const jq = output.jq ? compileJq(output.jq) : undefined;
  const human = output.mode === "human" && !options.ndjson && !jq;
  const collected: Record<string, unknown>[] = [];
  const supportsLimit = hasQueryParameter(operation, "limit");
  let limit = options.limit;
  let cursor = options.cursor;
  let rowCount = 0;
  let pages = 0;
  let total: number | undefined;
  let query = options.input.query ?? {};
  let following: ReturnType<typeof nextPageQuery> = {};
  // --select must not drop what says that another page follows.
  const select = options.select && [...options.select, ...PAGING_FACTS.slice(0, Math.max(0, MAX_SELECT_POINTERS - options.select.length))];
  while (pages < MAX_PAGES) {
    const result = await readPage(runtime, profile, audience, {
      ...base,
      input: Object.keys(query).length > 0 ? { ...options.input, query } : options.input,
      ...(select ? { select } : {}),
      maxBytes: options.maxBytes ?? ALL_PAGE_BYTES,
      ...(limit ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    });
    const meta = isRecord(result.value.meta) ? result.value.meta : {};
    if (meta.truncated === true) {
      const returned = typeof meta.returned === "number" ? meta.returned : 0;
      const restartable = rowCount === 0 && pages === 0 && cursor === options.cursor;
      const numbered = isPageCursor(cursor) ? !restartable : Number(query.page ?? 1) > 1;
      if (!supportsLimit || returned < 1 || numbered) {
        throw new CliError(5, "page_too_large", "One page of this read is larger than the result budget.", undefined, {
          hint: "Narrow each row with --select (for example /items/*/id,/items/*/name) or lower --limit.",
        });
      }
      limit = returned;
      continue;
    }
    pages += 1;
    if (typeof meta.total === "number") total = meta.total;
    const data = result.value.data;
    const rows = rowsOf(data) ?? [data as Record<string, unknown>];
    for (const row of rows) {
      rowCount += 1;
      if (jq) writeRawValues(runtime, jq(row));
      else if (human) collected.push(row);
      else writeLines(runtime, [row]);
    }
    const next = typeof meta.nextCursor === "string" && meta.nextCursor ? meta.nextCursor : undefined;
    if (next && hasQueryParameter(operation, "cursor")) {
      cursor = next;
      continue;
    }
    // A cursor list says so on its last page too.
    following = meta.hasMore === false ? null : nextPageQuery(operation, query, data, rows.length, next);
    if (following === null || following === "unreachable") break;
    query = following;
    cursor = undefined;
  }
  if (human) runtime.stdout.write(`${renderTable(collected)}\n`);
  if (following !== null) {
    throw new CliError(8, "more_pages_unread", `Read ${rowCount} row(s) in ${pages} page(s), but the store has more and --all cannot ask for them.`, undefined, {
      hint: "These rows are not the whole list. Narrow the read with the operation's own filters.",
    });
  }
  if (runtime.stderr.isTTY) {
    writeDiagnostic(runtime, `Read ${rowCount} row(s) in ${pages} page(s)${total === undefined ? "" : ` of ${total}`}.`);
  }
}

// ─── write ───────────────────────────────────────────────────────────────────

export interface WriteOptions {
  input: StructuredInput;
  dryRun: boolean;
  yes: boolean;
  /** The approval the merchant gave in the dashboard for exactly this change. */
  approval?: string;
  /** Seconds to wait for the dashboard approval, repeating the call (`--wait-approval`), on a terminal or off. */
  waitApproval?: number;
  /** Open the approval link in the default browser (`--open`). */
  openApproval?: boolean;
  idempotencyKey?: string;
  /** false: return the envelope without printing it (bulk --wait prints the run instead). */
  print?: boolean;
  /** A dry run's extra facts: `note` is printed above the preview, `fields` join the envelope. */
  preview?: { note?: string; fields?: Record<string, unknown> };
  /** Throws for an answer that applied nothing (a dry run's too), before it is printed as a success. */
  check?: (envelope: Record<string, unknown>, dryRun: boolean) => void;
}

export interface WriteOutcome {
  code: number;
  envelope: Record<string, unknown>;
}

const MAX_WRITE_ATTEMPTS = 4;

function factValue(value: unknown): string | null {
  if (typeof value === "string") return value.length > 40 ? `${value.slice(0, 37)}...` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `${value.length} items`;
  return null;
}

/** "Process order refund: id=ord_1, amountMinor=50000": what the merchant approves (no secrets). */
function localSummary(operation: IndexedOperation, input: StructuredInput): string {
  const facts: string[] = [];
  for (const [key, value] of Object.entries(input.path ?? {})) facts.push(`${key}=${String(value)}`);
  if (isRecord(input.body)) {
    for (const [key, value] of Object.entries(input.body)) {
      if (/key$|token|secret|password/i.test(key)) continue;
      const text = factValue(value);
      if (text !== null) facts.push(`${key}=${text}`);
    }
  }
  for (const [key, value] of Object.entries(input.query ?? {})) {
    const text = factValue(value);
    if (text !== null) facts.push(`${key}=${text}`);
  }
  const title = operation.operation.summary || operation.id;
  const text = facts.length > 0 ? `${title}: ${facts.slice(0, 6).join(", ")}` : title;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function interactive(runtime: Runtime): boolean {
  return runtime.stdin.isTTY === true && runtime.stderr.isTTY === true;
}

export async function promptLine(runtime: Runtime, question: string): Promise<string> {
  runtime.stderr.write(question);
  runtime.stdin.resume();
  try {
    let text = "";
    while (!text.includes("\n")) {
      const [chunk] = await once(runtime.stdin, "data") as [Buffer | string];
      text += chunk.toString();
      if (text.includes("\u0003")) throw new CliError(130, "interrupted", "Operation interrupted.");
    }
    return text.split("\n")[0]!.trim();
  } finally {
    runtime.stdin.pause();
  }
}

interface ApprovalLink {
  summary: string;
  approvalId?: string;
  approvalUrl?: string;
  expiresAt?: string;
  confirmation?: unknown;
}

/** The server's 428: its summary and the dashboard approval link (the fallback summary when it sent none). */
function approvalLinkOf(value: Record<string, unknown>, fallbackSummary: string): ApprovalLink {
  const confirmation = isRecord(value.confirmation) ? value.confirmation : undefined;
  return {
    summary: typeof confirmation?.summary === "string" ? confirmation.summary : fallbackSummary,
    ...(typeof confirmation?.approvalId === "string" ? { approvalId: confirmation.approvalId } : {}),
    ...(typeof confirmation?.approvalUrl === "string" ? { approvalUrl: confirmation.approvalUrl } : {}),
    ...(typeof confirmation?.expiresAt === "string" ? { expiresAt: confirmation.expiresAt } : {}),
    ...(confirmation ? { confirmation } : {}),
  };
}

function approvalNeeded(link: ApprovalLink, yes: boolean, waited?: number): CliError {
  const where = link.approvalUrl && link.approvalId
    ? ` Approve it at ${link.approvalUrl}, then run the same command again with --approval ${link.approvalId}.`
    : "";
  const message = yes
    ? `--yes cannot approve this change: the store asks a person to approve it (${link.summary}).${where}`
    : waited !== undefined
      ? `No approval within ${waited} s: ${link.summary}.${where}`
      : `This change needs the merchant's approval: ${link.summary}.${where}`;
  return new CliError(10, "confirmation_required", message, link.confirmation ? { confirmation: link.confirmation } : undefined, {
    status: 428,
    retryable: false,
    retry: "no",
    hint: link.approvalUrl
      ? `Send the merchant ${link.approvalUrl}. Once they approve it, run the same command again with --approval ${link.approvalId} (or with --wait-approval to wait for it). Nothing was changed.`
      : "Ask the merchant to approve the change, then run it again. Nothing was changed.",
  });
}

const MAX_APPROVAL_PROMPTS = 3;
/** Between two checks of a pending approval when the server names no wait. */
const APPROVAL_POLL_MS = 3_000;
/** The least time between two checks when the server answered at once, so a 0 retryAfterMs never spins. */
const APPROVAL_MIN_POLL_MS = 1_000;
export const DEFAULT_APPROVAL_WAIT_SECONDS = 600;

/** How a gated change waits for the store owner's dashboard approval. */
interface ApprovalOptions {
  yes: boolean;
  /** Seconds to wait for the approval, repeating the call with its id (`--wait-approval`), on a terminal or off. */
  waitSeconds?: number;
  /** Open each new approval link in the default browser (`--open`). */
  open?: boolean;
  /** One JSON line per state change on stderr, instead of text. */
  json?: boolean;
}

type ApprovalState = "pending" | "renewed" | "approved" | "declined" | "timeout" | "failed" | "interrupted";

/**
 * A gated change's dashboard approval, across the repeated calls of one
 * invocation. The CLI never answers for the merchant (`--yes` included): it
 * repeats the identical call (same input, same idempotency key) with the
 * approval id once a person approved it in the dashboard.
 *
 * - `--wait-approval`: prints the summary and link to stderr, then repeats
 *   the call every few seconds (as the server's `retryAfterMs` says; a slow
 *   428, a server that holds a pending retry, is normal) until it runs, is
 *   declined (exit 10, stop) or the wait ends (exit 10 with the link). An
 *   approval that expires while waiting is asked for again.
 * - On a terminal: the person presses Enter once approved.
 * - Otherwise (a pipe, an agent): exit 10 with the link, nothing more sent.
 */
class ApprovalFlow {
  private prompts = 0;
  private deadline?: number;
  private pendingId?: string;
  private announced?: string;
  private readonly opened = new Set<string>();
  /** A terminal state was reported: the wait has its last event. */
  private final = false;

  constructor(private readonly runtime: Runtime, private readonly options: ApprovalOptions, private readonly fallbackSummary: string) {}

  private get waiting(): boolean {
    return this.options.waitSeconds !== undefined;
  }

  private report(state: ApprovalState, link?: ApprovalLink, error?: CliError): void {
    if (state !== "pending" && state !== "renewed") this.final = true;
    if (this.options.json) {
      this.runtime.stderr.write(`${JSON.stringify({
        event: "approval",
        state,
        ...(link ? { summary: link.summary, approvalId: link.approvalId, approvalUrl: link.approvalUrl, ...(link.expiresAt ? { expiresAt: link.expiresAt } : {}) } : {}),
        ...(state === "pending" || state === "renewed" ? { waitSeconds: this.options.waitSeconds } : {}),
        ...(error ? { error: { code: error.errorCode, message: error.message } } : {}),
      })}\n`);
      return;
    }
    const text: Record<ApprovalState, string> = {
      pending: `Waiting up to ${String(this.options.waitSeconds)} s for the store owner to approve: ${link?.summary ?? ""}\n${link?.approvalUrl ?? ""}`,
      renewed: `The approval expired before it was given; a new one: ${link?.summary ?? ""}\n${link?.approvalUrl ?? ""}`,
      approved: "Approved in the dashboard; the change was sent.",
      declined: "The store owner declined this change; nothing was written.",
      timeout: `No approval within ${String(this.options.waitSeconds)} s; nothing was written.`,
      failed: `The change was approved in the dashboard, but sending it failed: ${error?.message ?? "unknown error"}`,
      interrupted: "Interrupted while waiting for the approval; nothing was written.",
    };
    writeDiagnostic(this.runtime, text[state]);
  }

  private async open(link: ApprovalLink): Promise<void> {
    if (!this.options.open || !link.approvalUrl || this.opened.has(link.approvalUrl)) return;
    this.opened.add(link.approvalUrl);
    try {
      await this.runtime.openUrl(link.approvalUrl);
    } catch {
      writeDiagnostic(this.runtime, "The browser could not be opened. Use the link above from any browser.");
    }
  }

  /** The call ran: say so when it waited for an approval. */
  settled(): void {
    if (this.announced) this.report("approved");
  }

  /** The command ends with an error: every wait that announced an approval ends with one last event. */
  ended(error: unknown): void {
    if (!this.announced || this.final) return;
    const cliError = asCliError(error);
    this.report(cliError.exitCode === 130 ? "interrupted" : "failed", undefined, cliError);
  }

  /**
   * After a refused call: the approval id to repeat it with (`null`: repeat
   * it without one, for a new approval), or `undefined` when the error is not
   * about approval. Throws when the command must end.
   */
  async next(value: Record<string, unknown>, error: CliError, calledAt: number, sentApprovalId: string | undefined): Promise<string | null | undefined> {
    if (error.errorCode === "confirmation_declined") {
      if (this.announced) this.report("declined");
      throw error;
    }
    if (error.errorCode === "approval_invalid" && this.waiting && this.pendingId && sentApprovalId === this.pendingId && !this.timedOut()) {
      // The approval this run was waiting on expired unanswered: ask for a new one.
      this.pendingId = undefined;
      return null;
    }
    if (error.errorCode !== "confirmation_required") return undefined;
    const link = approvalLinkOf(value, this.fallbackSummary);
    if (!this.waiting) {
      await this.open(link);
      if (this.prompts >= MAX_APPROVAL_PROMPTS) throw approvalNeeded(link, this.options.yes);
      this.prompts += 1;
      return this.prompt(link);
    }
    if (!link.approvalId || !link.approvalUrl) throw approvalNeeded(link, this.options.yes);
    this.deadline ??= this.runtime.now() + this.options.waitSeconds! * 1000;
    if (this.announced !== link.approvalId) {
      this.report(this.announced ? "renewed" : "pending", link);
      this.announced = link.approvalId;
      await this.open(link);
    }
    this.pendingId = link.approvalId;
    const remaining = this.deadline - this.runtime.now();
    if (remaining <= 0) {
      this.report("timeout", link);
      throw approvalNeeded(link, false, this.options.waitSeconds);
    }
    const took = this.runtime.now() - calledAt;
    const suggested = error.envelope.retryAfterMs;
    const delay = suggested !== undefined
      ? Math.max(suggested, took < APPROVAL_MIN_POLL_MS ? APPROVAL_MIN_POLL_MS - took : 0)
      : Math.max(0, APPROVAL_POLL_MS - took);
    if (delay > 0) await this.runtime.sleep(Math.min(delay, remaining));
    if (this.runtime.signal?.aborted) throw new CliError(130, "interrupted", "Operation interrupted.");
    return link.approvalId;
  }

  private timedOut(): boolean {
    return this.deadline !== undefined && this.runtime.now() >= this.deadline;
  }

  /** On a terminal the person opens the link and presses Enter once approved; elsewhere exit 10. */
  private async prompt(link: ApprovalLink): Promise<string> {
    if (!link.approvalId || !link.approvalUrl || !interactive(this.runtime)) throw approvalNeeded(link, this.options.yes);
    const answer = await promptLine(
      this.runtime,
      `Approve in the dashboard: ${link.summary}\n${link.approvalUrl}\nPress Enter once approved (n to cancel) `,
    );
    if (/^n(o)?$/i.test(answer)) {
      throw new CliError(10, "confirmation_declined", "The change was not approved; nothing was written.");
    }
    return link.approvalId;
  }
}

/** The idempotency key this invocation uses for every attempt of one write. */
function idempotencyKeyFor(operation: IndexedOperation, requested: string | undefined): string | undefined {
  const support = operation.agent.idempotency ?? "none";
  if (requested && requested !== "auto") {
    if (support === "none") throw new CliError(5, "idempotency_not_supported", `${operation.id} does not take an idempotency key.`);
    if (!/^[\x21-\x7E]{8,200}$/.test(requested)) {
      throw new CliError(5, "invalid_idempotency_key", "Idempotency keys must be 8-200 visible ASCII characters.");
    }
    return requested;
  }
  return support === "none" ? undefined : randomUUID();
}

function dryRunEnvelope(result: ToolResult, preview?: WriteOptions["preview"]): Record<string, unknown> {
  const { ok: _ok, dryRun: _dryRun, written: _written, confirmation, steps, ...single } = result.value;
  return {
    ok: true,
    dryRun: true,
    written: false,
    ...(preview?.fields ?? {}),
    data: steps ?? single,
    ...(isRecord(confirmation) ? { confirmation } : {}),
  };
}

function previewText(envelope: Record<string, unknown>, note?: string): string {
  const confirmation = isRecord(envelope.confirmation) ? envelope.confirmation : undefined;
  return [
    "Dry run: nothing was written.",
    ...(note ? [note] : []),
    JSON.stringify(envelope.data, null, 2),
    ...(confirmation ? [
      `Needs approval: ${String(confirmation.summary)}`,
      "Run it without --dry-run: the store owner approves it in the dashboard from the link it prints, then the same command runs (with --wait-approval it waits for the approval; a terminal waits for Enter; otherwise rerun it with --approval).",
    ] : []),
  ].join("\n");
}

async function sendWrite(
  runtime: Runtime,
  profile: ResolvedProfile,
  audience: Audience,
  args: Record<string, unknown>,
  approval: ApprovalOptions,
  idempotent: boolean,
  fallbackSummary: string,
): Promise<ToolResult> {
  const flow = new ApprovalFlow(runtime, approval, fallbackSummary);
  try {
    return await sendWriteWith(runtime, profile, audience, args, idempotent, flow);
  } catch (error) {
    flow.ended(error);
    throw error;
  }
}

async function sendWriteWith(
  runtime: Runtime,
  profile: ResolvedProfile,
  audience: Audience,
  args: Record<string, unknown>,
  idempotent: boolean,
  flow: ApprovalFlow,
): Promise<ToolResult> {
  let current = { ...args };
  for (let failures = 1; ; ) {
    const calledAt = runtime.now();
    const result = await callTool(runtime, profile, audience, "scalius_write", current, { retry: idempotent });
    if (!result.isError) {
      flow.settled();
      return result;
    }
    const error = toolError(result.value);
    // The server's 428 with a dashboard approval link (or the same link
    // again: not approved yet). Repeat the identical request (same input,
    // same idempotency key) with the approval id once a person approved.
    const sent = typeof current.approvalId === "string" ? current.approvalId : undefined;
    const approvalId = await flow.next(result.value, error, calledAt, sent);
    if (approvalId !== undefined) {
      const { approvalId: _previous, ...rest } = current;
      current = approvalId === null ? rest : { ...rest, approvalId };
      continue;
    }
    if (!idempotent || failures >= MAX_WRITE_ATTEMPTS) throw error;
    // Only a failure the server says the same call can get past is sent again (`retry: same`): a
    // conflict needs a fresh read (`after_read`) and the same input fails the same way.
    if (error.envelope.retry !== "same") throw error;
    await runtime.sleep(error.envelope.retryAfterMs ?? 1_000 * failures);
    failures += 1;
  }
}

export async function write(runtime: Runtime, output: OutputOptions, operationId: string, options: WriteOptions): Promise<WriteOutcome> {
  const audience = audienceForOperation(operationId);
  const profile = await profileFor(runtime, audience, output.profile);
  const operation = await localOperation(runtime, profile, operationId);
  if (operation.agent.risk === "read") {
    throw new CliError(2, "operation_risk_mismatch", `${operationId} only reads; use scalius read.`);
  }
  if (operation.agent.transport === "multipart" || operation.agent.transport === "octet-stream") {
    throw new CliError(2, "file_transport", `${operationId} uploads files; use 'scalius media upload' or 'scalius operations run --file'.`);
  }
  const idempotencyKey = idempotencyKeyFor(operation, options.idempotencyKey);
  const base: Record<string, unknown> = { operationId, input: options.input, ...(idempotencyKey ? { idempotencyKey } : {}) };
  const dryRunArgs = { operationId, input: options.input, dryRun: true };

  if (options.dryRun) {
    const result = await tool(runtime, profile, audience, "scalius_write", dryRunArgs, true);
    const envelope = dryRunEnvelope(result, options.preview);
    options.check?.(envelope, true);
    if (options.print !== false) emit(runtime, output, envelope, () => previewText(envelope, options.preview?.note));
    return { code: 11, envelope };
  }

  // Send the change itself: a gated one waits for the store owner's
  // dashboard approval before anything is written.
  const result = await sendWrite(
    runtime,
    profile,
    audience,
    { ...base, ...(options.approval ? { approvalId: options.approval } : {}) },
    { yes: options.yes, waitSeconds: options.waitApproval, open: options.openApproval, json: output.mode === "json" },
    idempotencyKey !== undefined,
    localSummary(operation, options.input),
  );
  const envelope = okEnvelope(result);
  options.check?.(envelope, false);
  if (options.print === false) return { code: 0, envelope };
  emit(runtime, output, envelope, () => {
    const meta = isRecord(envelope.meta) ? envelope.meta : {};
    return [
      `${operationId}: done${meta.replayed ? " (replayed)" : ""}${meta.requestId ? ` (request ${String(meta.requestId)})` : ""}`,
      renderHuman(envelope.data),
      "Verify with a read of the changed resource.",
    ].join("\n");
  });
  return { code: 0, envelope };
}

// ─── batch ───────────────────────────────────────────────────────────────────

interface BatchStep {
  id: string;
  operationId: string;
  input?: Record<string, unknown>;
}

function parseSteps(value: unknown): BatchStep[] {
  const raw = isRecord(value) && Array.isArray(value.steps) ? value.steps : Array.isArray(value) ? value : null;
  if (!raw || raw.length < 1 || raw.length > 20) throw new CliError(5, "invalid_batch", "A batch is {\"steps\": [...]} with 1-20 steps.");
  return raw.map((step, index) => {
    if (!isRecord(step) || typeof step.operationId !== "string") throw new CliError(5, "invalid_batch", `Step ${index + 1} needs an operationId.`);
    const id = typeof step.id === "string" ? step.id : `s${index + 1}`;
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)) throw new CliError(5, "invalid_batch", `Step ${index + 1} has an invalid id (start with a letter).`);
    if (step.input !== undefined && !isRecord(step.input)) throw new CliError(5, "invalid_batch", `Step ${id} input must be an object.`);
    return { id, operationId: step.operationId, ...(step.input ? { input: step.input } : {}) };
  });
}

export async function batch(
  runtime: Runtime,
  output: OutputOptions,
  value: unknown,
  options: { dryRun: boolean; yes: boolean; approval?: string; waitApproval?: number; openApproval?: boolean },
): Promise<number> {
  const steps = parseSteps(value);
  const audiences = new Set(steps.map((step) => audienceForOperation(step.operationId)));
  if (audiences.size !== 1) throw new CliError(5, "mixed_audience_batch", "Every step must use the same dashboard or storefront audience.");
  const audience = [...audiences][0]!;
  const profile = await profileFor(runtime, audience, output.profile);
  const { document, operations } = await getIndexedOperations(runtime, profile);
  const resolved = steps.map((step) => ({ step, operation: findOperation(operations, step.operationId, document) }));
  const reads = resolved.filter(({ operation }) => operation.agent.risk === "read").length;
  if (reads !== 0 && reads !== resolved.length) {
    throw new CliError(5, "mixed_batch", "A batch is all reads or all writes: split the reads from the changes.");
  }
  const finish = (result: ToolResult) => {
    const envelope = { ok: result.value.ok !== false, data: { steps: result.value.steps }, ...(isRecord(result.value.meta) ? { meta: result.value.meta } : {}) };
    const failed = Array.isArray(result.value.steps)
      ? result.value.steps.filter(isRecord).find((step) => step.ok === false)
      : undefined;
    if (failed) throw toolError(failed as Record<string, unknown>, "batch_step_failed");
    emit(runtime, output, envelope);
    return 0;
  };
  if (reads === resolved.length) {
    const result = await tool(runtime, profile, audience, "scalius_read", { steps }, true);
    return finish(result);
  }
  const keyed = resolved.map(({ step, operation }) => {
    const key = isRecord(step.input) && typeof step.input.idempotencyKey === "string" ? undefined : idempotencyKeyFor(operation, "auto");
    return { ...step, input: { ...(step.input ?? {}), ...(key ? { idempotencyKey: key } : {}) } };
  });
  if (options.dryRun) {
    const result = await tool(runtime, profile, audience, "scalius_write", { steps: keyed, dryRun: true }, true);
    const envelope = dryRunEnvelope(result);
    emit(runtime, output, envelope, () => previewText(envelope));
    return 11;
  }
  // The server's 428 covers the whole batch: nothing ran. Repeat the identical steps once a person approved.
  const fallback = resolved.map(({ step, operation }) => localSummary(operation, step.input ?? {})).join("; ");
  const flow = new ApprovalFlow(runtime, { yes: options.yes, waitSeconds: options.waitApproval, open: options.openApproval, json: output.mode === "json" }, fallback);
  let approvalId = options.approval;
  let result: ToolResult;
  try {
    for (;;) {
      const calledAt = runtime.now();
      result = await callTool(runtime, profile, audience, "scalius_write", { steps: keyed, ...(approvalId ? { approvalId } : {}) }, { retry: false });
      if (!(result.isError && !Array.isArray(result.value.steps))) break;
      const error = toolError(result.value);
      const next = await flow.next(result.value, error, calledAt, approvalId);
      if (next === undefined) throw error;
      approvalId = next ?? undefined;
    }
  } catch (error) {
    flow.ended(error);
    throw error;
  }
  flow.settled();
  return finish(result);
}
