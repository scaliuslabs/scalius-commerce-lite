// The one confirmation gate every agent request to a dashboard operation
// passes (decision D2): MCP's in-process dispatch and the direct REST lane
// (a PAT or CLI credential calling /api/v1/admin/... itself) both reach the
// admin boundary, which calls this before the route runs.
//
// A destructive, financial or security operation (or one the registry marks
// `confirmation: "required"`), under a grant whose confirm policy is on,
// runs only when:
//   - the dispatcher already settled it (MCP redeemed the owner's dashboard
//     approval, or a client dialog approved it), or
//   - it is a native dry run (`dryRun: true`, which writes nothing), or
//   - on the REST lane, the request carries a `Scalius-Approval` header naming
//     an approval the grant's owner gave in the dashboard for exactly this
//     grant, operation and request: its parsed input plus the raw query
//     string, Content-Type and body bytes, so a retry that parses alike but
//     differs runs nothing (one use; audit R2 F3, N2).
// Otherwise nothing runs: the answer is 428 `confirmation_required` with the
// summary and an approval link for the owner. The agent never receives
// anything it could redeem by itself.
//
// A request the route itself would refuse (its path, query, headers, content
// type or body schema, or a body property the operation does not declare) is
// refused first, with the route's own answer, and nobody is asked (black-box
// M7); so is one the operation's prepare refuses against the stored record
// (prepare.ts). An approval is only ever given for a request that would run,
// and the replay, which must carry the same bytes, passes the same checks.
import { detachedExecutionContext } from "../utils/execution-context";
import type { Context } from "hono";
import { AppError } from "@scalius/core/errors";
import { getDb } from "@scalius/database/client";
import { sha256Hex } from "@scalius/shared/hash";
import type { AgentOperationPolicy } from "../openapi/agent-operation-manifest";
import type { OperationDispatchClearance } from "./dispatch-context";
import type { ValidatedRequest } from "./route-validation";
import { AgentDispatchError, type AgentOperationInput } from "./dispatch-error";
import type { AgentPrincipal } from "./types";

/** The request's execution context, or a stand-in where the runtime gives none (tests). */
function executionContextOf(c: Context): ExecutionContext {
  try {
    return c.executionCtx as unknown as ExecutionContext;
  } catch {
    return detachedExecutionContext();
  }
}

function pathParams(template: string, pathname: string): Record<string, string> {
  const templateSegments = template.split("/").filter(Boolean);
  const pathSegments = pathname.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  templateSegments.forEach((segment, index) => {
    const name = /^\{([^}]+)\}$/.exec(segment)?.[1];
    if (name && pathSegments[index] !== undefined) params[name] = decodeURIComponent(pathSegments[index]!);
  });
  return params;
}

/**
 * Every content type a route's JSON validator parses (`application/json` and
 * any `application/<x>+json`, as Hono and @hono/zod-openapi match it).
 */
