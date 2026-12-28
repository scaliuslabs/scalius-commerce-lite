// A person's approval of one gated agent change, given in the dashboard
// (decision D2, audit R2 F3). The agent never holds anything it could redeem
// on its own: a refused change gets an approval link for the grant's owner,
// who opens it in a 2FA-verified dashboard session and approves or declines
// exactly the summary shown. Only then does the agent's retry with the
// approval id run, once, for exactly the operations and inputs approved.
//
// Approvals are rows in `agent_browser_handoffs` (operation id
// `approval:<operation>`, the encrypted payload holds the binding and the
// summary): pending (`active`) for 30 minutes, long enough for an owner who is
// told by a push or an email (approval-notices.ts);
// then approved (`consumed`, with a fresh 5-minute window to redeem it) or
// declined (`expired`). Redeeming deletes the row, so a replay runs
// nothing and is told what became of the change (`invalidApproval`).
// One change has one request: its id derives from the grant, credential,
// authority revision and binding (`approvalIdFor`), so asking again, or two
// asks at once, meet on one row and get the live request's link instead of a
// second one, and the owner never approves the same change twice.
import { sha256Hex } from "@scalius/shared/hash";
import { and, desc, eq, gt, inArray, isNull, lte, notBetween, or, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { buildBatchGuard, isBatchGuardError, safeBatch } from "@scalius/database/client";
import { agentAuditEvents, agentBrowserHandoffs } from "@scalius/database/schema";
import { APPROVAL_RECORD_KINDS, type ApprovalRecordKind } from "@scalius/shared/agent-approval";
import { readApprovalRecords, type AgentApprovalRecord } from "./approval-records";
import { decryptCredentialBytes, encryptCredential } from "@scalius/core/utils/credential-encryption";
import { handoffActionOwner } from "./browser-handoffs";
import { readAgentConnection } from "./audit";
import {
  APPROVAL_OPERATION_PREFIX,
  grantAuthorityGuard,
  requireEncryptionKey,
} from "./browser-handoffs";
import { AgentDispatchError, agentConnectionInactive } from "./dispatch-error";
import { dashboardLink } from "../utils/dashboard-link";
import {
  SUMMARY_NOTE_CODES,
  SUMMARY_ROW_KINDS,
  SUMMARY_VALUE_MAX,
  SUMMARY_VALUE_TYPES,
  cleanSummaryText,
  incompleteSummaryReasons,
  summaryText,
  type SummaryNoteCode,
  type SummaryRow,
  type SummaryRowKind,
  type SummaryValueType,
} from "./summary-rows";
import type { ChangeMark } from "./change-mark";
import type { AgentPrincipal } from "./types";
import { afterResponse, type BackgroundCaller } from "../background/after-response";
import { logOpsEvent } from "../utils/ops-log";

/** The REST lane's retry header: `Scalius-Approval: abh_...`. */
export const APPROVAL_HEADER = "Scalius-Approval";
export const APPROVAL_ID_PATTERN = /^abh_[A-Za-z0-9_-]{20}$/;
/** How long a request waits for its owner. */
export const APPROVAL_PENDING_SECONDS = 30 * 60;
/** How long the agent has to run a change once it is approved. */
const APPROVAL_REDEEM_SECONDS = 5 * 60;
export const isApproval = sql`substr(${agentBrowserHandoffs.operationId}, 1, ${APPROVAL_OPERATION_PREFIX.length}) = ${APPROVAL_OPERATION_PREFIX}`;

interface ApprovalPayload {
  kind: "approval";
  binding: string;
  /** What the owner reads, as typed rows (written by mcp/confirm-summary.ts, shaped by ./summary-rows.ts); the page labels each by its kind. */
  rows: SummaryRow[];
  operationIds: string[];
  /** What each of those operations changes, as it is looked for among the changes that ran (./change-mark.ts). */
  changes: ChangeMark[];
  /** A digest of all of it as it read when it was asked for: the rows and every record they name. */
  shown: string;
}

const RECORD_KINDS: ReadonlySet<string> = new Set(APPROVAL_RECORD_KINDS);

/**
 * Records (or entries) one approval holds and shows whole: the dashboard bulk
 * editor's own 200 rows. Every gated list up to it is kept and shown in full
 * ("Show all"); a bigger change, or one whose stored form would not fit the
 * row's 8 KiB, is refused before anyone is asked, telling the agent how to
 * split it. Nothing is ever stored in part.
 */
export const APPROVAL_MAX_RECORDS = 200;
/** The table's bound on the encrypted payload (agent_browser_handoffs_encrypted_action). */
const ENCRYPTED_ACTION_MAX_CHARS = 8_192;

/** A change too large for one approval: the agent is told the largest piece to send instead. */
export class AgentApprovalTooLargeError extends AgentDispatchError {
  constructor(readonly maxRecords: number) {
    super(
      "approval_too_large",
      `Nothing ran: this change is too large for one approval. Split it into changes of at most ${maxRecords} records each and send each one on its own; each gets its own approval link.`,
      422,
    );
  }
}

const isPrice = (price: unknown): boolean => Array.isArray(price) && price.length === 3 &&
  (price[0] === null || /^\d+(?:\.\d+)?$/.test(String(price[0]))) && /^\d+(?:\.\d+)?$/.test(String(price[1])) && Number.isSafeInteger(price[2]);

/** A text this long is what makes a change too large, not the number of its records. */
const LONG_TEXT = 1_000;

/** A text too long to be shown whole for an approval: a person makes this change in the dashboard itself. */
export class AgentApprovalTooLongError extends AgentDispatchError {
  constructor(env: Env) {
    super(
      "approval_text_too_long",
      `Nothing ran and nobody was asked: a text in this change is too long for its owner to read whole on the approval page. Open it in the dashboard (${dashboardLink(env, "/admin")}) and make the change there, or send a shorter text.`,
      422,
    );
  }
}

/** The rows as stored and shown: every row the request carries, each value cleaned, nothing cut. */
function storedRows(value: unknown): SummaryRow[] {
  if (!Array.isArray(value)) return [];
  const rows: SummaryRow[] = [];
  for (const item of value) {
    const row = item as Partial<SummaryRow> | null;
    if (!row || !SUMMARY_ROW_KINDS.includes(row.kind as SummaryRowKind) || typeof row.text !== "string" || typeof row.operationId !== "string") continue;
    const values = Array.isArray(row.values)
      ? row.values.map((value) => value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
        ? value
        // As it was sent: the page shows every character, the unseen ones too.
        : String(value))
      : undefined;
    const text = cleanSummaryText(row.text);
    rows.push({
      kind: row.kind!,
      operationId: row.operationId.slice(0, 240),
      field: typeof row.field === "string" ? cleanSummaryText(row.field, 120) : null,
      // Values shown as they are need no second copy in the 8 KiB row: their text is the values.
      text: values && text === values.map(String).join(", ") ? "" : text,
      ...(typeof row.amount === "string" && /^-?\d+(?:\.\d+)?$/.test(row.amount) ? { amount: row.amount } : {}),
      ...(row.kind === "money" && typeof row.before === "string" && /^-?\d+(?:\.\d+)?$/.test(row.before) ? { before: row.before } : {}),
      ...(row.kind === "setting" && typeof row.before === "string" ? { before: row.before } : {}),
      ...(row.kind === "money" || row.kind === "price" || (row.kind === "note" && row.amount !== undefined) ? { currency: typeof row.currency === "string" && /^[A-Z]{3}$/.test(row.currency) ? row.currency : null } : {}),
      ...(values ? { values } : {}),
      ...(SUMMARY_VALUE_TYPES.includes(row.type as SummaryValueType) ? { type: row.type } : {}),
      ...(row.kind === "note" && SUMMARY_NOTE_CODES.includes(row.code as SummaryNoteCode) ? { code: row.code } : {}),
      ...(typeof row.count === "number" && Number.isSafeInteger(row.count) && row.count >= 0 ? { count: row.count } : {}),
      ...((row.kind === "target" || row.kind === "price") && (row.record === "part" || RECORD_KINDS.has(String(row.record))) ? { record: row.record } : {}),
      ...(row.kind === "price" && Array.isArray(row.prices) && row.prices.every(isPrice) ? { prices: row.prices } : {}),
      ...(Array.isArray(row.entries) && row.entries.every((entry) => Number.isSafeInteger(entry) && entry >= 0) ? { entries: row.entries } : {}),
      ...(Number.isSafeInteger(row.step) && row.step! >= 0 ? { step: row.step } : {}),
    });
  }
  return rows;
}

/** The most values (records or entries) any one row carries. */
function largestList(rows: readonly SummaryRow[]): number {
  return Math.max(1, ...rows.map((row) => Math.max(row.values?.length ?? 0, row.entries?.length ?? 0)));
}

async function deflated(text: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}

/**
 * The most a stored approval may hold once inflated. A repetitive change
 * compresses a thousandfold, so the 8 KiB row alone does not bound what the
 * owner's page would have to read; past this the change is refused when stored
 * and unreadable (so unapprovable) when read.
 */
const APPROVAL_MAX_PLAIN_BYTES = 256 * 1024;

async function inflated(bytes: Uint8Array): Promise<string> {
  const reader = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > APPROVAL_MAX_PLAIN_BYTES) {
      await reader.cancel();
      throw new Error("approval payload too large");
    }
    chunks.push(value);
  }
  const whole = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { whole.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(whole);
}

