// Staff gift-card reads and writes (Wave B §4.2, §7.2). Reads need
// GIFT_CARDS_VIEW, writes GIFT_CARDS_MANAGE (checked by the route map). Staff
// see `last4` only; the code is shown once, at manual issue.
import { and, desc, eq, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { peopleSearch, searchKeyColumn } from "../../search";
import { COUNT_PROBE_COLUMN, cappedCountQuery } from "../../utils/keyset";
import { capTotal } from "@scalius/shared/pagination";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import type { Database } from "@scalius/database/client";
import { buildBatchGuard, holdRows, isBatchGuardError, safeBatch } from "@scalius/database/client";
import { customers, giftCards, giftCardTransactions, orders, user } from "@scalius/database/schema";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../errors";
import type { GiftCardSource, GiftCardStatus, GiftCardTransactionKind } from "./browser";
import { GIFT_CARD_MAX_AMOUNT_MINOR, giftCardKeyReused, giftCardWriteActor } from "./issue";
import { decryptGiftCardCode, deriveGiftCardKeys, giftCardIdFromRequestKey, giftCardBase64Url } from "./crypto";
import { buildGiftCardTransactionInsert, isGiftCardIdempotencyConflict, isGiftCardLedgerError } from "./ledger";
import { maskGiftCardRecipient } from "./mask";

export const GIFT_CARD_LIST_FILTERS = ["active", "disabled", "expired", "empty"] as const;
export type GiftCardListFilter = (typeof GIFT_CARD_LIST_FILTERS)[number];

export interface StaffGiftCardSummary {
    id: string;
    last4: string;
    currencyCode: string;
    initialAmountMinor: number;
    balanceMinor: number;
    status: GiftCardStatus;
    expiresAt: number | null;
    expired: boolean;
    source: GiftCardSource;
    customer: { id: string; name: string } | null;
    recipientName: string | null;
    recipientContactMasked: string | null;
    createdAt: number;
    version: number;
}

export interface StaffGiftCardDetail extends StaffGiftCardSummary {
    note: string | null;
    message: string | null;
    recipientEmail: string | null;
    recipientPhone: string | null;
    sourceOrder: { id: string; orderNumber: number | null } | null;
    issuedBy: { id: string; name: string } | null;
}

export interface StaffGiftCardTransaction {
    id: string;
    kind: GiftCardTransactionKind;
    amountMinor: number;
    balanceAfterMinor: number;
    orderId: string | null;
    orderNumber: number | null;
    actorType: "system" | "admin" | "customer";
    /** Who wrote the row: `app:<id>` for an app (actorType `system`), the staff member's id, the customer's id, or null for the system. */
    actorId: string | null;
    actorName: string | null;
    reason: string | null;
    createdAt: number;
}

const summaryColumns = {
    id: giftCards.id,
    last4: giftCards.codeLast4,
    currencyCode: giftCards.currencyCode,
    initialAmountMinor: giftCards.initialAmountMinor,
    balanceMinor: giftCards.balanceMinor,
    status: giftCards.status,
    expiresAt: giftCards.expiresAt,
    source: giftCards.source,
    customerId: giftCards.customerId,
    customerName: customers.name,
    recipientName: giftCards.recipientName,
    recipientEmail: giftCards.recipientEmail,
    recipientPhone: giftCards.recipientPhone,
    createdAt: giftCards.createdAt,
    version: giftCards.version,
};

type SummaryRow = {
    id: string;
    last4: string;
    currencyCode: string;
    initialAmountMinor: number;
    balanceMinor: number;
    status: string;
    expiresAt: number | null;
    source: string;
    customerId: string | null;
    customerName: string | null;
    recipientName: string | null;
    recipientEmail: string | null;
    recipientPhone: string | null;
    createdAt: number;
    version: number;
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

function toSummary(row: SummaryRow, now = nowSeconds()): StaffGiftCardSummary {
    return {
        id: row.id,
        last4: row.last4,
        currencyCode: row.currencyCode,
        initialAmountMinor: row.initialAmountMinor,
        balanceMinor: row.balanceMinor,
        status: row.status as GiftCardStatus,
        expiresAt: row.expiresAt,
        expired: row.expiresAt !== null && row.expiresAt <= now,
        source: row.source as GiftCardSource,
        customer: row.customerId ? { id: row.customerId, name: row.customerName ?? "" } : null,
        recipientName: row.recipientName,
        recipientContactMasked: maskGiftCardRecipient({ email: row.recipientEmail, phone: row.recipientPhone }),
        createdAt: row.createdAt,
        version: row.version,
    };
}

function encodeCursor(createdAt: number, id: string): string {
    return giftCardBase64Url.encode(new TextEncoder().encode(`${createdAt}:${id}`));
}

function decodeCursor(cursor: string | null | undefined): { createdAt: number; id: string } | null {
    if (!cursor) return null;
    try {
        const [createdAt, id] = new TextDecoder().decode(giftCardBase64Url.decode(cursor)).split(":");
        const at = Number(createdAt);
        if (!Number.isSafeInteger(at) || !id?.startsWith("gc_")) return null;
        return { createdAt: at, id };
    } catch {
        return null;
    }
}

const LAST4_QUERY = /^[0-9A-HJKMNP-TV-Z]{4}$/;

/** Keyset list, newest first. `q` is a last-4 match or a customer name/phone/email search. */
export async function listGiftCardsForStaff(
    db: Database,
    input: { q?: string | null; status?: GiftCardListFilter | null; limit?: number; cursor?: string | null },
): Promise<{ items: StaffGiftCardSummary[]; nextCursor: string | null; total: number; totalIsCapped: boolean }> {
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 25)));
    const now = nowSeconds();
    const conditions: SQL[] = [];
    const q = input.q?.trim() ?? "";
    if (q) {
        const upper = q.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
        if (LAST4_QUERY.test(upper)) {
            conditions.push(eq(giftCards.codeLast4, upper));
        } else {
            // The buyer, found as the customer list finds one: index lookups, never a scan of every customer.
            const people = peopleSearch(db, "customers", q);
            conditions.push(sql`${giftCards.customerId} IN (
                SELECT ${customers.id} FROM ${customers}
                WHERE ${people ? sql`customers.${sql.raw(searchKeyColumn(db))} IN (${people.keys})` : sql`1 = 0`}
                LIMIT 200
            )`);
        }
    }
    switch (input.status) {
        case "active":
            conditions.push(eq(giftCards.status, "active"));
            conditions.push(sql`(${giftCards.expiresAt} IS NULL OR ${giftCards.expiresAt} > ${now})`);
            break;
        case "disabled":
            conditions.push(eq(giftCards.status, "disabled"));
            break;
        case "expired":
            conditions.push(eq(giftCards.status, "active"));
            conditions.push(sql`${giftCards.expiresAt} IS NOT NULL AND ${giftCards.expiresAt} <= ${now}`);
            break;
        case "empty":
            conditions.push(eq(giftCards.balanceMinor, 0));
            break;
        default:
            break;
    }
    // The filter's count reads at most the store's count cap ("1,000+"), whatever the page.
    const filterWhere = conditions.length > 0 ? and(...conditions) : undefined;
    const cursor = decodeCursor(input.cursor);
    if (cursor) {
        conditions.push(or(
            lt(giftCards.createdAt, cursor.createdAt),
            and(eq(giftCards.createdAt, cursor.createdAt), lt(giftCards.id, cursor.id)),
        )!);
    }
    const [counted, rows] = await db.batch([
        cappedCountQuery(db, db.select(COUNT_PROBE_COLUMN).from(giftCards).where(filterWhere).$dynamic()),
        db.select(summaryColumns)
            .from(giftCards)
            .leftJoin(customers, eq(customers.id, giftCards.customerId))
            .where(conditions.length > 0 ? and(...conditions) : undefined)
            .orderBy(desc(giftCards.createdAt), desc(giftCards.id))
            .limit(limit + 1),
    ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
        items: page.map((row) => toSummary(row, now)),
        nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
        ...capTotal(Number(counted[0]?.count ?? 0)),
    };
}

