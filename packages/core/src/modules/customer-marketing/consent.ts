// Marketing consent (Customers & marketing): one row per customer and
// channel, changed only through the conditional statements below.
//
// The state machine, per channel:
//   (none) | unsubscribed | pending ──subscribe──▶ subscribed
//   (none) | unsubscribed | subscribed(other address) ──request──▶ pending (e-mail double opt-in)
//   pending ──confirm link (7 days, single use)──▶ subscribed
//   anything ──unsubscribe──▶ unsubscribed
// A subscribe never moves `subscribed` (same address) back to `pending`, and a
// repeat request inside 10 minutes keeps the earlier link (no mail flood).
// Buyer surfaces only ever subscribe; nothing a buyer types can unsubscribe
// someone else (unsubscribing needs a signed link, the account or staff). A
// newsletter form and an imported file prove nobody either, so they never
// reverse an opt-out (`keptOptOut`): the person does, in the account or with
// the box on an order, or staff with a note. The person's "no" stands on a list
// of addresses (customers/marketing-opt-outs.ts), whatever happens to their customer record.
//
// A consent covers one address: the one its customer record has, so typing
// someone's phone never re-addresses their record. Each write is one
// INSERT … SELECT … ON CONFLICT DO UPDATE … WHERE: race-free, and a no-op
// when nothing changes. The 0108 triggers write the audit row and the
// `customer.consent_changed` event in the same transaction.

import type { Database } from "@scalius/database/client";
import { NO_PHONE } from "@scalius/shared/customer-auth-policy";
import { safeBatch } from "@scalius/database/client";
import {
    customerMarketingConsentEvents,
    customerMarketingConsents,
    customers,
} from "@scalius/database/schema";
import {
    MARKETING_CHANNELS,
    MARKETING_CONSENT_NOTE_MAX,
    MARKETING_CONSENT_TEXT_MAX,
    MARKETING_OPT_IN_RESEND_SECONDS,
    MARKETING_OPT_IN_TTL_SECONDS,
    marketingConsentContact,
    marketingConsentStatus,
    maskMarketingContact,
    type MarketingChannel,
    type MarketingConsentActor,
    type MarketingConsentSource,
    type MarketingConsentState,
    type MarketingConsentStatus,
} from "@scalius/shared/customer-marketing";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  addOptOutStatement,
  contactMark,
  emailIsTheirs,
  hasOptedOut,
  type OptOutKeys,
  optedOutSql,
  optOutKeys,
  phoneIsTheirs,
  removeOptOutStatement,
} from "../customers";
import { NotFoundError, ValidationError } from "@scalius/core/errors";
import {
  buildNotificationOutboxInsertWhen,
  type NotificationSender,
} from "../notifications";
import { deriveOptInToken, hashOptInToken, newOptInNonce, type MarketingLinkEnv, type UnsubscribeLink } from "./links";

export const MARKETING_OPT_IN_NOTIFICATION = "marketing_opt_in" as const;

export interface ConsentAuthor {
    source: MarketingConsentSource;
    actor: MarketingConsentActor;
    /** Staff user id or plugin id. */
    actorId?: string | null;
    /** Staff audit note (required for a staff subscribe). */
    note?: string | null;
}

export interface ConsentText {
    /** Exact wording the buyer agreed to. */
    text: string;
    /** `<surface>:<hash>` (`marketingConsentTextVersion`). */
    version: string;
}

export type ConsentChange =
    | (ConsentAuthor & {
        channel: MarketingChannel;
        action: "subscribe";
        /** The address that says yes (normalised): the record's own, or nothing is subscribed. */
        contact: string;
        consentText?: ConsentText | null;
        /** E-mail only: wait for the confirmation link. */
        doubleOptIn?: boolean;
        /** The buyer is signed in to an account that proved this address (`mayUndoOptOut`). */
        contactProven?: boolean;
        /**
         * Source `unsubmitted_checkout` only: the checkout session whose
         * ticked box gave it. Its one marketing message (the cart reminder)
         * stays spent while the same checkout gives it again.
         */
        checkoutSessionId?: string;
    })
    | (ConsentAuthor & {
        channel: MarketingChannel;
        action: "unsubscribe";
        /**
         * The address that says no, on every record and from now on: the one the
         * link was sent to (its digest when no record names it any more), the one
         * the account proved, the customer's own when staff write it down. Left
         * out, only this record stops: an account's that only typed its address,
         * an app's.
         */
        contact?: string | null;
    });