/**
 * The payload as stored: compressed (a list of SKU ids shares most of each id)
 * and encrypted, within the row's 8 KiB, or the refusal that says how to split it.
 */
async function sealPayload(payload: ApprovalPayload, env: Env, approvalId: string): Promise<string> {
  const largest = largestList(payload.rows);
  const longest = Math.max(0, ...payload.rows.flatMap((row) => [...(row.values ?? []), row.before]).map((value) => typeof value === "string" ? value.length : 0));
  if (longest > SUMMARY_VALUE_MAX) throw new AgentApprovalTooLongError(env);
  if (largest > APPROVAL_MAX_RECORDS) throw new AgentApprovalTooLargeError(APPROVAL_MAX_RECORDS);
  const plain = JSON.stringify(payload);
  if (new TextEncoder().encode(plain).byteLength > APPROVAL_MAX_PLAIN_BYTES) {
    if (longest > LONG_TEXT) throw new AgentApprovalTooLongError(env);
    throw new AgentApprovalTooLargeError(Math.max(1, Math.floor(largest / 2)));
  }
  const sealed = await encryptCredential(await deflated(plain), requireEncryptionKey(env), handoffActionOwner(approvalId));
  if (sealed.length > ENCRYPTED_ACTION_MAX_CHARS) {
    if (longest > LONG_TEXT) throw new AgentApprovalTooLongError(env);
    throw new AgentApprovalTooLargeError(Math.max(1, Math.floor(largest * (ENCRYPTED_ACTION_MAX_CHARS / sealed.length) * 0.9)));
  }
  return sealed;
}

export interface AgentApprovalLink {
  approvalId: string;
  approvalUrl: string;
  expiresAt: string;
}

/** The change is still waiting for its owner: the same 428 as the first refusal, with the same link. */
export class AgentApprovalPendingError extends AgentDispatchError {
  constructor(readonly confirmation: AgentApprovalLink & { summary: string }) {
    super("confirmation_required", "Nothing ran: the store owner has not approved this change in the dashboard yet. Wait, then repeat the same request with the approval id; the link is confirmation.approvalUrl.", 428);
  }
}

function approvalUrlFor(env: Env, approvalId: string): string {
  return dashboardLink(env, `/admin/settings/agent-access/approve/${approvalId}`);
}

async function readPayload(approvalId: string, encrypted: string, env: Env): Promise<ApprovalPayload | null> {
  try {
    const value = JSON.parse(await inflated(await decryptCredentialBytes(
      encrypted,
      requireEncryptionKey(env),
      handoffActionOwner(approvalId),
    ))) as Partial<ApprovalPayload>;
    if (value.kind !== "approval" || typeof value.binding !== "string" || !Array.isArray(value.rows) || !Array.isArray(value.operationIds) || !Array.isArray(value.changes) || typeof value.shown !== "string") return null;
    return value as ApprovalPayload;
  } catch {
    return null;
  }
}

/**
 * The one id a change's request has: the grant, credential, authority
 * revision and binding decide it, so every ask for the same change meets on
 * one row (the table's primary key) however many arrive at once.
 */
async function approvalIdFor(principal: AgentPrincipal, binding: string): Promise<string> {
  const digest = await sha256Hex(["agent-approval", principal.grantId, principal.credentialId ?? "", String(principal.authorityRevision), binding].join("\n"));
  return `abh_${digest.slice(0, 20)}`;
}