/** Outstanding liability per currency: Σ balance of active, unexpired cards. */
export async function giftCardLiabilitySummary(
    db: Database,
): Promise<Array<{ currencyCode: string; balanceMinor: number; cards: number }>> {
    const now = nowSeconds();
    const rows = await db.select({
        currencyCode: giftCards.currencyCode,
        balanceMinor: sql<number>`coalesce(sum(${giftCards.balanceMinor}), 0)`,
        cards: sql<number>`count(*)`,
    })
        .from(giftCards)
        .where(and(
            eq(giftCards.status, "active"),
            sql`${giftCards.balanceMinor} > 0`,
            sql`(${giftCards.expiresAt} IS NULL OR ${giftCards.expiresAt} > ${now})`,
        ))
        .groupBy(giftCards.currencyCode)
        .all();
    return rows.map((row) => ({
        currencyCode: row.currencyCode,
        balanceMinor: Number(row.balanceMinor),
        cards: Number(row.cards),
    }));
}

const TRANSACTION_PAGE = 200;

export async function getGiftCardForStaff(
    db: Database,
    giftCardId: string,
): Promise<{ giftCard: StaffGiftCardDetail; transactions: StaffGiftCardTransaction[] }> {
    const issuer = alias(user, "issuer");
    const row = await db.select({
        ...summaryColumns,
        note: giftCards.note,
        message: giftCards.message,
        sourceOrderId: giftCards.sourceOrderId,
        sourceOrderNumber: orders.orderNumber,
        issuedByUserId: giftCards.issuedByUserId,
        issuedByName: issuer.name,
    })
        .from(giftCards)
        .leftJoin(customers, eq(customers.id, giftCards.customerId))
        .leftJoin(orders, eq(orders.id, giftCards.sourceOrderId))
        .leftJoin(issuer, eq(issuer.id, giftCards.issuedByUserId))
        .where(eq(giftCards.id, giftCardId))
        .get();
    if (!row) throw new NotFoundError("Gift card not found.");

    const actor = alias(user, "actor");
    const transactions = await db.select({
        id: giftCardTransactions.id,
        kind: giftCardTransactions.kind,
        amountMinor: giftCardTransactions.amountMinor,
        balanceAfterMinor: giftCardTransactions.balanceAfterMinor,
        orderId: giftCardTransactions.orderId,
        orderNumber: orders.orderNumber,
        actorType: giftCardTransactions.actorType,
        actorId: giftCardTransactions.actorId,
        actorName: actor.name,
        reason: giftCardTransactions.reason,
        createdAt: giftCardTransactions.createdAt,
    })
        .from(giftCardTransactions)
        .leftJoin(orders, eq(orders.id, giftCardTransactions.orderId))
        .leftJoin(actor, and(eq(giftCardTransactions.actorType, "admin"), eq(actor.id, giftCardTransactions.actorId)))
        .where(eq(giftCardTransactions.giftCardId, giftCardId))
        .orderBy(desc(giftCardTransactions.createdAt), desc(giftCardTransactions.id))
        .limit(TRANSACTION_PAGE)
        .all();

    return {
        giftCard: {
            ...toSummary(row),
            note: row.note,
            message: row.message,
            recipientEmail: row.recipientEmail,
            recipientPhone: row.recipientPhone,
            sourceOrder: row.sourceOrderId ? { id: row.sourceOrderId, orderNumber: row.sourceOrderNumber ?? null } : null,
            issuedBy: row.issuedByUserId ? { id: row.issuedByUserId, name: row.issuedByName ?? "" } : null,
        },
        transactions: transactions.map((transaction) => ({
            id: transaction.id,
            kind: transaction.kind as GiftCardTransactionKind,
            amountMinor: transaction.amountMinor,
            balanceAfterMinor: transaction.balanceAfterMinor,
            orderId: transaction.orderId,
            orderNumber: transaction.orderNumber ?? null,
            actorType: transaction.actorType as StaffGiftCardTransaction["actorType"],
            actorId: transaction.actorId ?? null,
            actorName: transaction.actorType === "admin" ? transaction.actorName ?? null : null,
            reason: transaction.reason,
            createdAt: transaction.createdAt,
        })),
    };
}