export interface ConsentChangeResult {
    channel: MarketingChannel;
    /** The row changed (an audit row and an event were written). */
    changed: boolean;
    /** A confirmation e-mail was queued (pending). */
    confirmationRequested: boolean;
}

const consents = customerMarketingConsents;
const nowSeconds = () => Math.floor(Date.now() / 1000);

function cleanNote(note: string | null | undefined): string | null {
    const value = note?.trim();
    if (!value) return null;
    if (value.length > MARKETING_CONSENT_NOTE_MAX) throw new ValidationError(`A note is at most ${MARKETING_CONSENT_NOTE_MAX} characters.`);
    return value;
}

function cleanText(text: ConsentText | null | undefined): { text: string | null; version: string | null } {
    if (!text) return { text: null, version: null };
    const value = text.text.trim().slice(0, MARKETING_CONSENT_TEXT_MAX);
    return { text: value || null, version: text.version };
}

/** The customer's current address for a channel, as stored on consent rows. */
export function currentContactSql(channel: MarketingChannel): SQL {
    if (channel === "push") return sql`CASE WHEN ${customers.accountClaimedAt} IS NOT NULL THEN ${customers.id} END`;
    return channel === "email" ? sql`nullif(lower(trim(${customers.email})), '')` : sql`nullif(${customers.phone}, ${NO_PHONE})`;
}

/**
 * Who may undo an opt-out: the person themself, signed in to an account that
 * proved this address or by the link sent to it, or staff, who say why. Nobody
 * else: anyone can type a contact into a form, a checkout or an order, a file
 * can be old, and an app only says that somebody agreed.
 */
const MAY_UNDO_OPT_OUT: Partial<Record<MarketingConsentSource, (change: Extract<ConsentChange, { action: "subscribe" }>) => boolean>> = {
    account: (change) => change.contactProven === true || (change.channel === "email" && change.doubleOptIn === true),
    checkout: (change) => change.contactProven === true,
    admin: (change) => change.actor === "staff" && cleanNote(change.note) !== null,
};

const mayUndo = (change: Extract<ConsentChange, { action: "subscribe" }>) => MAY_UNDO_OPT_OUT[change.source]?.(change) === true;

/**
 * An opt-out a form, a file or an app may not undo: this customer's own, or the
 * address's. A box unticked again on a checkout nobody placed is no opt-out and
 * leaves no row (`takeBackCheckoutConsent`).
 */
function keptOptOut(channel: MarketingChannel, keys: OptOutKeys): SQL {
    return sql`(EXISTS (SELECT 1 FROM customer_marketing_consents AS own_opt_out
            WHERE own_opt_out.customer_id = ${customers.id} AND own_opt_out.channel = ${channel} AND own_opt_out.state = 'unsubscribed')
        OR ${optedOutSql(channel, keys)})`;
}

const text = (value: string | null) => sql<string | null>`${value}`;
const int = (value: number | null) => sql<number | null>`${value}`;
const excluded = (column: string) => sql.raw(`excluded.${column}`);

/** One consent row from the customer row (columns in table order: an INSERT … SELECT lists them all). */
function consentRowSelect(db: Database, row: {
    channel: MarketingChannel;
    state: MarketingConsentState;
    contact: SQL | string;
    author: ConsentAuthor;
    note: string | null;
    version: string | null;
    text: string | null;
    subscribedAt: number | null;
    unsubscribedAt: number | null;
    requestedAt: number | null;
    confirmationHash: string | null;
    at: number;
    checkoutSessionId: string | null;
}, where: SQL | undefined) {
    return db.select({
        customerId: customers.id,
        channel: text(row.channel).as("channel"),
        state: text(row.state).as("state"),
        contact: (typeof row.contact === "string" ? text(row.contact) : sql<string>`${row.contact}`).as("contact"),
        source: text(row.author.source).as("source"),
        actor: text(row.author.actor).as("actor"),
        actorId: text(row.author.actorId ?? null).as("actor_id"),
        note: text(row.note).as("note"),
        consentTextVersion: text(row.version).as("consent_text_version"),
        consentText: text(row.text).as("consent_text"),
        subscribedAt: int(row.subscribedAt).as("subscribed_at"),
        unsubscribedAt: int(row.unsubscribedAt).as("unsubscribed_at"),
        requestedAt: int(row.requestedAt).as("requested_at"),
        confirmationHash: text(row.confirmationHash).as("confirmation_hash"),
        createdAt: int(row.at).as("created_at"),
        updatedAt: int(row.at).as("updated_at"),
        checkoutSessionId: text(row.checkoutSessionId).as("checkout_session_id"),
        reminderSentAt: int(null).as("reminder_sent_at"),
    }).from(customers).where(where);
}

