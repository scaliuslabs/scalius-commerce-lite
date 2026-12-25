import type { Database } from "@scalius/database/client";
import { safeBatch } from "@scalius/database/client";
import { settings } from "@scalius/database/schema";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { SAVED_KEY_UNREADABLE } from "../../integrations/provider-port";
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
}

/** A block lets one message through this long after it was set or last tried: a provider that works again resumes by itself. */
export const PROVIDER_TRIAL_AFTER_SECONDS = 5 * 60;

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

function readMarker(
  db: Database,
  options: { channel: NotificationProviderHealthChannel; provider: string },
): Promise<{ block: NotificationProviderBlock; stored: string } | null> {
    // A dispatch asks once per provider; a block it records or clears drops the answer.
    return readOnce(db, providerHealthReadKey(options.channel, options.provider), async () => {
        const [row] = await db
            .select({ value: settings.value })
            .from(settings)
            .where(blockRow(options))
            .limit(1);
        const block = row ? parseProviderBlock(row.value) : null;
        return block ? { block, stored: row!.value } : null;
    });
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
    if (block.blockedAt > now - PROVIDER_TRIAL_AFTER_SECONDS) return block;
    const taken = await db.update(settings)
        .set({ value: JSON.stringify({ ...block, blockedAt: now }), updatedAt: sql`unixepoch()` })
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
    forgetScopedRead(db, providerHealthReadKey(options.channel, options.provider));
    return taken.length > 0 ? marker.block : null;
}

/** Every block that stands (the sweep of waiting messages). */
export async function listNotificationProviderBlocks(db: Database): Promise<NotificationProviderBlock[]> {
    const rows = await db.select({ value: settings.value }).from(settings).where(eq(settings.category, PROVIDER_HEALTH_CATEGORY));
    return rows.flatMap((row) => parseProviderBlock(row.value) ?? []);
}

const blockRow = (options: { channel: NotificationProviderHealthChannel; provider: string }) => and(
    eq(settings.category, PROVIDER_HEALTH_CATEGORY),
    eq(settings.key, providerHealthKey(options.channel, options.provider)),
);

function providerHealthReadKey(channel: NotificationProviderHealthChannel, provider: string): string {
    return `notification-provider-health:${providerHealthKey(channel, provider)}`;
}

export async function markNotificationProviderBlocked(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider: string;
    reason: string;
  },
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
    forgetScopedRead(db, providerHealthReadKey(value.channel, value.provider));
}

export async function clearNotificationProviderBlocks(
  db: Database,
  options: {
    channel: NotificationProviderHealthChannel;
    provider?: string;
  },
): Promise<void> {
    await safeBatch(db, buildClearNotificationProviderBlocksStatements(db, options));
    if (options.provider) forgetScopedRead(db, providerHealthReadKey(options.channel, options.provider));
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

/**
 * Whether a refusal is about the store's own account (its credentials,
 * permission or sender), so every other message on the channel would fail too.
 * Anything else, a 400, 404 or 422 above all, is about that one message: its
 * recipient or its text. A buyer chooses the recipient, so such an answer must
 * never stop the channel for the others. Only what a provider answered is
 * read here, or that the key it needs cannot be opened: a channel that is not
 * set up was never asked, and is skipped.
 */
export function isNotificationProviderBreakerFailure(value: string | null | undefined): boolean {
    const status = value?.trim();
    if (!status) return false;

    return status === SAVED_KEY_UNREADABLE || PROVIDER_BREAKER_PATTERNS.some((pattern) => pattern.test(status));
}

export function describeNotificationProviderBlock(
  block: Pick<NotificationProviderBlock, "channel" | "provider" | "reason">,
): string {
    const channelLabel = humanizeChannel(block.channel);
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

const PROVIDER_BREAKER_PATTERNS = [
    /not[_\s]configured/i,
    /missing[_\s-]?credentials/i,
    /mismatch(?:ed)?\s+credential/i,
    /auth(?:orization|entication)?\s+(?:required|failed|error)/i,
    /unauthori[sz]ed/i,
    /forbidden/i,
    /permissions?\s+denied|denied\s+permission|(?:missing|insufficient|lacks?)\s+(?:the\s+)?(?:required\s+)?permission/i,
    /invalid\s+(?:api\s*)?(?:key|token|credential)/i,
    /(?:api\s*(?:key|token)|access\s+token)\s+(?:is\s+|has\s+)?(?:invalid|expired|missing|not (?:configured|active)|suspended|restricted|revoked)/i,
    /invalid[_\s-]?grant/i,
    /private key/i,
    /service account/i,
    /sender(?:\s+id)?(?:\s+is)?\s+(?:not\s+(?:approved|verified|allowed|ready)|unverified|rejected|invalid|mismatch)/i,
    /invalid\s+sender/i,
    /(?:from address|domain)\b[^.]*\b(?:verified domain|(?:not|be)\s+verified)/i,
    /account\s+(?:is\s+)?(?:expired|suspended|inactive|disabled|locked)/i,
    /\b(?:http|status|code|error)[^0-9]*(?:401|402|403)\b/i,
];
