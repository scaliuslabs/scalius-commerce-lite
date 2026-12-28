// The one error envelope every MCP tool failure carries (MCP `isError: true`,
// the same JSON the CLI prints on stderr): what failed, whether retrying can
// help, the next call that fixes it, and on a 409 the current state to retry
// against. Bounded to 600 bytes so an error never costs more than its answer.

import { normalizeZodRefusal } from "../../utils/request-validation-error";
import { AGENT_OPERATIONS_BY_ID } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";
import { AgentDispatchError, type AgentOperationResult } from "../dispatch";
import { utf8ByteLength } from "../limits";
import { AGENT_GRANT_INACTIVE } from "@scalius/core/errors";
import { isRecord } from "@scalius/shared/record";

export const AGENT_ERROR_MAX_BYTES = 600;

export interface AgentToolError {
  code: string;
  status: number;
  message: string;
  /** True unless `retry` is `no` (kept for clients that read only it). */
  retryable: boolean;
  /** When the call may be sent again (`AgentRetry`). */
  retry: AgentRetry;
  hint: string;
  /** Present on every 409: the current state to retry against, or null when the route did not say. */
  current?: Record<string, unknown> | null;
  /** The input field at fault (`body.name`, `path.id`, `query.limit`). */
  field?: string | null;
  /** A validation refusal's problems, field by field (at most five; the first is `field`). */
  issues?: Array<{ field: string; message: string }>;
  retryAfterMs?: number;
  requestId?: string;
  operationId?: string;
}

/** A sibling operation of the same resource (`dashboard.products.get` for `dashboard.products.update`). */
function siblingOperation(operationId: string | undefined, names: readonly string[]): string | null {
  if (!operationId) return null;
  const prefix = operationId.slice(0, operationId.lastIndexOf("."));
  for (const name of names) {
    const candidate = AGENT_OPERATIONS_BY_ID[`${prefix}.${name}`];
    if (candidate && candidate.risk === "read") return candidate.operationId;
  }
  return null;
}

const READ_SIBLINGS = ["get", "get_section", "get_status", "list"] as const;
const LIST_SIBLINGS = ["list", "search", "lookup", "get"] as const;

/** Current-state facts a conflict body carries (`currentRevision`, `currentVersion`, ids). */
function conflictCurrent(details: unknown): Record<string, unknown> | null {
  if (!isRecord(details)) return null;
  const current: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (!/^current[A-Z]/.test(key) && key !== "current") continue;
    if (value === undefined) continue;
    const name = key === "current" ? "value" : key.charAt(7).toLowerCase() + key.slice(8);
    if (typeof value === "number" || typeof value === "string" || typeof value === "boolean" || value === null) {
      current[name] = value;
    } else if (isRecord(value)) {
      for (const [inner, innerValue] of Object.entries(value).slice(0, 6)) {
        if (["number", "string", "boolean"].includes(typeof innerValue)) current[inner] = innerValue;
      }
    }
  }
  return Object.keys(current).length > 0 ? current : null;
}

/**
 * The operations a refusal could name for the agent to call next: a state
 * refusal's open commands as sibling operations, or the operations that
 * record a status the editor does not set. The caller keeps those its grant
 * can run (`runnable`).
 */
export function refusalOperationCandidates(operationId: string | undefined, details: unknown): string[] {
  if (!isRecord(details)) return [];
  if ((details.reason === "status_set_elsewhere" || details.reason === "recorded_elsewhere") && Array.isArray(details.operations)) {
    return details.operations.filter((id): id is string => typeof id === "string" && AGENT_OPERATIONS_BY_ID[id] !== undefined);
  }
  if (details.reason !== "state_conflict" || !Array.isArray(details.allowed)) return [];
  const stem = commandStem(operationId, details.move);
  if (stem === null) return [];
  return details.allowed
    .filter((command): command is string => typeof command === "string")
    .flatMap((command) => commandOperation(stem, command) ?? []);
}

/** The operation that makes a record's command: beside the refused one, or on the other side (the app operation, or the dashboard's own for a command apps have not). */
function commandOperation(stem: string, command: string): string | null {
  const other = stem.startsWith("dashboard.resources.") ? stem.replace("dashboard.resources.", "dashboard.") : stem.replace("dashboard.", "dashboard.resources.");
  return [`${stem}${command}`, `${other}${command}`].find((id) => AGENT_OPERATIONS_BY_ID[id] !== undefined) ?? null;
}