export async function getStaffGiftCardSummary(db: Database, giftCardId: string): Promise<StaffGiftCardSummary> {
    const row = await db.select(summaryColumns)
        .from(giftCards)
        .leftJoin(customers, eq(customers.id, giftCards.customerId))
        .where(eq(giftCards.id, giftCardId))
        .get();
    if (!row) throw new NotFoundError("Gift card not found.");
    return toSummary(row);
}

/**
 * Staff balance adjustment: one `adjust` transaction with a required reason,
 * idempotent by request key (a retry adds nothing). The ledger guard refuses
 * an adjustment below zero.
 */
const GIFT_CARD_VERSION_CONFLICT = "gift_card_version_conflict";

export type GiftCardAdjustmentInput = {
    giftCardId: string;
    amountMinor: number;
    reason: string;
    requestKey: string;
    /** The staff member who acts; null when an app does (`appId`). */
    actorUserId: string | null;
    /** The app that acts: recorded as itself (`app:<id>`), never as the admin who approved it. */
    appId?: string | null;
    /** The card's `version` the caller read: a card changed since is refused (409) in the same batch, writing nothing. */
    expectedVersion?: number;
    /**
     * Statements committed with a new adjustment only, never on a replay
     * (an app's daily value guard, `buildAppGiftCardValueStatements`).
     */
    extraStatements?: readonly BatchItem<"sqlite">[];
};

