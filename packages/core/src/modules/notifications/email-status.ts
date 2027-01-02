// src/modules/notifications/email-status.ts
// How the two choices of email sender stand, for the settings page and the
// dashboard's home: put together from the settings, the pause of each and what
// a test showed. Nobody is asked here.

import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { MESSAGE_ROWS, type MessageRowId } from "@scalius/shared/message-purposes";
import type { AppWords } from "@scalius/shared/plugins/reader-text";
import { isReady } from "@scalius/shared/readiness";
import { EMAIL_NOT_SET_UP, getEmailProviderReadiness, getEmailRuntimeSettings, readEmailProofs, type BuiltInEmailProviderId, type EmailRuntimeContext } from "../../integrations/email";
import { EMAIL_PROBLEMS } from "../../integrations/email/message";
import { SAVED_KEY_UNREADABLE } from "../../integrations/provider-port";
import { EMAIL_PAUSE, listNotificationProviderBlocks, providerBlockSql, type NotificationProviderBlock } from "./notification-provider-health";

/** What is in a sender's way: its own refusal, a saved key that no longer opens, or an app's trouble. */
export const EMAIL_ROW_PROBLEMS = [...EMAIL_PROBLEMS, "unreadable", "app"] as const;
type EmailRowProblem = (typeof EMAIL_ROW_PROBLEMS)[number];

/** `off`: nobody is chosen; `incomplete`: the one chosen lacks a key or an address; `problem`: it refused, and its messages wait; `untested`; `ready`: a test was taken. */
export const EMAIL_ROW_STATES = ["off", "incomplete", "problem", "untested", "ready"] as const;

export interface EmailRowStatus {
    state: (typeof EMAIL_ROW_STATES)[number];
    /** The address it writes from; "" without one. */
    from: string;
    problem: EmailRowProblem | null;
    /** When it takes messages again (epoch seconds), where it said so. */
    until: number | null;
    line: AppWords | null;
    /** The account writes only to addresses it has proved; null where nobody knows. */
    trial: boolean | null;
    testedAt: number | null;
}

/** The problem a pause stands for; null for one that only says that nobody is set up. */
function problemOf(block: NotificationProviderBlock | undefined): EmailRowProblem | null {
    if (!block || block.reason === EMAIL_NOT_SET_UP) return null;
    return block.problem ?? (block.reason === SAVED_KEY_UNREADABLE ? "unreadable" : "app");
}

export async function readEmailStatus(db: Database, context: Omit<EmailRuntimeContext, "db">): Promise<Record<MessageRowId, EmailRowStatus>> {
    const settings = await getEmailRuntimeSettings({ ...context, db });
    const [proofs, blocks] = await Promise.all([readEmailProofs(db, settings), listNotificationProviderBlocks(db)]);
    const rows = await Promise.all(MESSAGE_ROWS.map(async (row): Promise<[MessageRowId, EmailRowStatus]> => {
        const { provider, from } = settings[row];
        const block = blocks.find(({ channel, provider: name }) => channel === "email" && name === EMAIL_PAUSE[row]);
        const nobody = !provider && (row === "marketing" || !(settings.included || settings.localMailpitUrl));
        const unreadable = Boolean(settings.unreadableKeys?.[provider as BuiltInEmailProviderId]);
        const problem = nobody ? null : unreadable ? "unreadable" : problemOf(block);
        const complete = !nobody && isReady(await getEmailProviderReadiness({ ...context, settings }, row));
        const { testedAt, trial } = proofs[row];
        return [row, {
            state: nobody ? "off" : problem ? "problem" : !complete ? "incomplete" : testedAt ? "ready" : "untested",
            from,
            problem,
            until: problem ? block?.until ?? null : null,
            line: problem ? block?.line ?? null : null,
            trial,
            testedAt,
        }];
    }));
    return Object.fromEntries(rows) as Record<MessageRowId, EmailRowStatus>;
}

/** The choice of sender whose messages wait because it refused them, or for marketing that nobody made; the store's own email first. One value for a statement that reads more. */
export function stoppedEmailRowSql(): SQL<MessageRowId | null> {
    const store = providerBlockSql({ channel: "email", provider: EMAIL_PAUSE.store });
    const marketing = providerBlockSql({ channel: "email", provider: EMAIL_PAUSE.marketing });
    return sql`CASE WHEN instr(${store}, ${EMAIL_NOT_SET_UP}) = 0 THEN 'store' WHEN ${marketing} IS NOT NULL THEN 'marketing' END`;
}