/** Asks the grant's owner to approve these gated operations; returns the link for them. `caller` carries the request's background work. */
export async function requestAgentApproval(
  db: Database,
  env: Env,
  principal: AgentPrincipal,
  input: { binding: string; rows: readonly SummaryRow[]; operationIds: readonly string[]; changes: readonly ChangeMark[] },
  caller?: BackgroundCaller,
): Promise<AgentApprovalLink & { summary: string; reused?: true }> {
  const approvalId = await approvalIdFor(principal, input.binding);
  const reused = async (live: LiveApproval) => {
    logOpsEvent("info", "agent_access.approval_requested", { approval: approvalTag(live.approvalId), reused: true, status: live.status });
    return {
      approvalId: live.approvalId,
      approvalUrl: approvalUrlFor(env, live.approvalId),
      expiresAt: live.expiresAt.toISOString(),
      summary: await approvalSummary(db, env, live.payload.rows) + ranBefore,
      reused: true as const,
    };
  };
  const rows = storedRows(input.rows);
  const live = await findLiveApproval(db, env, principal, approvalId, input.binding);
  const operationIds = [...input.operationIds].slice(0, 20);
  const changes = [...input.changes].slice(0, 20);
  const runs = await runsOf(db, operationIds, changes);
  const ranBefore = ranBeforeText(ranBeforeOf(runs, principal.grantId, changes));
  const shown = await shownDigest(db, env, rows);
  if (live?.payload.shown === shown && !losesRetryKey(runs, principal.grantId, live.payload.changes, changes)) return reused(live);
  // The store moved since that one was asked for: the owner reads the change as it is now.
  if (live) await endApproval(db, approvalId, live.expiresAt);
  const now = Math.floor(Date.now() / 1000);
  const payload: ApprovalPayload = {
    kind: "approval",
    binding: input.binding,
    rows,
    operationIds,
    changes,
    shown,
  };
  const encryptedAction = await sealPayload(payload, env, approvalId);
  // Asked only for what the owner can approve: the reasons their page would refuse it for are the agent's to fix.
  const summary = await reviewableSummary(db, env, payload.rows);
  const request = {
    grantId: principal.grantId,
    credentialId: principal.credentialId,
    ownerUserId: principal.ownerUserId,
    resource: principal.resource,
    operationId: `${APPROVAL_OPERATION_PREFIX}${payload.operationIds[0] ?? "batch"}`.slice(0, 240),
    authorityRevision: principal.authorityRevision,
    encryptedAction,
    status: "active" as const,
    consumedAt: null,
    expiresAt: new Date((now + APPROVAL_PENDING_SECONDS) * 1000),
    createdAt: new Date(now * 1000),
    updatedAt: new Date(now * 1000),
  };
  let written: Array<{ id: string }>;
  try {
    [, written] = await safeBatch(db, [
      buildBatchGuard(db, grantAuthorityGuard(principal), "AGENT_APPROVAL_AUTHORITY_INACTIVE"),
      db.insert(agentBrowserHandoffs).values({ id: approvalId, ...request }).onConflictDoUpdate({
        target: agentBrowserHandoffs.id,
        set: request,
        // Only a request that is over (declined, or past its window) gives way to the new one.
        setWhere: or(eq(agentBrowserHandoffs.status, "expired"), lte(agentBrowserHandoffs.expiresAt, new Date(now * 1000))),
      }).returning({ id: agentBrowserHandoffs.id }),
    ]);
  } catch (error) {
    if (isBatchGuardError(error, "AGENT_APPROVAL_AUTHORITY_INACTIVE")) {
      throw agentConnectionInactive();
    }
    throw error;
  }
  if (written.length === 0) {
    // Another ask for the same change wrote it first: that live request is this one too.
    const raced = await findLiveApproval(db, env, principal, approvalId, input.binding);
    if (raced) return reused(raced);
    throw new AgentDispatchError("approval_conflict", "Nothing ran: this change's approval request changed at the same moment. Repeat the same call.", 409);
  }
  logOpsEvent("info", "agent_access.approval_requested", { approval: approvalTag(approvalId), operations: payload.operationIds.length });
  await afterResponse(caller, "agent approval notice", async () => (await import("./approval-notices")).ringOwner(db, env, principal.ownerUserId));
  return {
    approvalId,
    approvalUrl: approvalUrlFor(env, approvalId),
    expiresAt: request.expiresAt.toISOString(),
    summary: summary + ranBefore,
  };
}

/**
 * Everything a person reads of a change, as it reads now: its rows, and each
 * record they name with its name, code and amount. An approval holds while
 * this is what it was; the same request meaning something else is another change.
 */
async function shownDigest(db: Database, env: Env, rows: readonly SummaryRow[]): Promise<string> {
  return sha256Hex(JSON.stringify([rows, largestList(rows) > APPROVAL_MAX_RECORDS ? null : await recordsDigest(await readTargets(db, env, rows))]));
}

/** Takes an approval's row away, answered or not, as it was read. */
async function endApproval(db: Database, approvalId: string, expiresAt: Date): Promise<void> {
  await db.delete(agentBrowserHandoffs).where(and(eq(agentBrowserHandoffs.id, approvalId), eq(agentBrowserHandoffs.expiresAt, expiresAt), isApproval));
}

/** An approval id as logs carry it: enough to follow one request, never the whole id. */
function approvalTag(approvalId: string): string {
  return approvalId.slice(0, 10);
}

interface LiveApproval {
  approvalId: string;
  status: "active" | "consumed";
  expiresAt: Date;
  payload: ApprovalPayload;
}

/**
 * The live request (pending, or approved and not yet redeemed) this grant and
 * credential hold for exactly this change, or null: one row, read by the id
 * the change has (`approvalIdFor`), only while the grant and credential are live.
 */
async function findLiveApproval(db: Database, env: Env, principal: AgentPrincipal, approvalId: string, binding: string): Promise<LiveApproval | null> {
  const row = await db.select({
    status: agentBrowserHandoffs.status,
    expiresAt: agentBrowserHandoffs.expiresAt,
    encryptedAction: agentBrowserHandoffs.encryptedAction,
  }).from(agentBrowserHandoffs).where(and(
    eq(agentBrowserHandoffs.id, approvalId),
    eq(agentBrowserHandoffs.grantId, principal.grantId),
    principal.credentialId === null
      ? isNull(agentBrowserHandoffs.credentialId)
      : eq(agentBrowserHandoffs.credentialId, principal.credentialId),
    eq(agentBrowserHandoffs.authorityRevision, principal.authorityRevision),
    inArray(agentBrowserHandoffs.status, ["active", "consumed"]),
    gt(agentBrowserHandoffs.expiresAt, new Date()),
    isApproval,
    grantAuthorityGuard(principal),
  )).get();
  if (!row) return null;
  const payload = await readPayload(approvalId, row.encryptedAction, env);
  return payload?.binding === binding
    ? { approvalId, status: row.status as "active" | "consumed", expiresAt: row.expiresAt, payload }
    : null;
}