/**
 * Every read and refusal of a balance adjustment, writing nothing: a retry of
 * one that already landed replays it; otherwise the reason, amount, key and
 * the balance it would leave are checked. An agent's adjustment is prepared
 * before the merchant is asked to approve it.
 */
export async function prepareGiftCardAdjustment(db: Database, input: GiftCardAdjustmentInput) {
    const reason = input.reason.normalize("NFC").trim();
    if (!reason || [...reason].length > 500) throw new ValidationError("Give a reason for the adjustment (up to 500 characters).");
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor === 0 || Math.abs(input.amountMinor) > GIFT_CARD_MAX_AMOUNT_MINOR) {
        throw new ValidationError("Enter an amount to add or remove.");
    }
    const requestKey = input.requestKey.trim();
    if (requestKey.length < 8 || requestKey.length > 128) throw new ValidationError("A request key is required.");
    const idempotencyKey = `adjust:${(await giftCardIdFromRequestKey("adjust", requestKey)).slice(3)}`;
    const actor = giftCardWriteActor(input);
    if (!actor.id) throw new ValidationError("Sign in again to manage gift cards.");
    const readLanded = () => db.select({
        giftCardId: giftCardTransactions.giftCardId, actorType: giftCardTransactions.actorType, actorId: giftCardTransactions.actorId,
        amountMinor: giftCardTransactions.amountMinor, reason: giftCardTransactions.reason,
    })
        .from(giftCardTransactions).where(eq(giftCardTransactions.idempotencyKey, idempotencyKey)).get();
    /**
     * A retry of an adjustment that already landed moves nothing again; the
     * key belongs to who adjusted under it and to that card, so another
     * caller's or another card's adjustment under the same key is refused.
     */
    const replayLanded = (landed: { giftCardId: string; actorType: string; actorId: string | null; amountMinor: number; reason: string | null }) => {
        if (landed.giftCardId !== input.giftCardId || landed.actorType !== actor.type || landed.actorId !== actor.id
            || landed.amountMinor !== input.amountMinor || landed.reason !== reason) {
            throw giftCardKeyReused("adjustment");
        }
        return landed.giftCardId;
    };
    const [card, landedBefore] = await Promise.all([
        db.select({ id: giftCards.id, balanceMinor: giftCards.balanceMinor })
            .from(giftCards).where(eq(giftCards.id, input.giftCardId)).get(),
        readLanded(),
    ]);
    if (!card) throw new NotFoundError("Gift card not found.");
    // A retry of an adjustment that already landed replays it, before any balance check.
    if (landedBefore) return { kind: "replay" as const, giftCardId: replayLanded(landedBefore) };
    if (card.balanceMinor + input.amountMinor < 0) {
        throw new ValidationError("A gift card balance can't go below zero.");
    }
    return { kind: "adjust" as const, card, reason, idempotencyKey, actor, readLanded, replayLanded };
}