const authorFromExcluded = {
    source: excluded("source"),
    actor: excluded("actor"),
    actorId: excluded("actor_id"),
    note: excluded("note"),
    updatedAt: excluded("updated_at"),
};

/** The live record of the customer, while the change's address is its own. */
const recordOf = (customerId: string, change: { channel: MarketingChannel; contact: string }) => and(
    eq(customers.id, customerId),
    sql`${customers.deletedAt} IS NULL`,
    sql`${currentContactSql(change.channel)} = ${change.contact}`,
)!;

function subscribeStatement(db: Database, customerId: string, change: Extract<ConsentChange, { action: "subscribe" }>, at: number, confirmationHash: string | null, keys: OptOutKeys) {
    const { text: consentText, version } = cleanText(change.consentText);
    const where = and(recordOf(customerId, change), mayUndo(change) ? undefined : sql`NOT ${keptOptOut(change.channel, keys)}`);
    const pending = confirmationHash !== null;
    const checkoutSessionId = change.source === "unsubmitted_checkout" ? change.checkoutSessionId ?? null : null;
    if (change.source === "unsubmitted_checkout" && !checkoutSessionId) throw new ValidationError("An unsubmitted checkout's consent names its checkout.");
    const select = consentRowSelect(db, {
        channel: change.channel,
        state: pending ? "pending" : "subscribed",
        contact: change.contact,
        author: change,
        note: cleanNote(change.note),
        version,
        text: consentText,
        subscribedAt: pending ? null : at,
        unsubscribedAt: null,
        requestedAt: pending ? at : null,
        confirmationHash,
        at,
        checkoutSessionId,
    }, where);
    const shared = {
        ...authorFromExcluded,
        contact: excluded("contact"),
        consentTextVersion: excluded("consent_text_version"),
        consentText: excluded("consent_text"),
        requestedAt: excluded("requested_at"),
        confirmationHash: excluded("confirmation_hash"),
        checkoutSessionId: excluded("checkout_session_id"),
        // The one reminder stays spent while the same checkout consents again;
        // another checkout's consent allows its own, any other source has no limit.
        reminderSentAt: sql`CASE WHEN excluded.source = 'unsubmitted_checkout'
            AND ${consents.checkoutSessionId} = excluded.checkout_session_id THEN ${consents.reminderSentAt} END`,
    };
    return db.insert(consents).select(select).onConflictDoUpdate({
        target: [consents.customerId, consents.channel],
        set: pending
            ? { ...shared, state: "pending" }
            : { ...shared, state: "subscribed", subscribedAt: excluded("subscribed_at") },
        setWhere: pending
            // Never back to pending from a subscription of this address; a
            // repeat request inside the resend window keeps the earlier link.
            ? sql`NOT (${consents.state} = 'subscribed' AND ${consents.contact} = excluded.contact)
                AND NOT (${consents.state} = 'pending' AND ${consents.contact} = excluded.contact AND ${consents.requestedAt} > ${at - MARKETING_OPT_IN_RESEND_SECONDS})`
            : sql`${consents.state} <> 'subscribed' OR ${consents.contact} <> excluded.contact
                OR (${consents.source} = 'unsubmitted_checkout' AND (excluded.source <> 'unsubmitted_checkout'
                    OR ${consents.checkoutSessionId} <> excluded.checkout_session_id))`,
    }).returning({ state: consents.state });
}

