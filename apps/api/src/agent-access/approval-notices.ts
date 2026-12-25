// Tells an owner that a change an AI connection asked for waits for them. Only
// they can approve it, and a request ends 30 minutes after it was made, so an
// owner without a dashboard open would never have known.
//
// Their own devices ring at once, unless they were already told of a request
// that still waits; when they answer that one, they ring for what came in
// meanwhile. The every-minute tick tells what that did not reach (no device
// took the push: an email), at most once in five minutes. A `system_kv` row an
// owner names the requests the last notice covered.
import type { Database } from "@scalius/database/client";
import { agentBrowserHandoffs, systemKv } from "@scalius/database/schema";
import { sendAgentApprovalWaitingNotice } from "@scalius/core/modules/notifications";
import { and, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import { backgroundAppProviders } from "../plugins/providers/app-providers";
import { APPROVAL_VOCABULARY_EN } from "../text-data/approval-vocabulary";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { logOpsEvent } from "../utils/ops-log";
import { APPROVAL_PENDING_SECONDS, grantStillAnswerable, isApproval, listPendingAgentApprovals } from "./approvals";

/** The tick leaves an owner at the dashboard this long to answer. */
const TICK_AFTER_SECONDS = 20;
/** The tick tells an owner at most once in this long. */
const TICK_GAP_SECONDS = 5 * 60;
const NOTICE_KEY_PREFIX = "agent-approval-notice:";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Requests that wait, that no notice covers, whose owner was told nothing in the last five minutes. */
function dueForTick(now: number): SQL {
  return and(
    eq(agentBrowserHandoffs.status, "active"),
    gt(agentBrowserHandoffs.expiresAt, new Date(now * 1000)),
    lte(agentBrowserHandoffs.createdAt, new Date((now - TICK_AFTER_SECONDS) * 1000)),
    isApproval,
    grantStillAnswerable(agentBrowserHandoffs.ownerUserId),
    sql`NOT EXISTS (SELECT 1 FROM ${systemKv} WHERE ${systemKv.key} = ${NOTICE_KEY_PREFIX} || ${agentBrowserHandoffs.ownerUserId}
      AND (instr(${systemKv.value}, ${agentBrowserHandoffs.id}) > 0 OR ${systemKv.expiresAt} > ${now + APPROVAL_PENDING_SECONDS - TICK_GAP_SECONDS}))`,
  )!;
}

/** Whether the tick owes any owner a notice (scheduled/due-work.ts). */
export function agentApprovalNoticeDueProbes(db: Database) {
  return [db.select({ id: agentBrowserHandoffs.id }).from(agentBrowserHandoffs).where(dueForTick(nowSeconds())).limit(1)];
}

/**
 * Tells the owner who waited longest, once, by push or else by email; the next
 * one a minute later. A failed notice is not repeated for the same requests.
 */
export async function sendDueAgentApprovalNotices(db: Database, env: Env, ctx: ExecutionContext): Promise<{ sent: number }> {
  const [due] = await db.select({ ownerUserId: agentBrowserHandoffs.ownerUserId }).from(agentBrowserHandoffs)
    .where(dueForTick(nowSeconds())).orderBy(agentBrowserHandoffs.createdAt).limit(1);
  return { sent: due && await tellOwner(db, env, due.ownerUserId, ctx) ? 1 : 0 };
}

/** Rings the owner's devices for requests they were not told of, unless one they were told of still waits. */
export async function ringOwner(db: Database, env: Env, ownerUserId: string): Promise<void> {
  await tellOwner(db, env, ownerUserId, null);
}

/** With the tick's execution context an email may follow; a ring (null) is push only. */
async function tellOwner(db: Database, env: Env, ownerUserId: string, tick: ExecutionContext | null): Promise<boolean> {
  const key = `${NOTICE_KEY_PREFIX}${ownerUserId}`;
  const last = await db.select({ value: systemKv.value, expiresAt: systemKv.expiresAt }).from(systemKv).where(eq(systemKv.key, key)).get();
  // As the dashboard lists them: a revoked connection's requests are not there.
  const waiting = await listPendingAgentApprovals(db, env, ownerUserId);
  const told = waiting.filter(({ approvalId }) => last?.value.includes(approvalId));
  if (waiting.length === told.length || (!tick && told.length > 0)) return false;
  // Whoever changes the row from what was read tells the owner: two at once tell them once.
  const claim = { key, value: waiting.map(({ approvalId }) => approvalId).join(","), expiresAt: nowSeconds() + APPROVAL_PENDING_SECONDS };
  const claimed = await db.insert(systemKv).values(claim).onConflictDoUpdate({
    target: systemKv.key,
    set: { value: claim.value, expiresAt: claim.expiresAt },
    setWhere: last ? eq(systemKv.value, last.value) : sql`1 = 0`,
  }).returning({ key: systemKv.key });
  if (claimed.length === 0) return false;

  const connections = new Set(waiting.map(({ requester }) => requester?.client ?? requester?.name ?? null));
  const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  const channel = await sendAgentApprovalWaitingNotice(db, env, {
    ownerUserId,
    connection: connections.size === 1 ? [...connections][0]! : null,
    wants: waiting.length === 1 ? APPROVAL_VOCABULARY_EN.actions[waiting[0]!.operationIds[0] ?? ""] ?? null : null,
    count: waiting.length,
    path: waiting.length === 1 ? `/admin/settings/agent-access/approve/${waiting[0]!.approvalId}` : "/admin/settings/integrations?part=aiApps",
  }, tick ? { encryptionKey, appProviders: backgroundAppProviders(env, db, tick, encryptionKey) } : { pushOnly: true }).catch((error: unknown) => {
    console.warn("[agent-access] Approval notice failed:", error instanceof Error ? error.name : "unknown");
    return null;
  });
  // Nobody heard the ring: the tick tells them by email.
  if (!tick && !channel) {
    const mine = and(eq(systemKv.key, key), eq(systemKv.value, claim.value));
    if (last) await db.update(systemKv).set(last).where(mine);
    else await db.delete(systemKv).where(mine);
  }
  logOpsEvent("info", "agent_access.approval_notice", { by: tick ? "tick" : "ring", waiting: waiting.length, channel: channel ?? "none" });
  return channel !== null;
}