/**
 * The id of an approval the owner already gave for exactly this change (same
 * grant, credential and binding) that is not yet redeemed, or null: an agent
 * that repeats the change without the id runs it on that approval instead of
 * asking the owner a second time.
 */
export async function findApprovedAgentApproval(db: Database, env: Env, principal: AgentPrincipal, binding: string): Promise<string | null> {
  const live = await findLiveApproval(db, env, principal, await approvalIdFor(principal, binding), binding);
  return live?.status === "consumed" ? live.approvalId : null;
}

/** Who asks: the connection's name and the client it runs in, from the grant record. */
export interface AgentApprovalRequester {
  name: string;
  /** The OAuth client or the paired CLI's client ("Claude Code"); null for an access key. */
  client: string | null;
  kind: "oauth" | "pat" | "cli";
}

export type { AgentApprovalRecord };

/** A kind of record the change acts on: every one its rows name, each by its id with its stored name (untrusted text). */
export interface AgentApprovalTarget {
  kind: ApprovalRecordKind;
  total: number;
  records: AgentApprovalRecord[];
}

export interface AgentApprovalView {
  approvalId: string;
  status: "pending" | "approved";
  /** The rows as plain text, for clients that show text. */
  summary: string;
  rows: SummaryRow[];
  operationIds: string[];
  expiresAt: string;
  requester: AgentApprovalRequester | null;
  targets: AgentApprovalTarget[];
  /** Why the change cannot be approved (records it names that cannot be named, parts not shown); empty when it can. */
  unreviewable: string[];
  /**
   * A digest of what the page shows beside the request: the records (names,
   * amounts, a role's permissions) and whether the change ran before. The page
   * sends it back with its approval, which is refused when any of it changed
   * since the person read it.
   */
  recordsDigest: string;
  /** Exactly this change ran before (or may have), in the last day. */
  ranBefore: AgentRanBefore | null;
}

async function readRequester(db: Database, grantId: string): Promise<AgentApprovalRequester | null> {
  return readAgentConnection(db, grantId);
}

/** Every record the rows name, by kind, in the order they first appear (parts and unknown ids are not records). */
function namedIds(rows: readonly SummaryRow[]): Map<ApprovalRecordKind, string[]> {
  const byKind = new Map<ApprovalRecordKind, Set<string>>();
  for (const row of rows) {
    if ((row.kind !== "target" && row.kind !== "price") || !row.record || row.record === "part") continue;
    const ids = byKind.get(row.record) ?? new Set<string>();
    for (const value of row.values ?? []) if (typeof value === "string" || typeof value === "number") ids.add(String(value));
    byKind.set(row.record, ids);
  }
  return new Map([...byKind].map(([kind, ids]) => [kind, [...ids]]));
}

/** Every record the rows name, each kind's names in bounded reads (an approval bounds its ids). */
async function readTargets(db: Database, env: Env, rows: readonly SummaryRow[]): Promise<AgentApprovalTarget[]> {
  const targets: AgentApprovalTarget[] = [];
  for (const [kind, ids] of namedIds(rows)) {
    targets.push({ kind, total: ids.length, records: await readApprovalRecords(db, env, kind, ids) });
  }
  return targets;
}

/**
 * The summary the agent reads, in the page's words and with the records the
 * page names (a name with its id beside), never bare ids. The rows are cleaned
 * as they are stored, so an id list the approval would refuse reads no records.
 */
export async function approvalSummary(db: Database, env: Env, rows: readonly SummaryRow[]): Promise<string> {
  const kept = storedRows(rows);
  return summaryText(kept, largestList(kept) > APPROVAL_MAX_RECORDS ? [] : await readTargets(db, env, kept));
}

/** The summary of a change about to be asked for, or the refusal of one the owner could never approve. */
async function reviewableSummary(db: Database, env: Env, rows: readonly SummaryRow[]): Promise<string> {
  const targets = await readTargets(db, env, rows);
  const reasons = [...incompleteSummaryReasons(rows), ...unnamedRecordReasons(rows, targets)];
  if (reasons.length > 0) throw new AgentApprovalUnaskableError(reasons, unnamedIds(rows, targets));
  return summaryText(rows, targets);
}

/** What a dry run says of the approval its change needs: the summary, and what would stop the request, if anything. */
export async function approvalPreview(db: Database, env: Env, rows: readonly SummaryRow[]): Promise<{ summary: string; blocked?: { code: string; message: string } }> {
  const kept = storedRows(rows);
  const largest = largestList(kept);
  try {
    if (largest > APPROVAL_MAX_RECORDS) throw new AgentApprovalTooLargeError(APPROVAL_MAX_RECORDS);
    return { summary: await reviewableSummary(db, env, kept) };
  } catch (error) {
    if (!(error instanceof AgentDispatchError)) throw error;
    return { summary: await approvalSummary(db, env, rows), blocked: { code: error.code, message: error.message } };
  }
}

/** The records as shown, canonically: every field the page reads of each, in order. */
async function recordsDigest(targets: readonly AgentApprovalTarget[]): Promise<string> {
  return sha256Hex(JSON.stringify(targets.map((target) => [
    target.kind,
    target.records.map((record) => [record.id, record.name, record.amount ?? null, record.currency ?? null, record.permissions ?? null]),
  ])));
}

/** A place picked from the store's places, or typed: a value that names no place is the text staff typed. */
const TYPED_WHEN_UNKNOWN: ReadonlySet<ApprovalRecordKind> = new Set(["place"]);

/**
 * Why these rows cannot be approved as named: an id of a kind the page cannot
 * name, a record that has no name (gone, or not of that kind), a role whose
 * permissions cannot be shown. The page refuses the same (approval-describe.ts).
 */
export function unnamedRecordReasons(rows: readonly SummaryRow[], targets: readonly AgentApprovalTarget[]): string[] {
  const named = new Map(targets.map((target) => [target.kind, new Map(target.records.map((record) => [record.id, record]))]));
  const reasons = new Set<string>();
  for (const row of rows) {
    if ((row.kind !== "target" && row.kind !== "price") || row.record === "part") continue;
    if (!row.record) {
      reasons.add(`unknown_record:${row.field ?? ""}`);
      continue;
    }
    for (const value of row.values ?? []) {
      const record = named.get(row.record)?.get(String(value));
      if (!record?.name && !TYPED_WHEN_UNKNOWN.has(row.record)) reasons.add(`unnamed:${row.record}`);
      if (row.record === "role" && record?.name && !record.permissions) reasons.add("role_permissions_unknown");
    }
  }
  return [...reasons];
}