/**
 * An opt-out: this record stops, and with the address that says no (`contact`)
 * the address goes on the list and every other record subscribed there stops
 * too, each with its own audit row and event. The first statement's rows tell
 * whether this record changed.
 */
function unsubscribeStatements(db: Database, customerId: string, change: Extract<ConsentChange, { action: "unsubscribe" }>, at: number) {
    const current = currentContactSql(change.channel);
    // The row names the address that says no when that is the record's own, else the one it named
    // before: a revocation holds after the address was removed or changed.
    const named = sql`coalesce(${change.contact ? sql`CASE WHEN ${current} = ${change.contact} THEN ${current} END,` : sql``}
        (SELECT previous_consent.contact FROM customer_marketing_consents AS previous_consent
            WHERE previous_consent.customer_id = ${customers.id} AND previous_consent.channel = ${change.channel}), ${current})`;
    const select = consentRowSelect(db, {
        channel: change.channel,
        state: "unsubscribed",
        contact: named,
        author: change,
        note: cleanNote(change.note),
        version: null,
        text: null,
        subscribedAt: null,
        unsubscribedAt: at,
        requestedAt: null,
        confirmationHash: null,
        at,
        checkoutSessionId: null,
    // A record that joined an account has no consent of its own any more: its rows and its log are the account's.
    }, and(eq(customers.id, customerId), sql`${customers.mergedIntoCustomerId} IS NULL`, sql`${named} IS NOT NULL`));
    const own = db.insert(consents).select(select).onConflictDoUpdate({
        target: [consents.customerId, consents.channel],
        set: {
            ...authorFromExcluded,
            contact: excluded("contact"),
            state: "unsubscribed",
            consentTextVersion: null,
            consentText: null,
            unsubscribedAt: excluded("unsubscribed_at"),
            requestedAt: null,
            confirmationHash: null,
        },
        setWhere: sql`${consents.state} <> 'unsubscribed' OR ${consents.contact} <> excluded.contact`,
    }).returning({ state: consents.state });
    if (!change.contact) return [own];
    return [
        own,
        addOptOutStatement(db, { contact: change.contact, channel: change.channel, source: change.source, at }),
        db.update(consents)
            .set({ ...optedOutAt(at), source: change.source, actor: change.actor, actorId: change.actorId ?? null, note: cleanNote(change.note) })
            .where(and(eq(consents.contact, change.contact), eq(consents.channel, change.channel), sql`${consents.state} <> 'unsubscribed'`)),
    ];
}

/** The opt-in outbox row, written only when the pending row carries this request's hash. */
function optInOutboxStatement(db: Database, customerId: string, nonce: string, confirmationHash: string, source: string) {
    return buildNotificationOutboxInsertWhen(db, {
        subjectType: "customer",
        subjectId: customerId,
        audience: "customer",
        notificationType: MARKETING_OPT_IN_NOTIFICATION,
        dedupeKey: `marketing_opt_in:${customerId}:${nonce}`,
        source,
        data: { nonce },
    }, sql`EXISTS (SELECT 1 FROM ${consents} WHERE ${consents.customerId} = ${customerId} AND ${consents.channel} = 'email' AND ${consents.confirmationHash} = ${confirmationHash})`);
}

export interface PreparedConsentChanges {
    statements: unknown[];
    /** Outbox rows to send after commit (written only if their request was). */
    outboxIds: string[];
    /** Read each change's result from the batch results (index into the batch). */
    resultIndexes: Array<{ channel: MarketingChannel; index: number; pending: boolean }>;
}

/**
 * The statements for these changes, for the caller's batch (checkout puts
 * them in its commit batch after the customer row exists). `env` derives
 * confirmation tokens; without SCALIUS_SECRET a double opt-in fails closed.
 */
