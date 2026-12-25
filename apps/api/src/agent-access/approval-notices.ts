// Tells an owner that an AI connection's change waits for their approval when
// they did not answer it at once (the every-minute tick runs this only when a
// request is due, scheduled-maintenance.ts). Only the owner can approve, and a
// request ends 30 minutes after it was made, so an owner without a dashboard
// open would never have known.
//
// One notice covers every request made before it: it opens the request, or
// the list when several wait. The last notice is a `system_kv` row an owner,
// so a burst of requests is one notice, and a request made after a notice
// gets the next one five minutes later if it still waits.
import type { Database } from "@scalius/database/client";
import { agentBrowserHandoffs, systemKv } from "@scalius/database/schema";
import { sendAgentApprovalWaitingNotice } from "@scalius/core/modules/notifications";
import { and, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import { detachedAppProviders } from "../plugins/providers/app-providers";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { logOpsEvent } from "../utils/ops-log";
import { APPROVAL_PENDING_SECONDS, isApproval, listPendingAgentApprovals } from "./approvals";

/** An owner at the dashboard answers within this; nothing is sent. */
export const APPROVAL_NOTICE_AFTER_SECONDS = 20;
/** At most one notice an owner in this long. */
export const APPROVAL_NOTICE_GAP_SECONDS = 5 * 60;
/** Owners one tick tells; the rest wait a minute. */
const OWNERS_PER_TICK = 10;
const NOTICE_KEY_PREFIX = "agent-approval-notice:";

/**
 * Pending requests no notice covers yet. The owner's row lives as long as a
 * request can wait, so its expiry says when the notice was: `expires_at` less
 * that time.
 */
function awaitingNotice(now: number): SQL {
  return and(
    eq(agentBrowserHandoffs.status, "active"),
    gt(agentBrowserHandoffs.expiresAt, new Date(now * 1000)),
    lte(agentBrowserHandoffs.createdAt, new Date((now - APPROVAL_NOTICE_AFTER_SECONDS) * 1000)),
    isApproval,
    sql`NOT EXISTS (SELECT 1 FROM ${systemKv} WHERE ${systemKv.key} = ${NOTICE_KEY_PREFIX} || ${agentBrowserHandoffs.ownerUserId}
      AND (${systemKv.expiresAt} - ${sql.raw(String(APPROVAL_PENDING_SECONDS))} >= ${agentBrowserHandoffs.createdAt}
        OR ${systemKv.expiresAt} > ${now + APPROVAL_PENDING_SECONDS - APPROVAL_NOTICE_GAP_SECONDS}))`,
  )!;
}

/** Whether any owner is due a notice (scheduled/due-work.ts). */
export function agentApprovalNoticeDueProbes(db: Database) {
  return [db.select({ id: agentBrowserHandoffs.id }).from(agentBrowserHandoffs)
    .where(awaitingNotice(Math.floor(Date.now() / 1000))).limit(1)];
}

/** Takes the owner's one notice of this moment; false when another tick took it. */
async function claimNotice(db: Database, ownerUserId: string, now: number): Promise<boolean> {
  const rows = await db.insert(systemKv)
    .values({ key: `${NOTICE_KEY_PREFIX}${ownerUserId}`, value: "sent", expiresAt: now + APPROVAL_PENDING_SECONDS })
    .onConflictDoUpdate({
      target: systemKv.key,
      set: { expiresAt: sql`excluded.expires_at` },
      setWhere: lte(systemKv.expiresAt, now + APPROVAL_PENDING_SECONDS - APPROVAL_NOTICE_GAP_SECONDS),
    })
    .returning({ key: systemKv.key });
  return rows.length === 1;
}

/** Sends each due owner one notice. A failed send is not repeated for the same requests. */
export async function sendDueAgentApprovalNotices(db: Database, env: Env): Promise<{ sent: number }> {
  const now = Math.floor(Date.now() / 1000);
  const owners = await db.selectDistinct({ id: agentBrowserHandoffs.ownerUserId }).from(agentBrowserHandoffs)
    .where(awaitingNotice(now)).limit(OWNERS_PER_TICK);
  const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  let sent = 0;
  for (const owner of owners) {
    if (!(await claimNotice(db, owner.id, now))) continue;
    // Read as the dashboard lists them: a revoked connection's requests are not there.
    const waiting = await listPendingAgentApprovals(db, env, owner.id);
    if (waiting.length === 0) continue;
    const connections = new Set(waiting.map(({ requester }) => requester?.client ?? requester?.name ?? null));
    const channel = await sendAgentApprovalWaitingNotice(db, env, {
      ownerUserId: owner.id,
      connection: connections.size === 1 ? [...connections][0]! : null,
      count: waiting.length,
      path: waiting.length === 1 ? `/admin/settings/agent-access/approve/${waiting[0]!.approvalId}` : "/admin/settings/integrations?part=aiApps",
    }, { encryptionKey, appProviders: detachedAppProviders(env, db, encryptionKey) }).catch((error: unknown) => {
      console.warn("[agent-access] Approval notice failed:", error instanceof Error ? error.name : "unknown");
      return null;
    });
    if (channel) sent += 1;
    logOpsEvent("info", "agent_access.approval_notice", { waiting: waiting.length, channel: channel ?? "none" });
  }
  return { sent };
}