/** A record's commands are named by their operation's last word (`dashboard.resources.purchase_orders.cancel`, `dashboard.orders.return_cancel`). */
function commandStem(operationId: string | undefined, move: unknown): string | null {
  if (!operationId || typeof move !== "string" || move.length === 0 || !operationId.endsWith(move)) return null;
  const stem = operationId.slice(0, -move.length);
  return /[._]$/.test(stem) ? stem : null;
}

/** A refused state move (`@scalius/shared/machine` machineRefusal), if the body carries one. */
function stateRefusal(details: unknown, operationId: string | undefined, runnable?: ReadonlySet<string>): { current: string; allowed: string[] } | null {
  if (!isRecord(details) || details.reason !== "state_conflict" || typeof details.current !== "string" || !Array.isArray(details.allowed)) return null;
  const allowed = details.allowed.filter((move): move is string => typeof move === "string").slice(0, 12);
  return { current: details.current, allowed: siblingCommands(operationId, details.move, allowed, runnable) };
}

/**
 * Each open command named as the operation that makes it when there is one
 * the grant can run (none, when the grant's authority is not known); any
 * other stays the command's word.
 */
function siblingCommands(operationId: string | undefined, move: unknown, allowed: string[], runnable?: ReadonlySet<string>): string[] {
  const stem = commandStem(operationId, move);
  if (stem === null) return allowed;
  return allowed.map((command) => {
    const id = commandOperation(stem, command);
    return id && runnable?.has(id) ? id : command;
  });
}

/** Something another operation records (cash collected on delivery): the operations that record it. */
function recordedElsewhere(details: unknown, runnable?: ReadonlySet<string>): { what: string; operations: string[] } | null {
  if (!isRecord(details) || details.reason !== "recorded_elsewhere" || typeof details.what !== "string" || !Array.isArray(details.operations)) return null;
  const operations = details.operations.filter((id): id is string =>
    typeof id === "string" && AGENT_OPERATIONS_BY_ID[id] !== undefined && runnable?.has(id) === true);
  return { what: details.what, operations };
}

/** A status another operation records: the operations the grant can run that record it. */
function statusSetElsewhere(details: unknown, runnable?: ReadonlySet<string>): { status: string; operations: string[] } | null {
  if (!isRecord(details) || details.reason !== "status_set_elsewhere" || typeof details.status !== "string" || !Array.isArray(details.operations)) return null;
  const operations = details.operations.filter((id): id is string =>
    typeof id === "string" && AGENT_OPERATIONS_BY_ID[id] !== undefined && runnable?.has(id) === true);
  return { status: details.status, operations };
}

interface ValidationIssue {
  path?: unknown;
  message?: unknown;
  expected?: unknown;
  received?: unknown;
}

/** A refusal's `details`: an object (`{ reason, issues }`), the issue list itself (a theme save names no reason), or an order's lines at fault (`itemIssues`, by position). */
function issueDetails(details: unknown): Record<string, unknown> | null {
  if (Array.isArray(details)) return { issues: details };
  if (!isRecord(details)) return null;
  if (details.issues !== undefined || !Array.isArray(details.itemIssues)) return details;
  return { ...details, issues: details.itemIssues.filter(isRecord).map((issue) => ({ path: ["items", issue.index], message: issue.message })) };
}

/** Every problem a validation refusal lists, field by field (at most `max`). */
function validationIssues(error: Record<string, unknown>, max = 5): Array<{ field: string; message: string }> {
  const details = issueDetails(error.details);
  for (const source of [error, details, isRecord(error.error) ? error.error : null]) {
    const issues = source && Array.isArray(source.issues) ? (source.issues as unknown[]).filter(isRecord) as ValidationIssue[] : [];
    if (issues.length === 0) continue;
    return issues.slice(0, max).map((issue) => {
      const path = Array.isArray(issue.path) ? issue.path.map(String).join(".") : typeof issue.path === "string" ? issue.path : "";
      return { field: path ? `body.${path}` : "body", message: typeof issue.message === "string" ? issue.message : "Invalid value" };
    });
  }
  return [];
}