export async function prepareConsentChanges(
    db: Database,
    input: { customerId: string; changes: readonly ConsentChange[]; env: MarketingLinkEnv; at?: number; offset?: number },
): Promise<PreparedConsentChanges> {
    const at = input.at ?? nowSeconds();
    const offset = input.offset ?? 0;
    const statements: unknown[] = [];
    const outboxIds: string[] = [];
    const resultIndexes: PreparedConsentChanges["resultIndexes"] = [];
    const seen = new Set<MarketingChannel>();
    for (const change of input.changes) {
        if (seen.has(change.channel)) throw new ValidationError("Change each channel once.");
        seen.add(change.channel);
        if (change.action === "unsubscribe") {
            resultIndexes.push({ channel: change.channel, index: offset + statements.length, pending: false });
            statements.push(...unsubscribeStatements(db, input.customerId, change, at));
            continue;
        }
        const keys = await optOutKeys(input.env, change.contact);
        const pending = change.channel === "email" && change.doubleOptIn === true;
        if (!pending) {
            // Who may undo it takes the address off the list with this change; a pending one does once confirmed.
            if (mayUndo(change)) statements.push(removeOptOutStatement(db, change.channel, keys, sql`EXISTS (SELECT 1 FROM ${customers} WHERE ${recordOf(input.customerId, change)})`));
            resultIndexes.push({ channel: change.channel, index: offset + statements.length, pending: false });
            statements.push(subscribeStatement(db, input.customerId, change, at, null, keys));
            continue;
        }
        const nonce = newOptInNonce();
        const confirmationHash = await hashOptInToken(await deriveOptInToken(input.env, { customerId: input.customerId, nonce }));
        resultIndexes.push({ channel: change.channel, index: offset + statements.length, pending: true });
        statements.push(subscribeStatement(db, input.customerId, change, at, confirmationHash, keys));
        const outbox = optInOutboxStatement(db, input.customerId, nonce, confirmationHash, change.source);
        statements.push(outbox.statement);
        outboxIds.push(outbox.outboxId);
    }
    return { statements, outboxIds, resultIndexes };
}

/** What each change did, from the batch results. */
export function readConsentChangeResults(prepared: PreparedConsentChanges, results: readonly unknown[]): ConsentChangeResult[] {
    return prepared.resultIndexes.map(({ channel, index, pending }) => {
        const rows = results[index];
        const changed = Array.isArray(rows) && rows.length > 0;
        return { channel, changed, confirmationRequested: pending && changed };
    });
}

/** Applies consent changes for one customer in one batch and sends any confirmation e-mail. */
export async function applyConsentChanges(
    db: Database,
    input: { customerId: string; changes: readonly ConsentChange[]; env: MarketingLinkEnv; send?: NotificationSender; at?: number },
): Promise<ConsentChangeResult[]> {
    if (input.changes.length === 0) return [];
    const prepared = await prepareConsentChanges(db, input);
    const results = await safeBatch(db, prepared.statements as unknown as Parameters<typeof safeBatch>[1]) as unknown as unknown[];
    const outcome = readConsentChangeResults(prepared, results);
    if (input.send && prepared.outboxIds.length > 0) await input.send(prepared.outboxIds);
    return outcome;
}

// ── Links ─────────────────────────────────────────────────────────────────

/**
 * Confirms a double opt-in: whoever reads the mailbox says yes, so the address
 * also leaves the list of those that said no. Unknown, used, replaced and
 * expired tokens all read `invalid` (no detail for a guesser).
 */
export async function confirmMarketingOptIn(
    db: Database,
    token: string,
    env: MarketingLinkEnv,
    at = nowSeconds(),
): Promise<{ status: "confirmed" | "invalid"; channel?: MarketingChannel }> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { status: "invalid" };
    const hash = await hashOptInToken(token);
    const waiting = and(
        eq(consents.confirmationHash, hash),
        eq(consents.state, "pending"),
        sql`${consents.requestedAt} >= ${at - MARKETING_OPT_IN_TTL_SECONDS}`,
    )!;
    const request = await db.select({ contact: consents.contact }).from(consents).where(waiting).get();
    if (!request) return { status: "invalid" };
    const [, updated] = await safeBatch(db, [
        removeOptOutStatement(db, "email", await optOutKeys(env, request.contact), sql`EXISTS (SELECT 1 FROM ${consents} WHERE ${waiting})`),
        db.update(consents).set({
            state: "subscribed",
            subscribedAt: at,
            requestedAt: null,
            confirmationHash: null,
            actor: "buyer",
            actorId: null,
            note: null,
            updatedAt: at,
        }).where(waiting).returning({ customerId: consents.customerId }),
    ] as unknown as Parameters<typeof safeBatch>[1]) as unknown as [unknown, unknown[]];
    return updated.length > 0 ? { status: "confirmed", channel: "email" } : { status: "invalid" };
}