/** The inputs whose ids name no record of their kind: `variants.*.imageId pmed_x`, a few of them. */
function unnamedIds(rows: readonly SummaryRow[], targets: readonly AgentApprovalTarget[]): string[] {
  return rows.flatMap((row) => (row.kind === "target" || row.kind === "price") && row.record !== "part"
    ? (row.values ?? [])
      .filter((value) => unnamedRecordReasons([{ ...row, values: [value] }], targets).length > 0)
      .map((value) => `${row.field} ${String(value)}`)
    : []).slice(0, 5);
}

/**
 * The request's grant can still take the owner's answer: the owner's, active,
 * unexpired and at the authority revision the request was made under. A
 * request that fails it is never listed, opened or decided: approving it
 * could not take effect.
 */
export function grantStillAnswerable(ownerUserId: string | typeof agentBrowserHandoffs.ownerUserId) {
  return sql`EXISTS (
    SELECT 1 FROM agent_grants
    WHERE agent_grants.id = ${agentBrowserHandoffs.grantId}
      AND agent_grants.owner_user_id = ${ownerUserId}
      AND agent_grants.authority_revision = ${agentBrowserHandoffs.authorityRevision}
      AND agent_grants.status = 'active'
      AND agent_grants.expires_at > unixepoch()
  )`;
}

/** The pending requests an owner's dashboard lists, newest first (an owner has a handful at most). */
export const PENDING_APPROVALS_LISTED = 20;

export interface PendingAgentApproval {
  approvalId: string;
  /** The change's own rows (kind `change`): the dashboard words what it does from its vocabulary, never from their text. */
  rows: SummaryRow[];
  operationIds: string[];
  expiresAt: string;
  requester: AgentApprovalRequester | null;
}

/**
 * The approvals waiting for this owner, so the dashboard can show them
 * without the link the agent sent.
 */
export async function listPendingAgentApprovals(db: Database, env: Env, ownerUserId: string): Promise<PendingAgentApproval[]> {
  const rows = await db.select({
    id: agentBrowserHandoffs.id,
    expiresAt: agentBrowserHandoffs.expiresAt,
    encryptedAction: agentBrowserHandoffs.encryptedAction,
    grantId: agentBrowserHandoffs.grantId,
  }).from(agentBrowserHandoffs).where(and(
    eq(agentBrowserHandoffs.ownerUserId, ownerUserId),
    eq(agentBrowserHandoffs.status, "active"),
    gt(agentBrowserHandoffs.expiresAt, new Date()),
    isApproval,
    grantStillAnswerable(ownerUserId),
  )).orderBy(desc(agentBrowserHandoffs.createdAt)).limit(PENDING_APPROVALS_LISTED);
  const pending: PendingAgentApproval[] = [];
  const requesters = new Map<string, AgentApprovalRequester | null>();
  for (const row of rows) {
    const payload = await readPayload(row.id, row.encryptedAction, env);
    if (!payload) continue;
    if (!requesters.has(row.grantId)) requesters.set(row.grantId, await readRequester(db, row.grantId));
    pending.push({
      approvalId: row.id,
      rows: storedRows(payload.rows).filter((summaryRow) => summaryRow.kind === "change"),
      operationIds: payload.operationIds,
      expiresAt: row.expiresAt.toISOString(),
      requester: requesters.get(row.grantId) ?? null,
    });
  }
  return pending;
}

/** One of an agent connection's own approval requests, as the agent may read it (never the binding). */
export interface OwnAgentApproval {
  approvalId: string;
  /** `pending` (waiting for the owner), `approved` (retry the same write to run it), `declined`, or `expired`. */
  state: "pending" | "approved" | "declined" | "expired";
  operationIds: string[];
  /** What the change does, as the owner reads it. */
  changes: string[];
  /** The records it names, by kind (an order's id, a product's id). */
  records: Array<{ kind: ApprovalRecordKind; ids: string[] }>;
  expiresAt: string;
  /** Pending only: the page the owner approves it on. */
  approvalUrl?: string;
}

const OWN_APPROVALS_LISTED = 50;

/**
 * This connection's own approval requests, newest first, optionally only
 * those naming `recordId` (an order, product or any record the change acts
 * on): how an agent finds the approval it raised for an order without the
 * link. An approval used by its retry is gone:
 * the change ran, and the connection's audit events record it.
 */
export async function listOwnAgentApprovals(
  db: Database,
  env: Env,
  principal: AgentPrincipal,
  filter: { recordId?: string; state?: OwnAgentApproval["state"] } = {},
): Promise<OwnAgentApproval[]> {
  const rows = await db.select({
    id: agentBrowserHandoffs.id,
    status: agentBrowserHandoffs.status,
    expiresAt: agentBrowserHandoffs.expiresAt,
    encryptedAction: agentBrowserHandoffs.encryptedAction,
  }).from(agentBrowserHandoffs).where(and(
    eq(agentBrowserHandoffs.grantId, principal.grantId),
    isApproval,
  )).orderBy(desc(agentBrowserHandoffs.createdAt)).limit(OWN_APPROVALS_LISTED * 4);
  const now = Date.now();
  const listed: OwnAgentApproval[] = [];
  for (const row of rows) {
    if (listed.length >= OWN_APPROVALS_LISTED) break;
    const state: OwnAgentApproval["state"] = row.status === "expired"
      ? "declined"
      : row.expiresAt.getTime() <= now
        ? "expired"
        : row.status === "consumed" ? "approved" : "pending";
    if (filter.state && filter.state !== state) continue;
    const payload = await readPayload(row.id, row.encryptedAction, env);
    if (!payload) continue;
    const rowsOf = storedRows(payload.rows);
    const records = [...namedIds(rowsOf)].map(([kind, ids]) => ({ kind, ids }));
    if (filter.recordId) {
      const wanted = filter.recordId;
      const named = records.some((record) => record.ids.includes(wanted))
        || rowsOf.some((summaryRow) => (summaryRow.values ?? []).some((value) => String(value) === wanted));
      if (!named) continue;
    }
    listed.push({
      approvalId: row.id,
      state,
      operationIds: payload.operationIds,
      changes: rowsOf.filter((summaryRow) => summaryRow.kind === "change").map((summaryRow) => summaryRow.text),
      records,
      expiresAt: row.expiresAt.toISOString(),
      ...(state === "pending" ? { approvalUrl: approvalUrlFor(env, row.id) } : {}),
    });
  }
  return listed;
}

