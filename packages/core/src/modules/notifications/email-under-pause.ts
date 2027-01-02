// src/modules/notifications/email-under-pause.ts
// The emails no outbox row stands for: codes and password links, and what an
// app sends. They keep to the pause of the sender they go through and set it,
// as an outbox message does (notifications.service.ts), so a sender that
// stops stands in the dashboard at once, whoever met it first.
//
// Nobody can wait for a code, and without one an owner may not even reach the
// settings that would mend the sender. So when the chosen sender surely cannot
// send (its key, its rights, its limit, unreachable, an account that writes
// only to proved addresses), a code goes through the deployment's own sender,
// where it brings one. Every other email waits for the one the merchant chose
// (integrations/email/index.ts).

import type { Database } from "@scalius/database/client";
import { messageRowOf, type MessagePurpose } from "@scalius/shared/message-purposes";
import { ProviderError } from "@scalius/shared/plugins/providers";
import { EMAIL_NOT_SET_UP, sendChosen, sendEmail, sendIncluded, type EmailRuntimeContext, type SendEmailOptions, type SentEmail } from "../../integrations/email";
import { EmailFailure } from "../../integrations/email/message";
import { mayHaveGone, sendFailureOf, SENDER_NOT_SET_UP } from "../../integrations/provider-port";
import {
    blockDetailsOf,
    blockOpensAt,
    EMAIL_PAUSE,
    getNotificationProviderBlock,
    markNotificationProviderBlocked,
    notificationProviderPause,
    resumeNotificationProvider,
} from "./notification-provider-health";
import { sendChannelBlockedNotice } from "./system-notices";

/** A message nobody was asked to take: its sender is paused. */
export class SenderPaused extends ProviderError {
    /** `opensAt`: when the next message may try (epoch seconds). */
    constructor(reason: string, readonly opensAt: number) {
        super("declined", `provider_blocked_until_settings_save: ${reason}`, { code: "provider_blocked_until_settings_save" });
    }
}

const pauseOf = (purpose: MessagePurpose) => ({ channel: "email" as const, provider: EMAIL_PAUSE[messageRowOf(purpose)] });
type Pause = ReturnType<typeof pauseOf>;

async function obey(db: Database, pause: Pause): Promise<void> {
    const block = await notificationProviderPause(db, pause);
    // Nobody is chosen: asking again costs nothing, and says so.
    if (block && block.reason !== EMAIL_NOT_SET_UP) throw new SenderPaused(block.reason, blockOpensAt(block));
}

/** The sender refused the store's own account: its other messages wait, and staff are told. Best effort. */
async function pauseFor(db: Database, env: EmailRuntimeContext["env"], pause: Pause, failure: ProviderError): Promise<void> {
    try {
        await markNotificationProviderBlocked(db, { ...pause, reason: failure.message, ...blockDetailsOf(failure) });
        await sendChannelBlockedNotice(db, env as unknown as Env, pause);
    } catch (error) {
        console.error(`[Email] The ${pause.provider} pause was not kept:`, error instanceof Error ? error.name : "error");
    }
}

/** Best effort: a later trial ends it otherwise. */
const resume = (db: Database, pause: Pause) => resumeNotificationProvider(db, pause).catch((error: unknown) => {
    console.error(`[Email] The ${pause.provider} pause was not ended:`, error instanceof Error ? error.name : "error");
});

/** `askAlways`: the few a person of the store waits for ask a paused sender too, which may have been mended a moment ago. */
interface Asking { askAlways?: boolean }

/** Sends an email that has no outbox row; throws what `sendEmail` throws, or `SenderPaused`. */
export async function sendEmailUnderPause(
    db: Database,
    message: Parameters<typeof sendEmail>[0],
    context: Omit<EmailRuntimeContext, "db">,
    { askAlways = false }: Asking = {},
): Promise<SentEmail> {
    const pause = pauseOf(message.purpose);
    if (!askAlways) await obey(db, pause);
    try {
        const sent = await sendEmail(message, { ...context, db });
        await resume(db, pause);
        return sent;
    } catch (error: unknown) {
        const failure = sendFailureOf(error);
        // Nobody set up is no news to the person who waits for it: the answer says so.
        if (failure.category === "misconfigured" && !(askAlways && failure.code === SENDER_NOT_SET_UP)) await pauseFor(db, context.env, pause, failure);
        throw failure;
    }
}

/** A code through the chosen sender. A used-up limit is asked all the same, for a service may keep room for codes; one it takes says nothing about the messages that wait. */
async function throughChosen(db: Database, code: SendEmailOptions & { purpose: "code" }, context: EmailRuntimeContext, askAlways: boolean): Promise<SentEmail> {
    const pause = pauseOf("code");
    if ((await getNotificationProviderBlock(db, pause))?.problem === "limit") return sendChosen(code, context);
    if (!askAlways) await obey(db, pause);
    const sent = await sendChosen(code, context);
    await resume(db, pause);
    return sent;
}

/** Nothing of the message is wrong, and it did not go: another sender may take it. */
const anotherMayTake = (failure: ProviderError): boolean =>
    !mayHaveGone(failure) && (failure.category !== "declined" || failure instanceof SenderPaused || (failure instanceof EmailFailure && failure.problem === "trial"));

/** Sends a sign-in code or a password link; throws why the chosen sender did not take it when nobody did. */
export async function sendCodeEmail(
    db: Database,
    message: Omit<SendEmailOptions, "purpose">,
    context: Omit<EmailRuntimeContext, "db">,
    { askAlways = false }: Asking = {},
): Promise<SentEmail> {
    // With a key a service that dedupes can be asked again after a lost answer, so that counts as one it did not take:
    // a code that comes twice is better than none.
    const code = { ...message, purpose: "code" as const, idempotencyKey: message.idempotencyKey ?? crypto.randomUUID() };
    const runtime = { ...context, db };
    try {
        return await throughChosen(db, code, runtime, askAlways);
    } catch (error: unknown) {
        const failure = sendFailureOf(error);
        if (failure.category === "misconfigured" && failure.code !== SENDER_NOT_SET_UP) await pauseFor(db, context.env, pauseOf("code"), failure);
        if (!anotherMayTake(failure)) throw failure;
        const sent = await sendIncluded(code, runtime).catch((second: unknown) => {
            const other = sendFailureOf(second);
            // It may have gone after all: whoever waits is told to look.
            if (mayHaveGone(other)) throw other;
            console.warn(`[Email] The deployment's own sender did not take the code either: ${other.code}`);
            return null;
        });
        if (!sent) throw failure;
        return sent;
    }
}