/**
 * A signed opt-out: the address the link was sent to says no, on every customer
 * record and from now on, even when nothing is stored there (a box taken back
 * since, a consent that moved to the account the record joined). The link's own
 * record stops too. When nothing names that address any more (its person was
 * erased), the digest the link carries goes on the list.
 */
export async function unsubscribeWithLink(
    db: Database,
    link: UnsubscribeLink,
    options: { env: MarketingLinkEnv; at?: number },
): Promise<{ status: "unsubscribed" }> {
    const contact = await linkedAddress(db, link, options.env) ?? link.mark;
    const change = { channel: link.channel, action: "unsubscribe", source: "link", actor: "buyer", contact } as const;
    await safeBatch(db, unsubscribeStatements(db, link.customerId, change, options.at ?? nowSeconds()) as unknown as Parameters<typeof safeBatch>[1]);
    return { status: "unsubscribed" };
}

/**
 * The address a link was sent to, when its record names it or did. A link mailed
 * before links carried their address counts for the record's own contact: a
 * guest record's, or one its account proved.
 */
async function linkedAddress(db: Database, link: UnsubscribeLink, env: MarketingLinkEnv): Promise<string | null> {
    const row = await db.select({
        consented: consents.contact,
        current: sql<string | null>`${currentContactSql(link.channel)}`,
        own: sql<number>`CASE WHEN ${link.channel === "email" ? emailIsTheirs() : phoneIsTheirs()} THEN 1 ELSE 0 END`,
    }).from(customers)
        .leftJoin(consents, and(eq(consents.customerId, customers.id), eq(consents.channel, link.channel)))
        .where(eq(customers.id, link.customerId)).get();
    const named = [row?.consented, row?.current].filter((contact): contact is string => Boolean(contact));
    if (link.mark === null) return Number(row?.own) === 1 ? named[0] ?? null : null;
    const sentTo = async (contacts: readonly string[]) => {
        for (const contact of contacts) if (await contactMark(env, contact) === link.mark) return contact;
        return null;
    };
    // An address it had before is in the consent log, which follows a record into its account.
    return await sentTo(named) ?? await sentTo((await db.selectDistinct({ contact: customerMarketingConsentEvents.contact }).from(customerMarketingConsentEvents)
        .where(and(
            sql`${customerMarketingConsentEvents.customerId} IN (${link.customerId}, (SELECT merged_link.merged_into_customer_id FROM customers AS merged_link WHERE merged_link.id = ${link.customerId}))`,
            eq(customerMarketingConsentEvents.channel, link.channel),
        ))).map((row) => row.contact));
}

/** A buyer's own withdrawal, as the row keeps it. */
const optedOutAt = (at: number) => ({
    state: "unsubscribed" as const,
    unsubscribedAt: at,
    requestedAt: null,
    confirmationHash: null,
    actor: "buyer" as const,
    actorId: null,
    note: null,
    consentText: null,
    consentTextVersion: null,
    updatedAt: at,
});

/**
 * Takes back what a box ticked on a checkout nobody placed gave, when it is
 * unticked there. The audit log and apps hear it, and no row stays: nothing was
 * agreed or refused, so nothing may later read as an opt-out, or hide a real one.
 * A row somebody opted out of, or another source wrote since, is not touched.
 */
export async function takeBackCheckoutConsent(db: Database, checkoutSessionId: string, channels: readonly MarketingChannel[], at = nowSeconds()): Promise<void> {
    if (channels.length === 0) return;
    const given = and(eq(consents.checkoutSessionId, checkoutSessionId), eq(consents.source, "unsubmitted_checkout"), inArray(consents.channel, [...channels]));
    await safeBatch(db, [
        db.update(consents).set(optedOutAt(at)).where(and(given, sql`${consents.state} <> 'unsubscribed'`)),
        db.delete(consents).where(and(given, eq(consents.state, "unsubscribed"), eq(consents.unsubscribedAt, at))),
    ] as unknown as Parameters<typeof safeBatch>[1]);
}