/** What the owner approves: the summary of a live pending or approved request, for its owner only. */
export async function readAgentApproval(
  db: Database,
  env: Env,
  approvalId: string,
  ownerUserId: string,
): Promise<AgentApprovalView | null> {
  if (!APPROVAL_ID_PATTERN.test(approvalId)) return null;
  const row = await db.select({
    status: agentBrowserHandoffs.status,
    expiresAt: agentBrowserHandoffs.expiresAt,
    encryptedAction: agentBrowserHandoffs.encryptedAction,
    grantId: agentBrowserHandoffs.grantId,
  }).from(agentBrowserHandoffs).where(and(
    eq(agentBrowserHandoffs.id, approvalId),
    eq(agentBrowserHandoffs.ownerUserId, ownerUserId),
    gt(agentBrowserHandoffs.expiresAt, new Date()),
    isApproval,
    grantStillAnswerable(ownerUserId),
  )).get();
  if (!row || (row.status !== "active" && row.status !== "consumed")) return null;
  const payload = await readPayload(approvalId, row.encryptedAction, env);
  if (!payload) return null;
  const requester = await readRequester(db, row.grantId);
  const rows = storedRows(payload.rows);
  const targets = await readTargets(db, env, rows);
  const ranBefore = ranBeforeOf(await runsOf(db, payload.operationIds, payload.changes), row.grantId, payload.changes);
  return {
    approvalId,
    status: row.status === "active" ? "pending" : "approved",
    summary: summaryText(rows, targets),
    rows,
    operationIds: payload.operationIds,
    expiresAt: row.expiresAt.toISOString(),
    requester,
    targets,
    unreviewable: [...incompleteSummaryReasons(rows), ...unnamedRecordReasons(rows, targets)],
    recordsDigest: await sha256Hex(JSON.stringify([await recordsDigest(targets), ranBefore])),
    ranBefore,
  };
}

/**
 * The owner's answer. Approving starts a fresh 5-minute window for the
 * agent's retry; declining closes the request. Only a pending request of a
 * still-active grant changes; returns whether this answer took effect.
 */
export async function decideAgentApproval(
  db: Database,
  approvalId: string,
  ownerUserId: string,
  decision: "approve" | "decline",
): Promise<boolean> {
  if (!APPROVAL_ID_PATTERN.test(approvalId)) return false;
  const now = Math.floor(Date.now() / 1000);
  const pending = and(
    eq(agentBrowserHandoffs.id, approvalId),
    eq(agentBrowserHandoffs.ownerUserId, ownerUserId),
    eq(agentBrowserHandoffs.status, "active"),
    gt(agentBrowserHandoffs.expiresAt, new Date(now * 1000)),
    isApproval,
  );
  if (decision === "decline") {
    const rows = await db.update(agentBrowserHandoffs)
      .set({ status: "expired", updatedAt: new Date(now * 1000) })
      .where(pending)
      .returning({ id: agentBrowserHandoffs.id });
    return rows.length === 1;
  }
  const rows = await db.update(agentBrowserHandoffs)
    .set({
      status: "consumed",
      consumedAt: new Date(now * 1000),
      // The redemption window starts at the approval.
      createdAt: new Date(now * 1000),
      expiresAt: new Date((now + APPROVAL_REDEEM_SECONDS) * 1000),
      updatedAt: new Date(now * 1000),
    })
    .where(and(pending, grantStillAnswerable(ownerUserId)))
    .returning({ id: agentBrowserHandoffs.id });
  return rows.length === 1;
}

/** A change the page cannot show in full: never approved, by the page or by a direct call. */
export class AgentApprovalNotReviewableError extends AgentDispatchError {
  constructor(readonly reasons: readonly string[]) {
    super("approval_not_reviewable", "This change cannot be shown in full, so it cannot be approved. Decline it.", 409);
  }
}

/** The same change, refused when the agent asks: it is told what to send instead, and the owner is not asked. */
export class AgentApprovalUnaskableError extends AgentDispatchError {
  constructor(readonly reasons: readonly string[], unnamed: readonly string[]) {
    super(
      "approval_not_reviewable",
      unnamed.length > 0
        ? `Nothing ran and nobody was asked: the owner must see each record by name, and these ids name none in this store: ${unnamed.join("; ")}. Read the current ids with the list or get operation, then send the change again.`
        : `Nothing ran and nobody was asked: the owner could not read this change in full (${reasons.join(", ")}). Send it as the operation's own JSON body, with every amount as a number.`,
      422,
    );
  }
}

/**
 * The owner approves: only a pending request whose stored summary shows the
 * whole change (`incompleteSummaryReasons`), as the approval page requires
 * before it offers Approve. Returns whether the approval took effect.
 */
export async function approveAgentChange(db: Database, env: Env, approvalId: string, ownerUserId: string, shownDigest: string | null): Promise<boolean> {
  const approval = await readAgentApproval(db, env, approvalId, ownerUserId);
  const reasons = approval?.unreviewable ?? [];
  if (reasons.length > 0) throw new AgentApprovalNotReviewableError(reasons);
  // The owner approves the records as they read them: a role whose permissions, a payment whose
  // amount or a record whose name changed since is read again first.
  if (approval && approval.recordsDigest !== shownDigest) throw new AgentApprovalChangedError();
  const approved = await decideAgentApproval(db, approvalId, ownerUserId, "approve");
  // What they read and approved is allowed from now on (one address only, on a site anyone can have a page on); Settings lists it, to take back.
  const addresses = (approval?.rows ?? []).filter((row) => row.kind === "address").flatMap((row) => (row.values ?? []).map((address) => ({ host: row.text, address: String(address) })));
  if (approved && addresses.length > 0) {
    const { allowAgentAddresses } = await import("@scalius/core/modules/agent-access");
    await allowAgentAddresses(db, addresses, ownerUserId);
  }
  return approved;
}

/** What the owner approved no longer reads as it did: nothing runs on it, and they are asked again. */
export class AgentApprovalOutdatedError extends AgentDispatchError {
  constructor() {
    super("approval_outdated", "Nothing ran: what the owner approved has changed since (a name, a code, a price or a balance), or ran meanwhile. They are asked again, with how it reads now.", 409);
  }
}