function validationIssue(error: Record<string, unknown>): { field: string; message: string } | null {
  const details = issueDetails(error.details);
  const sources = [error, details, isRecord(error.error) ? error.error : null];
  for (const source of sources) {
    if (!source) continue;
    const issues = Array.isArray(source.issues) ? source.issues as ValidationIssue[] : null;
    const issue = issues?.find((candidate) => isRecord(candidate));
    if (issue) {
      // A zod path is a list; a save checker's (theme documents) is already dotted.
      const path = Array.isArray(issue.path) ? issue.path.map(String).join(".") : typeof issue.path === "string" ? issue.path : "";
      const expected = typeof issue.expected === "string" ? issue.expected : null;
      const received = typeof issue.received === "string" ? issue.received : null;
      const message = typeof issue.message === "string" ? issue.message : "Invalid value";
      return {
        field: path ? `body.${path}` : "body",
        message: expected && received ? `${message} (expected ${expected}, got ${received})` : message,
      };
    }
    if (isRecord(source.fieldErrors)) {
      const [name, messages] = Object.entries(source.fieldErrors)[0] ?? [];
      if (name) {
        return {
          field: `body.${name}`,
          message: Array.isArray(messages) && typeof messages[0] === "string" ? messages[0] : "Invalid value",
        };
      }
    }
    if (typeof source.field === "string") {
      return { field: `body.${source.field}`, message: typeof source.message === "string" ? source.message : "Invalid value" };
    }
  }
  return null;
}

/** A refused field where the agent sent it: the route's schemas do not say whether a name was a path, query or body one. */
function fieldPlace(operationId: string, field: string): string {
  const name = /^body\.([^.]+)/.exec(field)?.[1];
  const schema = AGENT_OPERATIONS_BY_ID[operationId]?.inputSchema;
  if (!name || !isRecord(schema) || !Array.isArray(schema.parameters)) return field;
  const parameter = schema.parameters.find((candidate) => isRecord(candidate) && candidate.name === name && (candidate.in === "query" || candidate.in === "path"));
  // A body that declares the same name keeps it.
  if (!isRecord(parameter) || (schema.requestBody && parameter.in === "query")) return field;
  return `${String(parameter.in)}.${field.slice("body.".length)}`;
}

function permissionOf(operation: AgentOperationManifestEntry | undefined): string | null {
  if (!operation) return null;
  const rbac = operation.rbac;
  if (rbac.type === "permission") return rbac.permission;
  if (rbac.type === "allOf") return rbac.permissions.join(" + ");
  if (rbac.type === "anyOf") return rbac.permissions.slice(0, 2).join(" or ");
  if (rbac.type === "allowAnyAdmin") return "Super Admin";
  return null;
}

/**
 * When a failed call may be sent again: `same`, the same call as it is (after
 * `retryAfterMs`); `after_read`, only after reading the current state and
 * reapplying the change to it; `after_approval`, the same call once the
 * merchant approved it; `no`, not without a different input or a person.
 */
type AgentRetry = "same" | "after_read" | "after_approval" | "no";

type Recovery = Pick<AgentToolError, "retry" | "hint" | "current" | "field" | "retryAfterMs">;

/** The recovery fields for one failure: everything but code/status/message (`retryable` is `retry` other than `no`). */
export function recoveryFor(input: RecoveryInput): Recovery & Pick<AgentToolError, "retryable"> {
  const recovery = recoveryOf(input);
  return { ...recovery, retryable: recovery.retry !== "no" };
}

/** Whether a change that may have been saved was: the read that tells first, and only then a new approval. */
function checkBeforeAskingAgain(operationId: string | undefined, read: string | null, step = false): string {
  // The checkout itself knows whether its cart was ordered.
  if (operationId === "storefront.checkout.submit") {
    return "Do not fill the cart again. Send the same call without approvalId: it names the order if it was placed, and asks for a new approval only if not.";
  }
  return `${read ? `Read ${read}` : "Read the record it changes"} first. Only if the change is missing, send ${step ? "this step and the ones after it" : "it"} again without approvalId, for a new approval link.`;
}

/**
 * A failure after the change's approval was used: the same call cannot run
 * again, so it never says `same`. One that ended without a sure answer may
 * have been saved, and says so; any other keeps its own way out, on a new
 * approval. `step`: a later step of a batch, whose earlier ones ran.
 */
