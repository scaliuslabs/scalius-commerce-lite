// One identity rule for the buyer's account and the merchant's customer list.
//
// A phone or email typed at checkout or sign-up is a claim. It is stored on the
// order (and on a new record) but never claims, renames, re-emails or merges an
// existing customer, never moves orders, and never blocks the real owner.
// Only a code-verified identifier links orders to an account or merges records.
//
// Invariant: an order an account owns is also filed under that account
// (orders.customer_id = orders.account_owner_customer_id), so the merchant and
// the buyer always see the same orders.
import { and, eq, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import { safeBatch, type Database } from "@scalius/database/client";
import { phoneOrNull } from "@scalius/shared/customer-auth-policy";
import {
    customerHistory,
    customerMarketingConsentEvents,
    customerMarketingConsents,
    customerTagLinks,
    customers,
    customerAddresses,
    customFieldValues,
    giftCards,
    orderPhoneDoubts,
    orders,
    pluginCustomerRoles,
} from "@scalius/database/schema";

export type CustomerKind = "account" | "guest" | "merchant";

/**
 * How the dashboard titles a customer: an account or a merchant-made customer
 * by its name; a checkout-made guest record by its phone, because different
 * people can order with one phone and none of them owns the record.
 */
export function customerKind(row: { accountClaimedAt: unknown; origin: string | null | undefined }): CustomerKind {
    if (row.accountClaimedAt) return "account";
    return row.origin === "merchant" ? "merchant" : "guest";
}

export interface OrderContact {
    /** Null for a contact without a phone (a digital or service order); email then identifies it. */
    phone: string | null;
    email?: string | null;
}

export interface ContactCustomerCandidate {
    id: string;
    /** Null for a record without a phone. */
    phone: string | null;
    email: string | null;
    accountClaimedAt: Date | null;
    phoneVerifiedAt: Date | null;
    emailVerifiedAt: Date | null;
}

export interface OrderCustomerChoice {
    /** Customer the merchant files the order under. */
    customerId: string;
    /** Set when a verified contact on the order belongs to an account. */
    accountOwnerCustomerId: string | null;
    /** Which verified contact filed the order under that account. */
    linkedBy: VerifiedContact | null;
}

export type VerifiedContact = "email" | "phone";

/** How a contact is shown before it is proven: "r•••@example.com", "01•••••678". */
export function maskContact(method: "email" | "phone", target: string): string {
    if (method === "email") {
        const [local = "", domain = ""] = target.split("@");
        return `${local.slice(0, 1)}•••@${domain}`;
    }
    const digits = target.replace(/\D/g, "");
    const local = digits.startsWith("880") ? `0${digits.slice(3)}` : digits;
    return `${local.slice(0, 2)}•••••${local.slice(-3)}`;
}

export function normalizeContactEmail(email: string | null | undefined): string | null {
    const normalized = email?.trim().toLowerCase();
    return normalized || null;
}

/**
 * A record without a phone (`NO_PHONE`). Written out, not bound: only then does every
 * provider read the partial unique index of e-mail keyed records.
 */
const withoutPhone = (phone: SQL | typeof customers.phone = customers.phone) => sql`${phone} = ''`;

/**
 * The one active guest record of a contact (unique; never an account): keyed
 * by its phone, or by its email when it has no phone (migration 0117). A
 * contact with neither matches nothing.
 */
export function guestRecordForContact(contact: OrderContact): SQL {
    const phone = phoneOrNull(contact.phone);
    if (phone) return and(eq(customers.phone, phone), isNull(customers.accountClaimedAt), isNull(customers.deletedAt))!;
    const email = normalizeContactEmail(contact.email);
    if (!email) return sql`0`;
    return and(
        withoutPhone(),
        sql`lower(${customers.email}) = ${email}`,
        isNull(customers.accountClaimedAt),
        isNull(customers.deletedAt),
    )!;
}

/** A record's phone is its own: an account proved it, or a guest record is keyed by it. An account can carry one it only typed. */
export const phoneIsTheirs = (): SQL =>
    or(and(isNotNull(customers.phoneVerifiedAt), isNotNull(customers.accountClaimedAt)), isNull(customers.accountClaimedAt))!;

/** The same of a record's e-mail. */
export const emailIsTheirs = (): SQL =>
    or(and(isNotNull(customers.emailVerifiedAt), isNotNull(customers.accountClaimedAt)), isNull(customers.accountClaimedAt))!;

/**
 * The only rows a guest order's contact can resolve to: the account that
 * proved this phone, the account that proved this email, and the one guest
 * record keyed by this phone (or, without a phone, by this email).
 * Batchable (one read in the checkout batch).
 */
export function selectContactCustomerCandidates(db: Database, contact: OrderContact) {
    const email = normalizeContactEmail(contact.email);
    const phone = phoneOrNull(contact.phone);
    // Each match leads with its own indexed equality and carries `deleted_at`
    // itself: a shared `deleted_at IS NULL` beside the OR let SQLite (no D1
    // statistics) walk a `deleted_at` index over every customer instead.
    const live = isNull(customers.deletedAt);
    const matches: SQL[] = phone
        ? [
            and(eq(customers.phone, phone), live, phoneIsTheirs())!,
        ]
        : [];
    if (email) {
        matches.push(and(
            sql`lower(${customers.email}) = ${email}`,
            isNotNull(customers.emailVerifiedAt),
            isNotNull(customers.accountClaimedAt),
            live,
        )!);
    }
    // Without a phone, the email's phoneless guest record (never one with a phone).
    if (!phone && email) {
        matches.push(and(withoutPhone(), sql`lower(${customers.email}) = ${email}`, isNull(customers.accountClaimedAt), live)!);
    }
    if (matches.length === 0) matches.push(sql`0`);
    return db
        .select({
            id: customers.id,
            name: customers.name,
            origin: customers.origin,
            phone: customers.phone,
            email: customers.email,
            accountClaimedAt: customers.accountClaimedAt,
            phoneVerifiedAt: customers.phoneVerifiedAt,
            emailVerifiedAt: customers.emailVerifiedAt,
        })
        .from(customers)
        .where(or(...matches));
}

/**
 * The customer a contact belongs to (`chooseOrderCustomer`), or null. Whatever
 * is filed under, sent to or named for the person behind a phone or an e-mail
 * finds them here (or by the same choice over a read of its own): a second way
 * would find an account that only typed it (`contact-owner.test.ts`).
 */
export async function findContactCustomer(db: Database, contact: OrderContact) {
    const candidates = await selectContactCustomerCandidates(db, contact);
    const chosen = chooseOrderCustomer(candidates, contact);
    return candidates.find((row) => row.id === chosen?.customerId) ?? null;
}

/**
 * Verified phone owner, then verified email owner (Shopify files guest orders
 * under the customer who owns the contact), then the phone's guest record.
 * Null means a new guest record is created from the order's contact.
 */
export function chooseOrderCustomer(
    candidates: readonly ContactCustomerCandidate[],
    contact: OrderContact,
): OrderCustomerChoice | null {
    const email = normalizeContactEmail(contact.email);
    const phone = phoneOrNull(contact.phone);
    const byPhone = phone
        ? candidates.find((row) => row.accountClaimedAt && row.phoneVerifiedAt && row.phone === phone)
        : undefined;
    if (byPhone) return { customerId: byPhone.id, accountOwnerCustomerId: byPhone.id, linkedBy: "phone" };
    const byEmail = email
        ? candidates.find((row) => row.accountClaimedAt && row.emailVerifiedAt && normalizeContactEmail(row.email) === email)
        : undefined;
    if (byEmail) return { customerId: byEmail.id, accountOwnerCustomerId: byEmail.id, linkedBy: "email" };
    // The guest record keyed by the phone; without one, the phoneless record keyed by the email.
    const guest = candidates.find((row) => !row.accountClaimedAt && (phone
        ? row.phone === phone
        : phoneOrNull(row.phone) === null && email !== null && normalizeContactEmail(row.email) === email));
    return guest ? { customerId: guest.id, accountOwnerCustomerId: null, linkedBy: null } : null;
}

/**
 * After an account proves an email/phone: unowned orders placed with that
 * verified contact join the account on both sides (merchant and buyer). Every
 * order that leaves another record is written to both change logs with the
 * contact that proved it. A guest record's other orders stay where they are
 * (a phone can be shared, so nothing about them is shown to the account).
 *
 * A record left with no orders is retired and marked merged, and what the store
 * knows about it joins the account: its tags, custom fields and consent (with its
 * history). The record keyed by the proven contact (an imported customer, a
 * newsletter reader) joins the same way with no order at all, and only such a
 * record brings its gift cards, tax exemption, app roles and, when staff made it,
 * its addresses. A record staff made or named merges only by the contact it is
 * keyed by: its tags may grant prices or paying later. Returns the ordered
 * statements for the caller's batch; empty when nothing is verified.
 */
export function buildVerifiedContactOrderLink(
    db: Database,
    input: { customerId: string; email?: string | null; phone?: string | null },
) {
    const joining = joiningContactOrders(input);
    if (!joining) return [];
    const { joins, phoneMatch } = joining;
    const leaves = and(joins, isNotNull(orders.customerId), ne(orders.customerId, input.customerId))!;
    const via = phoneMatch ? sql`CASE WHEN ${phoneMatch} THEN 'phone' ELSE 'email' END` : sql`'email'`;
    // Records whose every order is about to join the account, and the proven contact's own with none left: they are merged into it.
    // Start from the contact index even without planner statistics; CROSS JOIN keeps SQLite
    // from scanning every live customer. Aliases must be spelled out in raw SQL.
    const mergingGuestIds = sql`SELECT "merging_guest"."id" FROM ${orders} CROSS JOIN "customers" AS "merging_guest"
        WHERE ${joins} AND "merging_guest"."id" = ${orders.customerId}
          AND "merging_guest"."account_claimed_at" IS NULL AND "merging_guest"."deleted_at" IS NULL
          AND "merging_guest"."phone_unconfirmed" = 0
          AND ("merging_guest"."origin" <> 'merchant' OR ${keyedByProvenContact(sql.raw('"merging_guest"'), input)})
          AND NOT EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.customerId} = "merging_guest"."id" AND CASE WHEN (${joins}) THEN 0 ELSE 1 END = 1)
        UNION ${joiningRecords(input, joins)}`;

    // One statement decides what merges and retires it; what the store knows about those records
    // then follows them. The orders move last: the statements before read where they were.
    const at = Math.floor(Date.now() / 1000);
    const retiredIds = sql`SELECT "retired"."id" FROM "customers" AS "retired"
        WHERE "retired"."merged_into_customer_id" = ${input.customerId} AND +"retired"."deleted_at" = ${at}`;
    return [
        movedOrderHistory(db, {
            changeType: "order_moved_out",
            owner: customers,
            ownerId: sql`${orders.customerId}`,
            relatedId: sql`${input.customerId}`,
            join: eq(customers.id, orders.customerId),
            where: leaves,
            via,
        }),
        movedOrderHistory(db, {
            changeType: "order_moved_in",
            owner: account,
            ownerId: sql`${input.customerId}`,
            relatedId: sql`${orders.customerId}`,
            join: eq(account.id, input.customerId),
            where: leaves,
            via,
        }),
        // Guest records whose every order is about to join the account.
        db.update(customers)
            .set({ deletedAt: sql`${at}`, mergedIntoCustomerId: input.customerId, updatedAt: sql`unixepoch()` })
            // Keep a target-row guard for PostgreSQL's concurrent-update recheck without
            // inviting SQLite to scan the deleted_at index instead of these IDs.
            .where(sql`${customers.id} IN (${mergingGuestIds}) AND COALESCE(${customers.accountClaimedAt}, ${customers.deletedAt}) IS NULL`),
        ...carryMergedGuestFacts(db, input.customerId, retiredIds),
        ...carryMergedGuestValue(db, input, retiredIds),
        // Its order statistics (segments read them) follow the orders, by trigger.
        db.update(orders)
            .set({ customerId: input.customerId, accountOwnerCustomerId: input.customerId, updatedAt: sql`unixepoch()` })
            .where(joins),
    ];
}

/**
 * An order placed with this phone, for the buyer who proved it: one whose own
 * number is in doubt (`orderPhoneDoubts`) may be a stranger's, and is not. Whatever
 * shows or gives an order to a buyer by its phone asks this (contact-owner.test.ts).
 */
export function orderPhoneIs(phone: string): SQL {
    return sql`(${orders.customerPhone} = ${phone} AND NOT ${orderPhoneDoubted()})`;
}

/** Whether the order's own phone may be somebody else's. */
export function orderPhoneDoubted(): SQL {
    return sql`EXISTS (SELECT 1 FROM order_phone_doubts AS doubted WHERE doubted.order_id = "orders"."id")`;
}

/** The order's phone is in doubt: it copies a record's that is. */
export function doubtOrderPhone(db: Database, orderId: string) {
    return db.insert(orderPhoneDoubts).values({ orderId }).onConflictDoNothing();
}

/** The number of these orders is a person's word now: typed again, or confirmed. */
export function trustOrderPhones(db: Database, orderIds: SQL) {
    return db.delete(orderPhoneDoubts).where(sql`${orderPhoneDoubts.orderId} IN (${orderIds})`);
}

/**
 * Unowned live orders placed with a verified contact (the orders a link
 * moves), or null without a verified contact. Each contact match leads with
 * its own contact index.
 */
function joiningContactOrders(input: { email?: string | null; phone?: string | null }) {
    const phone = phoneOrNull(input.phone);
    const email = normalizeContactEmail(input.email);
    const phoneMatch = phone ? orderPhoneIs(phone) : null;
    const emailMatch = email ? sql`lower(trim(${orders.customerEmail})) = ${email}` : null;
    const contactMatch = [phoneMatch, emailMatch].filter((match): match is SQL => match !== null);
    if (contactMatch.length === 0) return null;
    const joiningOrder = (match: SQL) => sql`${orders.accountOwnerCustomerId} IS NULL AND ${orders.deletedAt} IS NULL AND ${match}`;
    // With both contacts, an OR can choose a scan of all live orders without statistics.
    // UNION keeps each proven contact on its own index and deduplicates shared matches.
    const joins = contactMatch.length === 1 ? joiningOrder(contactMatch[0]!)
        : sql`CASE WHEN ${orders.accountOwnerCustomerId} IS NULL AND ${orders.deletedAt} IS NULL THEN 1 ELSE 0 END = 1
            AND ${orders.id} IN (${sql.join(contactMatch.map((match) => sql`SELECT ${orders.id} FROM ${orders} WHERE ${joiningOrder(match)}`), sql` UNION `)})`;
    return { joins, phoneMatch };
}

/** The records keyed by a proven contact (`guestRecordForContact`), their number confirmed, that no order would stay behind in. */
function joiningRecords(input: { email?: string | null; phone?: string | null }, joins: SQL): SQL {
    const keys = [
        ...(phoneOrNull(input.phone) ? [guestRecordForContact({ phone: input.phone! })] : []),
        ...(normalizeContactEmail(input.email) ? [guestRecordForContact({ phone: null, email: input.email })] : []),
    ];
    return sql.join(keys.map((key) => sql`SELECT ${customers.id} FROM ${customers} WHERE ${key}
        AND ${customers.phoneUnconfirmed} = 0
        AND NOT EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.customerId} = ${customers.id} AND CASE WHEN (${joins}) THEN 0 ELSE 1 END = 1)`), sql` UNION ALL `);
}

/**
 * One indexed read of whether any order or record would join: most sign-ins and
 * order pages have none, and skip the link batch. Null without a verified contact.
 */
export function joiningContactProbe(db: Database, input: { email?: string | null; phone?: string | null }) {
    const joining = joiningContactOrders(input);
    return joining && db.select({ id: sql<string>`joining.id`.as("id") })
        .from(sql`(SELECT ${orders.id} FROM ${orders} WHERE ${joining.joins} UNION ALL ${joiningRecords(input, joining.joins)}) AS joining`)
        .limit(1);
}

const account = alias(customers, "account");

/**
 * What the merchant knows about a guest record merged into an account comes
 * with it: its tags and customer custom fields (the account's own win), and
 * its marketing consent. Per channel the latest consent wins, and every
 * consent event moves to the account, so the audit trail stays whole. A moved
 * consent row keeps its state and address (no new event, no outbox fact), and
 * reads compare its address with the account's as for any customer.
 * Statements for the merge batch, after the record is retired.
 */
function carryMergedGuestFacts(db: Database, accountId: string, retiredIds: SQL) {
    return [
        db.insert(customerTagLinks).select(db.select({
            customerId: sql<string>`${accountId}`.as("customer_id"),
            tag: customerTagLinks.tag,
            createdAt: customerTagLinks.createdAt,
        }).from(customerTagLinks).where(sql`${customerTagLinks.customerId} IN (${retiredIds})`)).onConflictDoNothing(),
        db.insert(customFieldValues).select(db.select({
            definitionId: customFieldValues.definitionId,
            ownerType: customFieldValues.ownerType,
            ownerId: sql<string>`${accountId}`.as("owner_id"),
            value: customFieldValues.value,
            updatedAt: customFieldValues.updatedAt,
        }).from(customFieldValues).where(and(
            eq(customFieldValues.ownerType, "customer"),
            sql`${customFieldValues.ownerId} IN (${retiredIds})`,
        ))).onConflictDoNothing(),
        db.update(customerMarketingConsentEvents)
            .set({ customerId: accountId })
            .where(sql`${customerMarketingConsentEvents.customerId} IN (${retiredIds})`),
        // The account's consent gives way to a guest record's newer one...
        db.delete(customerMarketingConsents).where(and(
            eq(customerMarketingConsents.customerId, accountId),
            sql`EXISTS (SELECT 1 FROM "customer_marketing_consents" AS "guest_consent"
                WHERE "guest_consent"."customer_id" IN (${retiredIds})
                  AND "guest_consent"."channel" = ${customerMarketingConsents.channel}
                  AND "guest_consent"."updated_at" > ${customerMarketingConsents.updatedAt})`,
        )),
        // ...and the newest guest consent of each channel the account has none for moves to it.
        db.update(customerMarketingConsents).set({ customerId: accountId }).where(and(
            sql`${customerMarketingConsents.customerId} IN (${retiredIds})`,
            sql`${customerMarketingConsents.customerId} = (SELECT "guest_consent"."customer_id" FROM "customer_marketing_consents" AS "guest_consent"
                WHERE "guest_consent"."customer_id" IN (${retiredIds})
                  AND "guest_consent"."channel" = ${customerMarketingConsents.channel}
                ORDER BY "guest_consent"."updated_at" DESC, "guest_consent"."customer_id" DESC LIMIT 1)`,
            sql`NOT EXISTS (SELECT 1 FROM "customer_marketing_consents" AS "account_consent"
                WHERE "account_consent"."customer_id" = ${accountId}
                  AND "account_consent"."channel" = ${customerMarketingConsents.channel})`,
        )),
        // The others gave way: a retired record keeps none, since its log is the account's now.
        // What an address refused is on its own list (marketing-opt-outs.ts).
        db.delete(customerMarketingConsents).where(sql`${customerMarketingConsents.customerId} IN (${retiredIds})`),
    ];
}

/**
 * Whether a guest record is keyed by a contact the account proved
 * (`guestRecordForContact`). Anyone can place an order with someone else's
 * phone and their own email, so what lets a buyer spend or pay less moves only
 * with such a record.
 */
function keyedByProvenContact(alias: SQL, input: { email?: string | null; phone?: string | null }): SQL {
    const phone = phoneOrNull(input.phone);
    const email = normalizeContactEmail(input.email);
    return sql`(${or(
        phone ? sql`${alias}."phone" = ${phone}` : undefined,
        email ? sql`(${withoutPhone(sql`${alias}."phone"`)} AND lower(${alias}."email") = ${email})` : undefined,
    )!})`;
}

/**
 * What a merged record brings only when it is keyed by the proven contact: its
 * gift cards (their owner can read their codes), app roles and tax exemption,
 * and the addresses of a record staff made or imported (a guest record's came
 * with an order anyone could place).
 */
function carryMergedGuestValue(db: Database, input: { customerId: string; email?: string | null; phone?: string | null }, retiredIds: SQL) {
    const proven = (columns: SQL, also: SQL = sql``) => sql`SELECT ${columns} FROM "customers" AS "keyed_guest"
        WHERE "keyed_guest"."id" IN (${retiredIds}) AND ${keyedByProvenContact(sql.raw('"keyed_guest"'), input)} ${also}`;
    const exempt = sql`AND "keyed_guest"."tax_exempt" = 1`;
    const staffMade = proven(sql`"keyed_guest"."id"`, sql`AND "keyed_guest"."origin" = 'merchant'`);
    // The account's own default stays; without one, the first of the arriving defaults is it.
    const keepsDefault = (column: SQL) => sql`CASE WHEN ${column} = 1
        AND NOT EXISTS (SELECT 1 FROM "customer_addresses" AS "own" WHERE "own"."customer_id" = ${input.customerId} AND "own".${column} = 1)
        AND ${customerAddresses.id} = (SELECT min("arriving"."id") FROM "customer_addresses" AS "arriving" WHERE "arriving"."customer_id" IN (${staffMade}) AND "arriving".${column} = 1)
        THEN 1 ELSE 0 END`;
    return [
        db.update(customerAddresses)
            .set({
                customerId: input.customerId,
                isDefault: keepsDefault(sql.raw('"is_default"')) as SQL<boolean>,
                isDefaultBilling: keepsDefault(sql.raw('"is_default_billing"')) as SQL<boolean>,
                updatedAt: sql`unixepoch()`,
            })
            .where(sql`${customerAddresses.customerId} IN (${staffMade})`),
        db.insert(pluginCustomerRoles).select(db.select({
            pluginId: pluginCustomerRoles.pluginId,
            customerId: sql<string>`${input.customerId}`.as("customer_id"),
            role: pluginCustomerRoles.role,
            ref: pluginCustomerRoles.ref,
            grantedAt: pluginCustomerRoles.grantedAt,
        }).from(pluginCustomerRoles).where(sql`${pluginCustomerRoles.customerId} IN (${proven(sql`"keyed_guest"."id"`)})`)).onConflictDoNothing(),
        db.update(giftCards)
            .set({ customerId: input.customerId, version: sql`${giftCards.version} + 1`, updatedAt: sql`unixepoch()` })
            .where(sql`${giftCards.customerId} IN (${proven(sql`"keyed_guest"."id"`)})`),
        // An account that is exempt already keeps its own certificate.
        db.update(customers)
            .set({
                taxExempt: true,
                taxExemptionId: sql`(${proven(sql`"keyed_guest"."tax_exemption_id"`, sql`${exempt} ORDER BY "keyed_guest"."tax_exemption_id" IS NULL, "keyed_guest"."id" LIMIT 1`)})`,
                updatedAt: sql`unixepoch()`,
            })
            .where(and(
                eq(customers.id, input.customerId),
                eq(customers.taxExempt, false),
                sql`EXISTS (${proven(sql`1`, exempt)})`,
            )),
    ];
}

/** A snapshot of the customer's current contact, for one change-log row (addresses live in the address book). */
function customerSnapshot(owner: typeof customers | typeof account) {
    return {
        name: owner.name,
        email: owner.email,
        phone: owner.phone,
    };
}

// A statement prefix plus its source row keeps multi-order inserts unique on every provider.
const historyId = (rowId: SQL) => sql<string>`${`chist_${nanoid()}_`} || ${rowId}`.as("id");

/** One change-log row per moving order on one side, with that record's current details. */
function movedOrderHistory(
    db: Database,
    input: {
        changeType: "order_moved_in" | "order_moved_out";
        owner: typeof customers | typeof account;
        ownerId: SQL;
        relatedId: SQL;
        join: SQL;
        where: SQL;
        via: SQL;
    },
) {
    return db.insert(customerHistory).select(db.select({
        id: historyId(sql`${orders.id}`),
        customerId: sql<string>`${input.ownerId}`.as("customer_id"),
        ...customerSnapshot(input.owner),
        changeType: sql<string>`${input.changeType}`.as("change_type"),
        orderId: orders.id,
        relatedCustomerId: sql<string>`${input.relatedId}`.as("related_customer_id"),
        verifiedContact: sql<string>`${input.via}`.as("verified_contact"),
        actor: sql<string>`'buyer'`.as("actor"),
        actorId: sql<string | null>`NULL`.as("actor_id"),
        createdAt: sql<number>`unixepoch()`.as("created_at"),
    }).from(orders).innerJoin(input.owner, input.join).where(input.where));
}

/**
 * The account's change-log row for a signed-out order filed straight to it at
 * checkout because its email/phone was verified ("Order #1091 linked by
 * verified email").
 */
export function linkedOrderHistory(db: Database, input: { accountId: string; orderId: string; via: VerifiedContact }) {
    return db.insert(customerHistory).select(db.select({
        id: historyId(sql`${customers.id}`),
        customerId: customers.id,
        ...customerSnapshot(customers),
        changeType: sql<string>`'order_linked'`.as("change_type"),
        orderId: sql<string>`${input.orderId}`.as("order_id"),
        relatedCustomerId: sql<string | null>`NULL`.as("related_customer_id"),
        verifiedContact: sql<string>`${input.via}`.as("verified_contact"),
        actor: sql<string>`'buyer'`.as("actor"),
        actorId: sql<string | null>`NULL`.as("actor_id"),
        createdAt: sql<number>`unixepoch()`.as("created_at"),
    }).from(customers).where(eq(customers.id, input.accountId)));
}

/** The account's "signed up with a verified email/phone" row, from its details as saved in the same batch. */
export function signedUpHistory(db: Database, input: { accountId: string; via: VerifiedContact }) {
    return db.insert(customerHistory).select(db.select({
        id: historyId(sql`${customers.id}`),
        customerId: customers.id,
        ...customerSnapshot(customers),
        changeType: sql<string>`'signed_up'`.as("change_type"),
        orderId: sql<string | null>`NULL`.as("order_id"),
        relatedCustomerId: sql<string | null>`NULL`.as("related_customer_id"),
        verifiedContact: sql<string>`${input.via}`.as("verified_contact"),
        actor: sql<string>`'buyer'`.as("actor"),
        actorId: sql<string | null>`NULL`.as("actor_id"),
        createdAt: sql<number>`unixepoch()`.as("created_at"),
    }).from(customers).where(eq(customers.id, input.accountId)));
}

/** The buyer moved their sign-in phone to a number they proved (with a code to the identity they signed in with). */
export function phoneChangedHistory(db: Database, input: { accountId: string }) {
    return db.insert(customerHistory).select(db.select({
        id: historyId(sql`${customers.id}`),
        customerId: customers.id,
        ...customerSnapshot(customers),
        changeType: sql<string>`'updated'`.as("change_type"),
        orderId: sql<string | null>`NULL`.as("order_id"),
        relatedCustomerId: sql<string | null>`NULL`.as("related_customer_id"),
        verifiedContact: sql<string>`'phone'`.as("verified_contact"),
        actor: sql<string>`'buyer'`.as("actor"),
        actorId: sql<string | null>`NULL`.as("actor_id"),
        createdAt: sql<number>`unixepoch()`.as("created_at"),
    }).from(customers).where(eq(customers.id, input.accountId)));
}

/** Links a signed-in account's verified contacts: the orders placed with them and the records keyed by them (any device). */
export async function linkVerifiedContactOrders(db: Database, customerId: string): Promise<void> {
    const account = await db
        .select({
            email: customers.email,
            phone: customers.phone,
            emailVerifiedAt: customers.emailVerifiedAt,
            phoneVerifiedAt: customers.phoneVerifiedAt,
        })
        .from(customers)
        .where(and(eq(customers.id, customerId), isNull(customers.deletedAt)))
        .get();
    if (!account) return;
    const contact = {
        customerId,
        email: account.emailVerifiedAt ? account.email : null,
        phone: account.phoneVerifiedAt ? account.phone : null,
    };
    // An order placed after the probe links on the next view (or at checkout,
    // when its contact is already verified).
    const probe = joiningContactProbe(db, contact);
    if (!probe || !await probe.get()) return;
    await safeBatch(db, buildVerifiedContactOrderLink(db, contact) as unknown as Parameters<typeof safeBatch>[1]);
}