/** A record the approval names changed since the owner opened it. */
export class AgentApprovalChangedError extends AgentDispatchError {
  constructor() {
    super("approval_changed", "This changed since you opened it: review it again before you approve.", 409);
  }
}

/** A request this grant's retry names, read for exactly its binding; null when it is not this connection's, this change's, or live. */
async function readOwnRequest(db: Database, env: Env, principal: AgentPrincipal, approvalId: string, binding: string) {
  if (!APPROVAL_ID_PATTERN.test(approvalId)) return null;
  const row = await db.select({
    status: agentBrowserHandoffs.status,
    expiresAt: agentBrowserHandoffs.expiresAt,
    consumedAt: agentBrowserHandoffs.consumedAt,
    encryptedAction: agentBrowserHandoffs.encryptedAction,
  }).from(agentBrowserHandoffs).where(and(
    eq(agentBrowserHandoffs.id, approvalId),
    eq(agentBrowserHandoffs.grantId, principal.grantId),
    principal.credentialId === null
      ? isNull(agentBrowserHandoffs.credentialId)
      : eq(agentBrowserHandoffs.credentialId, principal.credentialId),
    eq(agentBrowserHandoffs.authorityRevision, principal.authorityRevision),
    gt(agentBrowserHandoffs.expiresAt, new Date()),
    isApproval,
  )).get();
  if (!row) return null;
  const payload = await readPayload(approvalId, row.encryptedAction, env);
  if (!payload || payload.binding !== binding) return null;
  return { ...row, payload };
}

/** How long back a used approval's own audit rows are looked for: far longer than an approval lives. */
const USED_APPROVAL_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** The changes run on this approval id in the last day, newest first: a change's id is the same each time it is asked for. */
function usesOfApproval(db: Database, grantId: string, approvalId: string) {
  return db.select({
    operationId: agentAuditEvents.operationId,
    outcome: agentAuditEvents.outcome,
    httpStatus: agentAuditEvents.httpStatus,
    createdAt: agentAuditEvents.createdAt,
  }).from(agentAuditEvents).where(and(
    eq(agentAuditEvents.grantId, grantId),
    gt(agentAuditEvents.createdAt, new Date(Date.now() - USED_APPROVAL_LOOKBACK_MS)),
    sql`json_extract(${agentAuditEvents.metadataJson}, '$.approvalId') = ${approvalId}`,
  )).orderBy(desc(agentAuditEvents.createdAt)).limit(20);
}

/** The store answered that it did not take the change: nothing of it was saved. */
const refused = (use: { httpStatus: number | null }) => use.httpStatus !== null && use.httpStatus >= 400 && use.httpStatus < 500;

/** Exactly this change ran before, or may have, and what approving it now does. */
export interface AgentRanBefore {
  at: string;
  /** `nothing`: it carries the retry key of that run, so the store answers with its result; `change`: it runs again; `money`: it moves money a second time. */
  again: "nothing" | "change" | "money";
}

interface EarlierRun {
  grantId: string | null;
  createdAt: Date;
  change: string;
  keys: string;
}

/** The runs of these very changes in the last day, newest first, whichever connection or lane they came by; not those the store refused. */
async function runsOf(db: Database, operationIds: readonly string[], changes: readonly ChangeMark[]): Promise<EarlierRun[]> {
  if (changes.length === 0) return [];
  const change = sql<string>`json_extract(${agentAuditEvents.metadataJson}, '$.change')`;
  return db.select({
    grantId: agentAuditEvents.grantId,
    createdAt: agentAuditEvents.createdAt,
    change,
    keys: sql<string>`coalesce(json_extract(${agentAuditEvents.metadataJson}, '$.changeKeys'), '')`,
  }).from(agentAuditEvents).where(and(
    inArray(agentAuditEvents.operationId, [...new Set(operationIds)]),
    gt(agentAuditEvents.createdAt, new Date(Date.now() - USED_APPROVAL_LOOKBACK_MS)),
    or(isNull(agentAuditEvents.httpStatus), notBetween(agentAuditEvents.httpStatus, 400, 499)),
    inArray(change, [...new Set(changes.map((mark) => mark.change))]),
  )).orderBy(desc(agentAuditEvents.createdAt)).limit(100).catch(() => {
    throw new AgentDispatchError("agent_audit_unavailable", "Nothing ran: whether this change ran before could not be read from the agent audit log. Try again in a moment.", 503);
  });
}

/** What those runs say of these changes asked for by this connection: a retry key is a connection's own, so only its own run under it is answered again. */
function ranBeforeOf(runs: readonly EarlierRun[], grantId: string, changes: readonly ChangeMark[]): AgentRanBefore | null {
  const found = changes.flatMap((mark) => {
    const same = runs.filter((run) => run.change === mark.change);
    if (same.length === 0) return [];
    const replayed = mark.key !== null && same.some((run) => run.grantId === grantId && run.keys.split(".").includes(mark.key!));
    return [{ at: same[0]!.createdAt, again: replayed ? "nothing" as const : mark.money ? "money" as const : "change" as const }];
  });
  // What happens twice is said before what does not.
  const said = (["money", "change", "nothing"] as const).map((again) => found.filter((each) => each.again === again)).find((each) => each.length > 0);
  if (!said) return null;
  const at = said.reduce((latest, each) => each.at > latest ? each.at : latest, said[0]!.at);
  return { at: at.toISOString(), again: said[0]!.again };
}

/** The owner reads that a retry key keeps this from running twice, and it now comes without that key. */
function losesRetryKey(runs: readonly EarlierRun[], grantId: string, shown: readonly ChangeMark[], now: readonly ChangeMark[]): boolean {
  return ranBeforeOf(runs, grantId, shown)?.again === "nothing" && ranBeforeOf(runs, grantId, now)?.again !== "nothing";
}

function ranBeforeText(ran: AgentRanBefore | null): string {
  if (!ran) return "";
  const again = ran.again === "nothing" ? "It carries the same retry key as then, so nothing is done twice: the store answers with the first result."
    : ran.again === "money" ? "Approved again, it moves the money a second time."
      : "Approved again, it runs again.";
  return `\nNote: exactly this change already ran at ${ran.at}, or may have. ${again}`;
}

/**
 * Why no live request answers to this id, as exactly as the store knows it.
 * An agent whose call got no answer repeats it: it must learn that its
 * approval was used and what came of that, never only that it needs a new
 * one. The audit row says it: a dashboard write's is written before it runs.
 */