export async function adjustGiftCardBalance(
    db: Database,
    input: GiftCardAdjustmentInput,
): Promise<StaffGiftCardSummary> {
    const plan = await prepareGiftCardAdjustment(db, input);
    if (plan.kind === "replay") return getStaffGiftCardSummary(db, plan.giftCardId);
    const { card, reason, idempotencyKey, actor, readLanded } = plan;
    const replayLanded = async (landed: Parameters<typeof plan.replayLanded>[0]) => getStaffGiftCardSummary(db, plan.replayLanded(landed));
    const versionGuard = input.expectedVersion === undefined ? [] : [buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${giftCards} WHERE ${giftCards.id} = ${card.id} AND ${giftCards.version} = ${input.expectedVersion}
    )`, GIFT_CARD_VERSION_CONFLICT)];
    try {
        await safeBatch(db, [...holdRows(db, giftCards, card.id), ...versionGuard, ...(input.extraStatements ?? []), ...buildGiftCardTransactionInsert(db, {
            giftCardId: card.id,
            kind: "adjust",
            amountMinor: input.amountMinor,
            idempotencyKey,
            actor,
            reason,
        })] as never);
    } catch (error) {
        if (isGiftCardIdempotencyConflict(error)) {
            const landed = await readLanded();
            if (landed) return replayLanded(landed);
            throw error;
        }
        if (isBatchGuardError(error, GIFT_CARD_VERSION_CONFLICT)) {
            // A repeat of an adjustment that already landed (it moved the version) replays it.
            const landed = await readLanded();
            if (landed) return replayLanded(landed);
            throw new ConflictError("This gift card changed since you read it. Read it again and retry with its version.");
        }
        if (isGiftCardLedgerError(error)) throw new ConflictError("The balance changed. Reload the gift card and try again.");
        throw error;
    }
    return getStaffGiftCardSummary(db, card.id);
}

/** A card whose message can be sent again: it exists and is switched on. */
export async function readSendableGiftCard(db: Database, giftCardId: string): Promise<StaffGiftCardSummary> {
    const card = await getStaffGiftCardSummary(db, giftCardId);
    if (card.status !== "active") throw new ValidationError("Enable the gift card before sending it again.");
    return card;
}

export interface GiftCardUpdateInput {
    giftCardId: string;
    version: number;
    status?: GiftCardStatus;
    expiresAt?: number | null;
    customerId?: string | null;
    note?: string | null;
    /**
     * An app's write (security audit S2): the owner of a card with a
     * balance never changes, since the owner can reveal its code. Checked
     * in the update itself, so a card funded meanwhile is refused too.
     */
    ownerFixedWhileFunded?: boolean;
}

/** Every read and refusal of a gift card edit, writing nothing: the columns it would change. */
export async function prepareGiftCardUpdate(db: Database, input: GiftCardUpdateInput) {
    const changes: Partial<typeof giftCards.$inferInsert> = {};
    if (input.status !== undefined) changes.status = input.status;
    if (input.expiresAt !== undefined) changes.expiresAt = input.expiresAt;
    if (input.note !== undefined) {
        const note = input.note?.normalize("NFC").trim() || null;
        if (note && [...note].length > 500) throw new ValidationError("Notes can be up to 500 characters.");
        changes.note = note;
    }
    if (input.customerId !== undefined) {
        if (input.customerId) {
            const customer = await db.select({ id: customers.id }).from(customers)
                .where(and(eq(customers.id, input.customerId), sql`${customers.deletedAt} IS NULL`)).get();
            if (!customer) throw new ValidationError("That customer doesn't exist.");
        }
        changes.customerId = input.customerId;
    }
    /** Why the card as it is now does not take the edit: gone, changed since it was read, or its owner is fixed. */
    const assertTakesEdit = async () => {
        const current = await db.select({ version: giftCards.version, balanceMinor: giftCards.balanceMinor, customerId: giftCards.customerId })
            .from(giftCards).where(eq(giftCards.id, input.giftCardId)).get();
        if (!current) throw new NotFoundError("Gift card not found.");
        if (Object.keys(changes).length === 0) return;
        if (current.version !== input.version) throw new ConflictError("This gift card changed since you opened it. Reload it and try again.");
        if (input.ownerFixedWhileFunded && changes.customerId !== undefined && current.balanceMinor !== 0 && current.customerId !== changes.customerId) {
            throw new ForbiddenError("An app can't change who owns a gift card that still has a balance: the owner can see its code. Ask the store's staff to move it.");
        }
    };
    await assertTakesEdit();
    return { changes, assertTakesEdit };
}

/**
 * Status, expiry, owner and note, under optimistic concurrency (`version`;
 * every ledger row also bumps it). Never touches the balance or the code.
 */
export async function updateGiftCardForStaff(db: Database, input: GiftCardUpdateInput): Promise<StaffGiftCardSummary> {
    const { changes, assertTakesEdit } = await prepareGiftCardUpdate(db, input);
    if (Object.keys(changes).length === 0) return getStaffGiftCardSummary(db, input.giftCardId);
    const nextOwner = changes.customerId;
    const ownerGuard = input.ownerFixedWhileFunded && nextOwner !== undefined
        ? or(eq(giftCards.balanceMinor, 0), nextOwner === null ? isNull(giftCards.customerId) : eq(giftCards.customerId, nextOwner))
        : undefined;
    const updated = await db.update(giftCards)
        .set({ ...changes, version: sql`${giftCards.version} + 1`, updatedAt: sql`unixepoch()` })
        .where(and(eq(giftCards.id, input.giftCardId), eq(giftCards.version, input.version), ownerGuard))
        .returning({ id: giftCards.id });
    if (updated.length === 0) {
        await assertTakesEdit();
        throw new ConflictError("This gift card changed since you opened it. Reload it and try again.");
    }
    return getStaffGiftCardSummary(db, input.giftCardId);
}

/** Cards one check opens: after a change of key, those sold under the earlier one stand among the first. */
const CARDS_A_KEY_IS_TRIED_ON = 20;

/**
 * Whether this key opens the store's gift cards that still hold money; null
 * when there is none. Its answer is false after the installed key was
 * replaced, while putting the earlier one back still saves every card.
 */
export async function liveGiftCardOpens(db: Database, credentialEncryptionKey: string): Promise<boolean | null> {
    // Word for word the condition of gift_cards_live_idx.
    const cards = await db.select({ sealed: giftCards.codeCiphertext }).from(giftCards)
        .where(sql`${giftCards.status} = 'active' AND ${giftCards.balanceMinor} > 0`)
        .limit(CARDS_A_KEY_IS_TRIED_ON).all();
    if (cards.length === 0) return null;
    const keys = await deriveGiftCardKeys(credentialEncryptionKey);
    return Promise.all(cards.map(({ sealed }) => decryptGiftCardCode(keys, sealed))).then(() => true, () => false);
}
