import type { Database } from "@scalius/database/client";
import { safeBatch } from "@scalius/database/client";
import { settings } from "@scalius/database/schema";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { MessageRowId } from "@scalius/shared/message-purposes";
import type { ProviderError } from "@scalius/shared/plugins/providers";
import type { AppWords } from "@scalius/shared/plugins/reader-text";
import { EMAIL_PROBLEMS, EmailFailure, isSenderLine, type EmailProblem } from "../../integrations/email/message";
import { startsWithText } from "../../utils/text-match";
import { forgetScopedRead, readOnce } from "../../settings-store";

export type NotificationProviderHealthChannel = "email" | "sms" | "whatsapp" | "push";

export interface NotificationProviderBlock {
    channel: NotificationProviderHealthChannel;
    provider: string;
    reason: string;
    /** When it was set, or last given a trial send (epoch seconds). */
    blockedAt: number;
    /** When staff were told of it; absent until then. */
    noticedAt?: number;
    /** What an email sender said: what is wrong, when it takes messages again (epoch seconds), and its line for the merchant. */
    problem?: EmailProblem;
    until?: number;
    line?: AppWords;
}

/** What a pause of each choice of email sender is kept under: marketing stops no order message, and the other way round. */
export const EMAIL_PAUSE = { store: "email", marketing: "marketing" } as const satisfies Record<MessageRowId, string>;

type BlockDetails = Pick<NotificationProviderBlock, "problem" | "until" | "line">;

/** What a block keeps of the failure that set it. */
export const blockDetailsOf = (failure: ProviderError): BlockDetails => (failure instanceof EmailFailure ? {
    problem: failure.problem,
    ...(failure.refusal.until ? { until: Math.floor(failure.refusal.until.getTime() / 1000) } : {}),
    ...(failure.refusal.line ? { line: failure.refusal.line } : {}),
} : {});

/** A block lets one message through this long after it was set or last tried: a provider that works again resumes by itself. */
export const PROVIDER_TRIAL_AFTER_SECONDS = 5 * 60;
/** A sender that says when it takes messages again is not asked before, but at least once a day: what it says may have changed. */
const ASKED_AGAIN_SECONDS = 24 * 60 * 60;

/** When to ask a sender again that named `until` at `askedAt`, or null when it named no time ahead. */
export const askAgainAt = (until: number | undefined, askedAt: number): number | null =>
    until && until > askedAt ? Math.min(until, askedAt + ASKED_AGAIN_SECONDS) : null;

/** When a block lets its next message through. */
export const blockOpensAt = ({ blockedAt, until }: Pick<NotificationProviderBlock, "blockedAt" | "until">): number =>
    askAgainAt(until, blockedAt) ?? blockedAt + PROVIDER_TRIAL_AFTER_SECONDS;

const PROVIDER_HEALTH_CATEGORY = "notification_provider_health";
const MAX_REASON_LENGTH = 240;

/** The channel's block as it stands (what the settings pages show). A sender asks `notificationProviderPause`. */
export async function getNotificationProviderBlock(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider: string;
  },
): Promise<NotificationProviderBlock | null> {
    return (await readMarker(db, options))?.block ?? null;
}

/** Every block that stands, for a batch the caller already makes (`rememberNotificationProviderBlocks`). */
export const selectNotificationProviderBlocks = (db: Database) =>
    // The table's index leads by key, so the keys are one range, `email:…` to `whatsapp:…`: a category alone would read every setting.
    db.select({ key: settings.key, value: settings.value }).from(settings)
        .where(and(gte(settings.key, "email"), lt(settings.key, "x"), eq(settings.category, PROVIDER_HEALTH_CATEGORY)));

type StoredBlocks = Awaited<ReturnType<typeof selectNotificationProviderBlocks>>;
const BLOCKS_READ = "notification-provider-health";

/** Keeps the blocks a caller read in its own batch for a scoped handle's later sends. */
export function rememberNotificationProviderBlocks(db: Database, rows: StoredBlocks): void {
    forgetScopedRead(db, BLOCKS_READ);
    void readOnce(db, BLOCKS_READ, async () => rows);
}

async function readMarker(
  db: Database,
  options: { channel: NotificationProviderHealthChannel; provider: string },
): Promise<{ block: NotificationProviderBlock; stored: string } | null> {
    // A dispatch asks once for all its channels; a block it records or clears drops the answer.
    const rows = await readOnce(db, BLOCKS_READ, async () => selectNotificationProviderBlocks(db));
    const row = rows.find(({ key }) => key === providerHealthKey(options.channel, options.provider));
    const block = row ? parseProviderBlock(row.value) : null;
    return block ? { block, stored: row!.value } : null;
}