const JSON_CONTENT_TYPE = /^application\/([a-z0-9!#$&^_.+-]+\+)?json\s*(;|$)/i;

interface RequestFacts {
  /** What the owner reads: path, query and the parsed JSON body. */
  input: AgentOperationInput;
  /** What runs, byte for byte: the raw query string, the content type and the body's SHA-256. */
  raw: { search: string; contentType: string; bodySha256: string | null; bodyBytes: number };
  /** The same request, for the route's own validators (route-validation.ts). */
  request: ValidatedRequest;
}

/**
 * The request an approval binds (security audit N2): the parsed input the
 * owner is shown, plus the raw query string and the exact body bytes,
 * whatever the Content-Type, so the request that runs after approval is the
 * one that was approved, not one that only parses alike.
 */
async function requestFacts(c: Context, operation: AgentOperationPolicy, pathname: string): Promise<RequestFacts> {
  const url = new URL(c.req.url);
  const query = Object.fromEntries(url.searchParams.entries());
  const contentType = (c.req.header("Content-Type") ?? "").trim().toLowerCase();
  let body: unknown;
  let bodySha256: string | null = null;
  let bodyBytes = 0;
  let buffer: ArrayBuffer | null = null;
  if (c.req.raw.body !== null) {
    buffer = await c.req.raw.clone().arrayBuffer();
    const bytes = new Uint8Array(buffer);
    bodyBytes = bytes.byteLength;
    if (bytes.byteLength > 0) {
      bodySha256 = await sha256Hex(buffer);
      if (JSON_CONTENT_TYPE.test(contentType)) {
        try {
          body = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          body = undefined;
        }
      }
    }
  }
  return {
    input: {
      path: pathParams(operation.pathTemplate, pathname),
      ...(Object.keys(query).length > 0 ? { query } : {}),
      ...(body !== undefined ? { body } : {}),
    } as AgentOperationInput,
    raw: { search: url.search, contentType, bodySha256, bodyBytes },
    request: {
      url: new URL(`${pathname}${url.search}`, url.origin).href,
      method: c.req.method,
      headers: new Headers(c.req.raw.headers),
      body: buffer,
      json: body,
    },
  };
}

/**
 * The route's own refusal of this request (its validation error, or 415 for
 * a content type it does not take), or null when the route would accept it.
 * The MCP lane asks through a validate-only dispatch, which the admin
 * boundary answers with this before any approval is requested.
 */
export async function agentRequestValidationRefusal(
  c: Context,
  operation: AgentOperationPolicy,
  pathname: string,
): Promise<Response | null> {
  const { input, request } = await requestFacts(c, operation, pathname);
  const { routeValidationRefusal } = await import("./route-validation");
  return await routeValidationRefusal(c, operation, request) ?? await preparedRefusal(c, operation, input, request);
}

/**
 * The operation's own business refusal of this request (prepare.ts), as the
 * route would answer it, or null when it would go on: a rule the stored
 * record already breaks is refused before anyone is asked.
 */
async function preparedRefusal(
  c: Context,
  operation: AgentOperationPolicy,
  input: AgentOperationInput,
  request: ValidatedRequest,
): Promise<Response | null> {
  const { prepareAgentOperation } = await import("./prepare");
  try {
    await prepareAgentOperation(c, getDb(c.env as Env), operation, input, request.headers);
    return null;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const { errorResponseFromError } = await import("../utils/api-response");
    const { body, status } = errorResponseFromError(error);
    return c.json(body, status);
  }
}

/**
 * A native dry run, read where the route reads it: the JSON body's `dryRun`
 * for a request with a body, the query only for a bodyless method (the
 * dispatcher's `withNativeDryRun` sends it the same way). A `?dryRun=true`
 * on a POST would preview here and run for real in the route.
 */
function isNativeDryRun(operation: AgentOperationPolicy, method: string, input: AgentOperationInput): boolean {
  if (operation.dryRun !== "native") return false;
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD" || verb === "DELETE") {
    return (input.query as Record<string, unknown> | undefined)?.dryRun === "true";
  }
  const body = input.body;
  return typeof body === "object" && body !== null && !Array.isArray(body) && (body as Record<string, unknown>).dryRun === true;
}

/** Hands the route the settled request: what runs is what the owner read, whatever its names mean by then. */
function runSettled(c: Context, input: AgentOperationInput): void {
  const headers = new Headers(c.req.raw.headers);
  headers.delete("Content-Length");
  c.req.raw = new Request(c.req.raw.url, { method: c.req.raw.method, headers, body: JSON.stringify(input.body), signal: c.req.raw.signal });
  c.req.bodyCache = {};
}

/**
 * Refuses a confirmation-gated agent request that nobody approved. `clearance`
 * is the in-process dispatcher's (MCP); null on the direct REST lane. Returns
 * the route's own refusal when the request would not pass its validation
 * (nothing is asked, redeemed or run); null lets the request through.
 */
export async function enforceAgentConfirmation(
  c: Context,
  principal: AgentPrincipal,
  operation: AgentOperationPolicy,
  pathname: string,
  clearance: OperationDispatchClearance | null,
): Promise<Response | null> {
  const confirm = await import("./mcp/confirm");
  if (clearance?.confirmed) return null;
  if (operation.risk === "read" && !confirm.isConfirmGated(operation)) return null;
  if (clearance?.dryRun && operation.dryRun === "native") return null;
  const env = c.env as Env;
  const { input, raw, request } = await requestFacts(c, operation, pathname);
  // What this request reaches outside the shop, by the values it sends: a value an earlier step gave it is known only here.
  const { outsideReach } = await import("./outside");
  const outside = await outsideReach(operation, input, principal, env, executionContextOf(c));
  if (!outside && !confirm.isConfirmGated(operation) && operation.impact !== "money_fields") return null;
  const { changeMark, runMark } = await import("./change-mark");
  /** The request as its mark reads it: with the retry key its header carries. */
  const keyed = (sent: AgentOperationInput): AgentOperationInput => ({ ...sent, idempotencyKey: c.req.header("Idempotency-Key") });
  // The dispatcher marks its own runs; this lane's is marked here, also when its grant needs no approval.
  if (!clearance && !isNativeDryRun(operation, c.req.method, input)) c.set("agentChange", await runMark(operation, keyed(input)));
  // A grant's policy may waive an approval, never a security one.
  if (confirm.confirmPolicyWaives(await confirm.readAgentConfirmPolicy(env, principal), [{ operation, outside }])) return null;
  // A write that sets money in only some fields waits only when this request changes one.
  let changedMoneyFields: string[] = [];
  const storedMoney: Record<string, unknown> = {};
  if (operation.impact === "money_fields") {
    const moneyChange = await import("./money-change");
    // The in-process dispatcher read the stored values already; a direct request is checked here.
    changedMoneyFields = clearance
      ? [...(clearance.moneyFieldsChanged ?? moneyChange.presentMoneyFields(operation, input))]
      : await moneyChange.changedMoneyFields(operation, input, principal, env, executionContextOf(c), storedMoney);
    if (!confirm.isStepGated({ operation, changedMoneyFields, outside })) return null;
  }
  // Validate first: a request the route refuses is refused before anyone is asked.
  const { routeValidationRefusal } = await import("./route-validation");
  const refusal = await routeValidationRefusal(c, operation, request) ?? await preparedRefusal(c, operation, input, request);
  if (refusal) return refusal;
  if (clearance) {
    // The dispatcher sent a gated write it did not settle: refuse, never guess.
    throw new AppError(428, "confirmation_required", outside
      ? "This change names an address or a contact outside the shop, from an earlier step. Nothing ran: read that result first, then send this change alone with the value itself, so the owner can read it."
      : "This change needs the merchant's approval before it runs.");
  }
  if (isNativeDryRun(operation, c.req.method, input)) return null;
  const filtered = confirm.filterSelectionOf(input);
  if (filtered) {
    const refusal = confirm.filterSelectionRefusal(operation.operationId, filtered);
    throw new AppError(refusal.status, refusal.code, refusal.message);
  }

  const [approvals, { settleLateNames }] = await Promise.all([import("./approvals"), import("./late-names")]);
  const db = getDb(env);
  // What the request names by a code, "all" or "the balance" is settled first: the owner reads, and the route runs, what it means now.
  const settled = await settleLateNames(db, operation.operationId, input);
  // The words of the request as it was sent: what it is settled to is shown, and compared, beside them.
  const binding = await sha256Hex(JSON.stringify([
    await confirm.confirmBinding([{ operation, input }]),
    raw.search,
    raw.contentType,
    raw.bodySha256,
  ]));
  const approvalId = c.req.header(approvals.APPROVAL_HEADER)?.trim();
  /** The approval's own refusal, as it says it; a fault is not one. */
  const approvalRefusal = (error: unknown) => error instanceof AgentDispatchError ? new AppError(error.status, error.code, error.message) : error;
  // An approval used up says so before its order is priced again: the price may have moved since that order was placed.
  if (approvalId) await approvals.peekAgentApproval(db, env, principal, approvalId, binding).catch((error: unknown) => { throw approvalRefusal(error); });
  // An order says what it comes to now, and is held to it.
  const { approvedOrderAnswers, priceOrder } = await import("./order-price");
  let priced: Awaited<ReturnType<typeof priceOrder>>;
  try {
    priced = await priceOrder(operation, settled.input, principal, env, executionContextOf(c));
  } catch (error) {
    if (error instanceof AgentDispatchError) throw new AppError(error.status, error.code, error.message);
    throw error;
  }
  const refused = priced && "refused" in priced ? priced.refused : null;
  if (refused && !(approvalId && approvedOrderAnswers(operation, refused.status))) return c.json(refused.data as object, refused.status as 400);
  const order = priced && "price" in priced ? priced : null;
  const runs = order?.input ?? settled.input;
  const steps = [{
    operation, input: runs, changedMoneyFields, outside,
    ...(runs === input ? {} : { asked: input }),
    ...(order ? { orderPrice: order.price } : {}),
    ...(settled.rows ? { lateRows: settled.rows } : {}),
    ...(settled.covers ? { lateCovers: settled.covers } : {}),
    ...(Object.keys(storedMoney).length > 0 ? { storedMoney } : {}),
  }];
  const reason = confirm.approvalReason(principal, steps);
  const changes = [await changeMark(operation, keyed(runs))];
  // A body the dashboard cannot show is still bound; the owner is told it is there.
  const [{ confirmSummaryRows, noteRow }, { summaryCurrencies }] = await Promise.all([
    import("./mcp/confirm-summary"),
    import("./summary-currencies"),
  ]);
  const rows = confirmSummaryRows(steps, await summaryCurrencies(env, steps));
  if (raw.bodySha256 && input.body === undefined) {
    rows.push(noteRow(operation.operationId, "body_not_shown", null, raw.bodyBytes));
  }
  let outdated = false;
  if (approvalId) {
    try {
      await approvals.redeemAgentApproval(db, env, principal, approvalId, binding, refused ? null : rows, changes);
      // Only the grant's owner approves (approvals.ts decideAgentApproval): the write names them as approver.
      c.set("agentApproval", { approvalId, approvedBy: principal.ownerUserId });
      c.set("agentChange", await runMark(operation, keyed(runs)));
      if (runs !== input) runSettled(c, runs);
      return null;
    } catch (error) {
      if (error instanceof approvals.AgentApprovalPendingError) {
        throw new AppError(428, "confirmation_required", error.message, {
          confirmation: { ...error.confirmation, ...reason, header: approvals.APPROVAL_HEADER },
        });
      }
      outdated = error instanceof approvals.AgentApprovalOutdatedError;
      if (!outdated) throw approvalRefusal(error);
    }
  }
  let link: Awaited<ReturnType<typeof approvals.requestAgentApproval>>;
  try {
    link = await approvals.requestAgentApproval(db, env, principal, {
      binding,
      rows,
      operationIds: [operation.operationId],
      changes,
    }, executionContextOf(c));
  } catch (error) {
    if (error instanceof AgentDispatchError) throw new AppError(error.status, error.code, error.message);
    throw error;
  }
  throw new AppError(
    428,
    "confirmation_required",
    `${outdated ? `${new approvals.AgentApprovalOutdatedError().message} ` : ""}This change needs the merchant's approval. Ask them to open confirmation.approvalUrl and approve it, then repeat the same request with the ${approvals.APPROVAL_HEADER} header set to confirmation.approvalId.`,
    { confirmation: { ...link, ...reason, header: approvals.APPROVAL_HEADER } },
  );
}