async function invalidApproval(db: Database, principal: AgentPrincipal, approvalId: string, binding: string): Promise<AgentDispatchError> {
  const uses = await usesOfApproval(db, principal.grantId, approvalId);
  // Several steps ran on one approval: the one that did not surely run is what the agent must know.
  const use = uses.find((each) => each.outcome !== "success" && !refused(each)) ?? uses.find(refused) ?? uses[0];
  if (use) {
    const came = use.outcome === "success" ? "it ran and is saved"
      : refused(use) ? `the store refused it (HTTP ${use.httpStatus})`
        : "it ended without a sure answer and may have been saved";
    return new AgentDispatchError("approval_used", `Nothing ran now: this approval was used at ${use.createdAt.toISOString()} for ${use.operationId}, and ${came}.`, 409);
  }
  // A storefront write's audit row comes only after it ran, so a request for exactly this change that is gone may be one it used.
  if (principal.resource === "storefront" && approvalId === await approvalIdFor(principal, binding) && !await requestExists(db, approvalId)) {
    return usedWithoutAnswer();
  }
  return new AgentDispatchError(
    "approval_invalid",
    "Nothing ran now: this approval expired, or is not for this connection, operation and input. If an earlier call with it got no answer, that change may have been saved.",
    400,
  );
}

function usedWithoutAnswer(): AgentDispatchError {
  return new AgentDispatchError("approval_used", "Nothing ran now: an earlier call used this approval, and its change may have been saved.", 409);
}

async function requestExists(db: Database, approvalId: string): Promise<boolean> {
  return await db.select({ id: agentBrowserHandoffs.id }).from(agentBrowserHandoffs)
    .where(and(eq(agentBrowserHandoffs.id, approvalId), isApproval)).get() !== undefined;
}

const DECLINED_MESSAGE = "The store owner declined this change in the dashboard. Do not repeat it unless they ask for it again.";

/** A request still waiting for its owner, as a retry found it. */
export interface PendingAgentApprovalState {
  status: "pending";
  approvalId: string;
  expiresAt: Date;
  payload: Pick<ApprovalPayload, "rows" | "operationIds" | "changes">;
}

/**
 * The pending answer for a request still waiting: the same 428 as the first
 * refusal, with the summary the agent reads. Built only for the answer sent.
 */
export async function pendingApprovalError(db: Database, env: Env, grantId: string, pending: PendingAgentApprovalState): Promise<AgentApprovalPendingError> {
  const { rows, operationIds, changes } = pending.payload;
  return new AgentApprovalPendingError({
    summary: await approvalSummary(db, env, rows) + ranBeforeText(ranBeforeOf(await runsOf(db, operationIds, changes), grantId, changes)),
    approvalId: pending.approvalId,
    approvalUrl: approvalUrlFor(env, pending.approvalId),
    expiresAt: pending.expiresAt.toISOString(),
  });
}

/**
 * Where a retry's approval stands, without using it: `approved` (the owner
 * approved; the retry may now redeem it), `pending`, or the refusals redeeming
 * would give (declined, invalid). Reads one row, writes and runs nothing.
 */
export async function peekAgentApproval(
  db: Database,
  env: Env,
  principal: AgentPrincipal,
  approvalId: string,
  binding: string,
): Promise<{ status: "approved" } | PendingAgentApprovalState> {
  const row = await readOwnRequest(db, env, principal, approvalId, binding);
  if (!row) throw await invalidApproval(db, principal, approvalId, binding);
  if (row.status === "active") {
    return { status: "pending", approvalId, expiresAt: row.expiresAt, payload: row.payload };
  }
  if (row.status === "expired") throw new AgentDispatchError("confirmation_declined", DECLINED_MESSAGE, 403);
  if (row.status !== "consumed") throw await invalidApproval(db, principal, approvalId, binding);
  return { status: "approved" };
}

/** This change ran after its owner approved it (another connection's approval), or comes without the retry key they read of. */
async function ranSince(db: Database, grantId: string, shown: ApprovalPayload, approvedAt: Date | null, changes: readonly ChangeMark[]): Promise<boolean> {
  const runs = await runsOf(db, shown.operationIds, changes);
  const ran = ranBeforeOf(runs, grantId, changes);
  if (!ran || ran.again === "nothing") return false;
  return (approvedAt !== null && new Date(ran.at) > approvedAt) || losesRetryKey(runs, grantId, shown.changes, changes);
}

/**
 * Runs the agent's retry only on an approval its owner gave for exactly this
 * grant, credential, operations and input; uses it up. A request still
 * waiting for the owner answers `approval_pending` (428) with its link.
 * `rows` are what the change reads as now, compared with what the owner saw,
 * and `changes` what it is: one that ran since they approved, or that comes
 * without the retry key they were told of, is asked again;
 * null only for a checkout whose quote is refused now, which has no total to
 * compare: its order is held to the quote and cart the owner approved by its
 * own fingerprint and revision.
 */
export async function redeemAgentApproval(
  db: Database,
  env: Env,
  principal: AgentPrincipal,
  approvalId: string,
  binding: string,
  rows: readonly SummaryRow[] | null,
  changes: readonly ChangeMark[],
): Promise<void> {
  const row = await readOwnRequest(db, env, principal, approvalId, binding);
  if (!row) throw await invalidApproval(db, principal, approvalId, binding);
  if (row.status === "active") {
    throw await pendingApprovalError(db, env, principal.grantId, {
      status: "pending",
      approvalId,
      expiresAt: row.expiresAt,
      payload: row.payload,
    });
  }
  // Declining writes `expired` before the window ends (decideAgentApproval), so
  // a row in it that the read above still found is a decline: say stop.
  if (row.status === "expired") throw new AgentDispatchError("confirmation_declined", DECLINED_MESSAGE, 403);
  if (row.status !== "consumed") throw await invalidApproval(db, principal, approvalId, binding);
  if (rows && (row.payload.shown !== await shownDigest(db, env, storedRows(rows)) || await ranSince(db, principal.grantId, row.payload, row.consumedAt, changes))) {
    await endApproval(db, approvalId, row.expiresAt);
    logOpsEvent("info", "agent_access.approval_outdated", { approval: approvalTag(approvalId) });
    throw new AgentApprovalOutdatedError();
  }
  const used = await db.delete(agentBrowserHandoffs).where(and(
    eq(agentBrowserHandoffs.id, approvalId),
    eq(agentBrowserHandoffs.status, "consumed"),
  )).returning({ id: agentBrowserHandoffs.id });
  if (used.length !== 1) throw usedWithoutAnswer();
  logOpsEvent("info", "agent_access.approval_redeemed", { approval: approvalTag(approvalId) });
}