/**
 * The block a send must obey, or null when it may go: no block stands, or it
 * is time for a trial send and this caller took it (one at a time: the marker
 * moves on in the same statement that checks it). A trial the provider takes
 * clears the block (`resumeNotificationProvider`); one refused for the
 * store's own setup leaves it for the next trial.
 */
export async function notificationProviderPause(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider: string;
  },
): Promise<NotificationProviderBlock | null> {
    const marker = await readMarker(db, options);
    if (!marker) return null;
    const { block, stored } = marker;
    const now = Math.floor(Date.now() / 1000);
    if (blockOpensAt(block) > now) return block;
    const taken = await db.update(settings)
        // Its `until` is over by now, or a day old: this trial asks again.
        .set({ value: JSON.stringify({ ...block, blockedAt: now, until: undefined }), updatedAt: sql`unixepoch()` })
        .where(and(blockRow(options), eq(settings.value, stored)))
        .returning({ id: settings.id });
    return taken.length > 0 ? null : block;
}

/** The provider took a message: a block that stood when this dispatch began is over. */
export async function resumeNotificationProvider(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider: string;
  },
): Promise<void> {
    if (await getNotificationProviderBlock(db, options)) await clearNotificationProviderBlocks(db, options);
}

/** The block, for the one caller that tells staff of it: once from when it is set until it ends; else null. */
export async function takeNotificationProviderBlockNotice(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider: string;
  },
): Promise<NotificationProviderBlock | null> {
    const marker = await readMarker(db, options);
    if (!marker || marker.block.noticedAt) return null;
    const taken = await db.update(settings)
        .set({ value: JSON.stringify({ ...marker.block, noticedAt: Math.floor(Date.now() / 1000) }), updatedAt: sql`unixepoch()` })
        .where(and(blockRow(options), eq(settings.value, marker.stored)))
        .returning({ id: settings.id });
    forgetScopedRead(db, BLOCKS_READ);
    return taken.length > 0 ? marker.block : null;
}

/** Every block that stands (the sweep of waiting messages). */
export async function listNotificationProviderBlocks(db: Database): Promise<NotificationProviderBlock[]> {
    const rows = await selectNotificationProviderBlocks(db);
    return rows.flatMap((row) => parseProviderBlock(row.value) ?? []);
}

const blockRow = (options: { channel: NotificationProviderHealthChannel; provider: string }) => and(
    eq(settings.category, PROVIDER_HEALTH_CATEGORY),
    eq(settings.key, providerHealthKey(options.channel, options.provider)),
);

/** The saved block of a channel as its text, or null: for a statement that reads more. */
export const providerBlockSql = (options: { channel: NotificationProviderHealthChannel; provider: string }) =>
    sql<string | null>`(SELECT ${settings.value} FROM ${settings} WHERE ${blockRow(options)})`;

export async function markNotificationProviderBlocked(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider: string;
    reason: string;
  } & BlockDetails,
): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    // A block set again after a failed trial is the one staff already heard of.
    const { noticedAt } = await getNotificationProviderBlock(db, options) ?? {};
    const value: NotificationProviderBlock = {
        channel: options.channel,
        provider: normalizeProvider(options.provider),
        reason: normalizeReason(options.reason),
        blockedAt: now,
        ...(noticedAt ? { noticedAt } : {}),
        problem: options.problem,
        until: options.until,
        line: options.line,
    };

    await db
        .insert(settings)
        .values({
            id: crypto.randomUUID(),
            key: providerHealthKey(value.channel, value.provider),
            value: JSON.stringify(value),
            type: "json",
            category: PROVIDER_HEALTH_CATEGORY,
        })
        .onConflictDoUpdate({
            target: [settings.key, settings.category],
            set: { value: JSON.stringify(value), updatedAt: sql`unixepoch()` },
        });
    forgetScopedRead(db, BLOCKS_READ);
}

export async function clearNotificationProviderBlocks(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider?: string;
  },
): Promise<void> {
    await safeBatch(db, buildClearNotificationProviderBlocksStatements(db, options));
    forgetScopedRead(db, BLOCKS_READ);
}

/** The statement that ends a channel's blocks (a settings save runs it in its batch); the next drain sends what waited (`sweepHeldNotifications`). */
export function buildClearNotificationProviderBlocksStatements(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider?: string;
  },
): [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] {
    return [
        db.delete(settings).where(and(
            eq(settings.category, PROVIDER_HEALTH_CATEGORY),
            options.provider
                ? eq(settings.key, providerHealthKey(options.channel, options.provider))
                : startsWithText(settings.key, `${options.channel}:`),
        )),
    ];
}

export function describeNotificationProviderBlock(
  block: Pick<NotificationProviderBlock, "channel" | "provider" | "reason" | "problem">,
): string {
    const channelLabel = humanizeChannel(block.channel);
    if (block.problem === "limit") return `${channelLabel} sending waits: the provider's limit is used up. Messages go out when it opens again.`;
    const providerLabel = block.provider ? ` via ${block.provider}` : "";
    return `${channelLabel}${providerLabel} sending is paused after a provider setup failure. We try again every few minutes. Save corrected ${channelLabel.toLowerCase()} settings to resume at once.`;
}