export function errorAfterApproval(error: AgentToolError, read: string | null, step: boolean): AgentToolError {
  const { retryAfterMs: _wait, ...rest } = error;
  if (error.retry === "same" || error.status >= 500 || error.code === "idempotency_outcome_unknown") {
    return bounded({
      ...rest,
      retry: "after_read",
      retryable: true,
      hint: `This change may have been saved, and its approval is used up. ${checkBeforeAskingAgain(error.operationId, read, step)}`,
    });
  }
  return bounded({ ...rest, hint: `The approval is used up: send any new try without approvalId. ${error.hint}` });
}

interface RecoveryInput {
  code: string;
  status: number;
  operationId?: string;
  details?: unknown;
  retryAfterMs?: number;
  /** The operations a refusal may name that the calling grant can run; absent: none. */
  runnable?: ReadonlySet<string>;
  /** The read the calling grant can run that shows whether the change was saved. */
  read?: string | null;
  /** The route refused a well-formed request (no field at fault): what to do is in the message. */
  stateRefusal?: boolean;
}

function recoveryOf(input: RecoveryInput): Recovery {
  const { status, operationId } = input;
  // Codes are one lower_snake vocabulary; a revision conflict ends in `revision_conflict` or `version_conflict`.
  const code = input.code;
  const operation = operationId ? AGENT_OPERATIONS_BY_ID[operationId] : undefined;
  const read = siblingOperation(operationId, READ_SIBLINGS);

  if (code === "confirmation_required") {
    return {
      retry: "after_approval",
      hint: "Ask the store owner to open confirmation.approvalUrl and approve confirmation.summary in the dashboard. Then call scalius_write again with the same input and approvalId; while it is pending the answer repeats, so wait and retry.",
    };
  }
  if (code === "confirmation_declined") {
    return { retry: "no", hint: "The merchant did not approve. Do not retry unless they ask for the change again." };
  }
  if (code === "approval_too_large" || code === "approval_text_too_long" || code === "approval_not_reviewable") {
    return { retry: "no", hint: "Change the request as the message says and send it without approvalId; nobody was asked yet." };
  }
  if (code === "gated_step_reference") {
    return { retry: "no", hint: "Read the earlier result, then send this change alone with the value itself, so the owner can read it." };
  }
  if (code === "selection_needs_ids") {
    return { retry: "no", hint: "Read every page of the list with the same filter, then send those ids, at most 200 records a change." };
  }
  if (code === "approval_used" || code === "approval_invalid") {
    return { retry: "no", hint: checkBeforeAskingAgain(operationId, input.read ?? read), ...(status === 409 ? { current: null } : {}) };
  }
  if (code === "approval_conflict") {
    return { retry: "same", retryAfterMs: 1_000, current: null, hint: "Repeat the same call." };
  }
  if (code === "cart_already_ordered") {
    return {
      retry: "no",
      current: conflictCurrent(input.details),
      hint: "Do not fill the cart again for this order: tell the buyer it is placed, and read it with storefront.receipt.get. Add items only for another order they ask for.",
    };
  }
  if (status === 401 && code !== AGENT_GRANT_INACTIVE && operation?.surface === "storefront") {
    return { retry: "no", hint: "The customer must sign in first: call storefront.customer_auth.begin (the shop approves it) and give them its link. Then repeat this call." };
  }
  if (status === 401 || code === AGENT_GRANT_INACTIVE) {
    return { retry: "no", hint: "The connection is inactive or expired. Reconnect (scalius auth login, or the client's OAuth sign-in)." };
  }
  if (code === "operation_not_for_agents") {
    return { retry: "no", hint: "Use the operation the message names, or tell the owner to do this in the dashboard." };
  }
  if (code === "wrong_resource") {
    return { retry: "no", hint: "Use the other Scalius connection, or ask the owner to add it in Settings > Agent access." };
  }
  if (code === "operation_forbidden") {
    return { retry: "no", hint: "Tell the owner what is missing: a Super Admin can widen this connection in Settings > Agent access." };
  }
  // The route's own refusal: the grant was already allowed to run it, so widening the grant changes nothing.
  if (code === "forbidden") {
    return { retry: "no", hint: "The store refused this request for the reason in message. This connection may run the operation; change the input or ask the merchant." };
  }
  if (status === 403) {
    const permission = permissionOf(operation);
    return {
      retry: "no",
      hint: permission
        ? `This grant lacks ${permission}. A Super Admin can widen it in Settings > Agent access.`
        : "This grant cannot run this operation. A Super Admin can widen it in Settings > Agent access.",
    };
  }
  if (code === "operation_not_found") {
    return { retry: "no", hint: "Call scalius_search for an operation this connection can run; never guess ids." };
  }
  if (code === "operation_risk_mismatch") {
    return { retry: "no", hint: "Run risk read operations with scalius_read and every other operation with scalius_write." };
  }
  if (code === "dry_run_unsupported") {
    return { retry: "no", hint: read ? `Read ${read} to see the current state, then write.` : "Read the current state first, then write." };
  }
  if (code === "rate_limited" || status === 429) {
    const wait = input.retryAfterMs ?? retryAfterFromDetails(input.details) ?? 60_000;
    return { retry: "same", retryAfterMs: wait, hint: `Wait ${Math.ceil(wait / 1000)} s, then retry the same call.` };
  }
  if (code === "idempotency_in_progress") {
    return {
      retry: "same",
      retryAfterMs: 2_000,
      current: null,
      hint: "The same request is still running. Wait 2 s and retry with the same idempotencyKey.",
    };
  }
  if (code === "idempotency_outcome_unknown") {
    const list = siblingOperation(operationId, LIST_SIBLINGS);
    return {
      retry: "no",
      current: null,
      hint: `The first call with this idempotencyKey stopped before its answer was kept and may have taken effect. ${list ? `Read ${list}` : "Read the resource"} to check; call again with a new idempotencyKey only if it is missing.`,
    };
  }
  if (code === "idempotency_key_reused") {
    return { retry: "no", field: "idempotencyKey", hint: "This key was used for a different request. Omit idempotencyKey (one is generated) or use a new one." };
  }
  const recorded = recordedElsewhere(input.details, input.runnable);
  if (recorded) {
    return {
      retry: "no",
      ...(isRecord(input.details) && typeof input.details.field === "string" ? { field: `body.${input.details.field}` } : {}),
      hint: recorded.operations.length > 0
        ? `${recorded.what} is recorded with ${recorded.operations.join(" or ")}: call it, then retry if still needed.`
        : `${recorded.what} is recorded by an operation this grant cannot run. Ask the merchant.`,
    };
  }
  const elsewhere = statusSetElsewhere(input.details, input.runnable);
  if (elsewhere) {
    return {
      retry: "no",
      field: "body.status",
      hint: elsewhere.operations.length > 0
        ? `This editor does not set ${elsewhere.status}: ${elsewhere.operations.join(" or ")} records it.`
        : `This editor does not set ${elsewhere.status}, and this grant cannot run the operations that record it. Ask the merchant.`,
    };
  }
  const refusal = stateRefusal(input.details, operationId, input.runnable);
  if (refusal) {
    // A move the record's state does not allow: say where it is and what is open from there.
    return {
      retry: "no",
      current: { state: refusal.current },
      hint: refusal.allowed.length > 0
        ? `It is ${refusal.current}. From there it can only: ${refusal.allowed.join(", ")}.`
        : `It is ${refusal.current}, and nothing moves it on from there.`,
    };
  }
  if (status === 409) {
    const current = conflictCurrent(input.details);
    const revisionConflict = /(revision|version)_conflict$|_stale$/.test(code) || (current !== null && Object.keys(current).some((key) => /revision|version/i.test(key)));
    if (revisionConflict) {
      return {
        retry: "after_read",
        current,
        hint: read
          ? `Read ${read} for the current revision, reapply only the requested change, and retry with it.`
          : "Reread the resource for its current revision, reapply only the requested change, and retry with it.",
      };
    }
    return {
      retry: "no",
      current,
      hint: read ? `The resource is in a conflicting state. Read ${read}, then decide with the merchant.` : "The resource is in a conflicting state. Reread it, then decide with the merchant.",
    };
  }
  if (code === "missing_path_parameter" || code === "unknown_path_parameter") {
    return { retry: "no", hint: `Pass exactly the path parameters scalius_describe lists for ${operationId ?? "the operation"}.` };
  }
  if (code === "unknown_query_parameter") {
    return { retry: "no", hint: "Use a listed parameter, or read without it and filter the rows yourself." };
  }
  if (code === "selection_matches_everything") {
    return { retry: "no", hint: "Send the filter the merchant named, or the ids. If they do mean every record, read the ids of every page and send those." };
  }
  if (code === "unknown_body_property") {
    return { retry: "no", hint: "Remove the property; scalius_describe lists the accepted body fields." };
  }
  if (code === "body_too_large" || status === 413) {
    return { retry: "no", hint: "Send at most 1 MiB per call; split the change into smaller steps." };
  }
  if (code === "invalid_step_reference" || code === "duplicate_step_id") {
    return { retry: "no", hint: "A $step reference must name an earlier step id and a JSON pointer into its data." };
  }
  if (code === "response_too_large") {
    return { retry: "no", hint: "The result is over its limit. Narrow it with select, limit or filters." };
  }
  if (status === 404) {
    const list = siblingOperation(operationId, LIST_SIBLINGS);
    return { retry: "no", hint: list ? `Nothing has that id. Resolve the id with ${list}.` : "Nothing has that id. Resolve it with a list or search read first." };
  }
  if ((status === 400 || status === 422) && input.stateRefusal) {
    // The input was well formed: a rule of the store refused it, which describe cannot explain.
    return { retry: "no", hint: `The message is a rule of the store, not a mistake in the shape.${read ? ` Read ${read} for the current state,` : " Read the current state,"} then do what it asks first.` };
  }
  if (status === 400 || status === 422) {
    return { retry: "no", hint: `Fix the input; scalius_describe ${operationId ?? "<operationId>"} shows the accepted shape and an example.` };
  }
  if (status >= 500) {
    const write = operation ? operation.risk !== "read" : false;
    // A busy store (503) saved nothing; any other failure of a write may have, and a second send would act twice without a key.
    if (write && status !== 503 && operation?.idempotency === "none") {
      return { retry: "after_read", hint: `This change may have been saved. ${read ? `Read ${read}` : "Read the record it changes"} first, and send it again only if it is missing.` };
    }
    return {
      retry: "same",
      retryAfterMs: 2_000,
      hint: write
        ? "Temporary failure. Reread before retrying a write, or retry with the same idempotencyKey."
        : "Temporary failure. Retry in a few seconds.",
    };
  }
  return { retry: "no", hint: "Do what the message says; if it does not help, read the current state and tell the owner what was refused." };
}