/** What an unsubscribe page may show for a valid link: the channel and the address it was sent to, masked. */
export async function describeUnsubscribeLink(
    db: Database,
    link: UnsubscribeLink,
    env: MarketingLinkEnv,
): Promise<{ channel: MarketingChannel; status: MarketingConsentStatus; contactMasked: string | null }> {
    const view = (await getCustomerMarketingConsents(db, link.customerId).catch(() => null))?.find((row) => row.channel === link.channel);
    const contact = await linkedAddress(db, link, env) ?? (link.mark === null ? view?.consentContact ?? view?.contact ?? null : null);
    const said = contact ?? link.mark;
    return {
        channel: link.channel,
        // A record that stopped alone (its account only typed the address) is not the person's no: they can still say it.
        status: said !== null && await hasOptedOut(db, env, link.channel, said) ? "unsubscribed"
            : view?.state && view.state !== "unsubscribed" ? view.state : "not_subscribed",
        contactMasked: contact ? maskMarketingContact(link.channel, contact) : null,
    };
}

// ── Reads ─────────────────────────────────────────────────────────────────

export interface MarketingConsentView {
    channel: MarketingChannel;
    /** What applies to the customer's current address. */
    status: MarketingConsentStatus;
    /** The stored row's state (it may cover an older address). */
    state: MarketingConsentState | null;
    /** The customer's current address for this channel. */
    contact: string | null;
    /** The address the stored row covers. */
    consentContact: string | null;
    source: MarketingConsentSource | null;
    consentTextVersion: string | null;
    subscribedAt: string | null;
    unsubscribedAt: string | null;
    requestedAt: string | null;
    updatedAt: string | null;
}

const iso = (seconds: number | null | undefined) => (seconds ? new Date(Number(seconds) * 1000).toISOString() : null);

/** Every channel's consent for one customer (rows that do not exist read `not_subscribed`). */
export async function getCustomerMarketingConsents(db: Database, customerId: string): Promise<MarketingConsentView[]> {
    const [customer, rows] = await Promise.all([
        db.select({ id: customers.id, accountClaimedAt: customers.accountClaimedAt, email: customers.email, phone: customers.phone }).from(customers).where(eq(customers.id, customerId)).get(),
        db.select().from(consents).where(eq(consents.customerId, customerId)),
    ]);
    if (!customer) throw new NotFoundError("Customer not found");
    return MARKETING_CHANNELS.map((channel) => {
        const row = rows.find((candidate) => candidate.channel === channel) ?? null;
        const contact = marketingConsentContact(channel, customer);
        return {
            channel,
            status: marketingConsentStatus(row, contact),
            state: row?.state ?? null,
            contact,
            consentContact: row?.contact ?? null,
            source: row?.source ?? null,
            consentTextVersion: row?.consentTextVersion ?? null,
            subscribedAt: iso(row?.subscribedAt),
            unsubscribedAt: iso(row?.unsubscribedAt),
            requestedAt: iso(row?.requestedAt),
            updatedAt: iso(row?.updatedAt),
        };
    });
}

export interface MarketingConsentEventView {
    id: string;
    channel: MarketingChannel;
    previousState: MarketingConsentState | null;
    state: MarketingConsentState;
    source: MarketingConsentSource;
    actor: MarketingConsentActor;
    actorId: string | null;
    note: string | null;
    contact: string;
    consentTextVersion: string | null;
    consentText: string | null;
    createdAt: string;
}

/** The consent audit log of one customer, newest first (at most 100). */
export async function listCustomerConsentEvents(db: Database, customerId: string, limit = 50): Promise<MarketingConsentEventView[]> {
    const rows = await db.select().from(customerMarketingConsentEvents)
        .where(eq(customerMarketingConsentEvents.customerId, customerId))
        .orderBy(desc(customerMarketingConsentEvents.createdAt), desc(customerMarketingConsentEvents.id))
        .limit(Math.min(Math.max(limit, 1), 100));
    return rows.map((row) => ({
        id: row.id,
        channel: row.channel,
        previousState: row.previousState,
        state: row.state,
        source: row.source,
        actor: row.actor,
        actorId: row.actorId,
        note: row.note,
        contact: row.contact,
        consentTextVersion: row.consentTextVersion,
        consentText: row.consentText,
        createdAt: new Date(Number(row.createdAt) * 1000).toISOString(),
    }));
}