function providerHealthKey(
  channel: NotificationProviderHealthChannel,
  provider: string,
): string {
    return `${channel}:${normalizeProvider(provider)}`;
}

function normalizeProvider(provider: string): string {
    return provider.trim().toLowerCase() || "unknown";
}

function normalizeReason(reason: string): string {
    const normalized = maskSensitiveReasonText(reason).replace(/\s+/g, " ").trim();
    return normalized.slice(0, MAX_REASON_LENGTH) || "provider_setup_failure";
}

function parseProviderBlock(value: string): NotificationProviderBlock | null {
    try {
        const parsed = JSON.parse(value) as Partial<NotificationProviderBlock>;
        const channel = parsed.channel;
        if (
            channel !== "email" &&
            channel !== "sms" &&
            channel !== "whatsapp" &&
            channel !== "push"
        ) {
            return null;
        }

        return {
            channel,
            provider: normalizeProvider(String(parsed.provider ?? "")),
            reason: normalizeReason(String(parsed.reason ?? "")),
            blockedAt: Number.isFinite(Number(parsed.blockedAt))
                ? Number(parsed.blockedAt)
                : 0,
            ...(Number(parsed.noticedAt) > 0 ? { noticedAt: Number(parsed.noticedAt) } : {}),
            ...(parsed.problem && EMAIL_PROBLEMS.includes(parsed.problem) ? { problem: parsed.problem } : {}),
            ...(Number(parsed.until) > 0 ? { until: Number(parsed.until) } : {}),
            ...(isSenderLine(parsed.line) ? { line: parsed.line } : {}),
        };
    } catch {
        return null;
    }
}

function humanizeChannel(channel: NotificationProviderHealthChannel): string {
    if (channel === "sms") return "SMS";
    if (channel === "whatsapp") return "WhatsApp";
    if (channel === "push") return "Admin push";
    return "Email";
}

function maskSensitiveReasonText(value: string): string {
    return maskPhoneLikeText(maskEmailLikeText(value));
}

function maskEmailLikeText(value: string): string {
    let output = "";
    let copiedThrough = 0;

    for (let at = value.indexOf("@"); at >= 0; at = value.indexOf("@", at + 1)) {
        let start = at;
        while (start > copiedThrough && isEmailLocalCharacter(value[start - 1])) start -= 1;

        let end = at + 1;
        while (end < value.length && isEmailDomainCharacter(value[end])) end += 1;
        const domain = value.slice(at + 1, end);
        const lastDot = domain.lastIndexOf(".");
        if (start === at || lastDot <= 0 || lastDot >= domain.length - 2) continue;

        output += value.slice(copiedThrough, start) + "[email]";
        copiedThrough = end;
    }

    return output + value.slice(copiedThrough);
}

function isEmailLocalCharacter(character: string | undefined): boolean {
    if (!character) return false;
    return (
        isAsciiLetterOrDigit(character)
        || character === "."
        || character === "_"
        || character === "%"
        || character === "+"
        || character === "-"
    );
}

function isEmailDomainCharacter(character: string | undefined): boolean {
    if (!character) return false;
    return (
        isAsciiLetterOrDigit(character)
        || character === "."
        || character === "-"
    );
}

function isAsciiLetterOrDigit(character: string): boolean {
    const code = character.charCodeAt(0);
    return (code >= 48 && code <= 57)
        || (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122);
}

function maskPhoneLikeText(value: string): string {
    let output = "";
    let cursor = 0;

    while (cursor < value.length) {
        const start = cursor;
        if (value[cursor] !== "+" && !isAsciiDigit(value[cursor])) {
            output += value[cursor];
            cursor += 1;
            continue;
        }

        let end = cursor;
        let digits = 0;
        let lastDigitEnd = cursor;
        while (end < value.length && isPhoneCandidateCharacter(value[end])) {
            if (isAsciiDigit(value[end])) {
                digits += 1;
                lastDigitEnd = end + 1;
            }
            end += 1;
        }

        if (digits >= 10) {
            output += "[phone]" + value.slice(lastDigitEnd, end);
            cursor = end;
        } else {
            output += value.slice(start, Math.max(start + 1, end));
            cursor = Math.max(start + 1, end);
        }
    }

    return output;
}

function isAsciiDigit(character: string | undefined): boolean {
    return Boolean(character && character >= "0" && character <= "9");
}

function isPhoneCandidateCharacter(character: string | undefined): boolean {
    return isAsciiDigit(character)
        || character === "+"
        || character === " "
        || character === "\t"
        || character === "("
        || character === ")"
        || character === "."
        || character === "-";
}