function retryAfterFromDetails(details: unknown): number | undefined {
  if (!isRecord(details)) return undefined;
  const seconds = details.retryAfterSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : undefined;
}

/** Text cut to at most `length` characters at a word, marked so a reader sees it was cut ("…"). */
export function cutAtWord(text: string, length: number): string {
  if (text.length <= length) return text;
  const head = text.slice(0, length - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > length / 2 ? head.slice(0, space) : head).replace(/[\s,;:]+$/u, "")}…`;
}

/** Fits the envelope into its byte budget: further problems first, then message, hint, current. */
function bounded(error: AgentToolError): AgentToolError {
  const fits = (candidate: AgentToolError) => utf8ByteLength(JSON.stringify({ ok: false, error: candidate })) <= AGENT_ERROR_MAX_BYTES;
  let candidate = { ...error, code: error.code.slice(0, 64) };
  if (fits(candidate)) return candidate;
  // The problems after the first give way before any words are cut.
  while (candidate.issues && candidate.issues.length > 1 && !fits(candidate)) candidate = { ...candidate, issues: candidate.issues.slice(0, -1) };
  if (candidate.issues && !fits(candidate)) {
    const { issues: _issues, ...rest } = candidate;
    // The message must not point at problems that are no longer there.
    candidate = { ...rest, message: rest.message.replace("; see error.issues)", ")") };
  }
  if (fits(candidate)) return candidate;
  for (const length of [240, 160, 96, 48]) {
    candidate = { ...candidate, message: cutAtWord(candidate.issues ? error.message : error.message.replace("; see error.issues)", ")"), length) };
    if (fits(candidate)) return candidate;
  }
  candidate = { ...candidate, hint: candidate.hint.slice(0, 160) };
  if (fits(candidate)) return candidate;
  if (candidate.current) candidate = { ...candidate, current: null };
  if (fits(candidate)) return candidate;
  return { ...candidate, hint: candidate.hint.slice(0, 80), field: candidate.field?.slice(0, 48) ?? null };
}

export function buildAgentToolError(input: {
  code: string;
  status: number;
  message: string;
  operationId?: string;
  requestId?: string;
  details?: unknown;
  field?: string | null;
  retryAfterMs?: number;
  runnable?: ReadonlySet<string>;
  stateRefusal?: boolean;
  issues?: Array<{ field: string; message: string }>;
  read?: string | null;
}): AgentToolError {
  const recovery = recoveryFor(input);
  const error: AgentToolError = {
    code: input.code || "agent_tool_failed",
    status: input.status,
    message: input.message || "Agent tool execution failed",
    retryable: recovery.retryable,
    retry: recovery.retry,
    hint: recovery.hint,
    ...(input.status === 409 ? { current: recovery.current ?? null } : {}),
    ...(input.field ?? recovery.field ? { field: input.field ?? recovery.field } : {}),
    ...(recovery.retryAfterMs !== undefined ? { retryAfterMs: recovery.retryAfterMs } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.operationId ? { operationId: input.operationId } : {}),
    ...(input.issues && input.issues.length > 1 ? { issues: input.issues } : {}),
  };
  return bounded(error);
}

const FIELD_FROM_MESSAGE: Array<[RegExp, (match: RegExpMatchArray) => string]> = [
  [/^Missing path parameter: (\w+)/, (match) => `path.${match[1]}`],
  [/^Unknown path parameter: (\w+)/, (match) => `path.${match[1]}`],
  [/^Unknown query parameter '([^']+)'/, (match) => `query.${match[1]}`],
  [/^Unknown body property '([^']+)'/, (match) => `body.${match[1]}`],
];

export function errorFromDispatch(error: AgentDispatchError, operationId?: string, read?: string | null): AgentToolError {
  let field: string | null = null;
  for (const [pattern, toField] of FIELD_FROM_MESSAGE) {
    const match = error.message.match(pattern);
    if (match) field = toField(match);
  }
  if (error.code === "idempotency_key_required") field = "idempotencyKey";
  return buildAgentToolError({
    code: error.code,
    status: error.status,
    message: error.message,
    operationId,
    field,
    read,
  });
}

/** A failed route response (`ok:false`): the route's own code and details mapped to the envelope. */
export function errorFromOperationResult(result: AgentOperationResult, runnable?: ReadonlySet<string>): AgentToolError {
  // A raw schema refusal (a check before approval runs the schema without the API's middleware) reads as the API answers it.
  const body = isRecord(result.data) ? normalizeZodRefusal(result.data) ?? result.data : null;
  const routeError = body && isRecord(body.error) ? body.error : null;
  const code = routeError && typeof routeError.code === "string"
    ? routeError.code
    : routeError && routeError.name === "ZodError"
      ? "validation_error"
      : `http_${result.status}`;
  const message = routeError && typeof routeError.message === "string"
    ? routeError.message
    : result.redacted
      ? "The operation failed; its error body is withheld."
      : `The operation failed with HTTP ${result.status}.`;
  const located = <T extends { field: string }>(found: T): T => ({ ...found, field: fieldPlace(result.operationId, found.field) });
  const first = routeError ? validationIssue(routeError) : null;
  const issue = first ? located(first) : null;
  const issues = routeError ? validationIssues(routeError).map(located) : [];
  // The route's own message points at its `details.issues`; an agent reads them as `error.issues`.
  const pointed = message.replace("; see details.issues)", issues.length > 1 ? "; see error.issues)" : ")");
  return buildAgentToolError({
    code,
    status: result.status,
    message: issue && /^invalid|validation|items need attention/i.test(pointed) ? `${pointed.replace(/attention\.$/, "attention")}: ${issue.message}` : pointed,
    issues,
    operationId: result.operationId,
    requestId: result.requestId,
    details: routeError?.details,
    field: issue?.field ?? null,
    stateRefusal: routeError !== null && issue === null && code !== "validation_error",
    retryAfterMs: result.retryAfterMs,
    runnable,
  });
}

export function errorFromUnknown(error: unknown, operationId?: string): AgentToolError {
  if (error instanceof AgentDispatchError) return errorFromDispatch(error, operationId);
  if (error instanceof Error && error.message.startsWith("Reference ")) {
    return buildAgentToolError({ code: "invalid_step_reference", status: 400, message: error.message, operationId });
  }
  return buildAgentToolError({ code: "agent_tool_failed", status: 500, message: "Agent tool execution failed", operationId });
}

export function agentErrorResult(error: AgentToolError, extra: Record<string, unknown> = {}) {
  const value = { ok: false as const, error, ...extra };
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}
