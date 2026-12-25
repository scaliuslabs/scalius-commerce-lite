// The list of addresses that said no to marketing. A person's "no" belongs to
// the address, not to a customer record: records merge, change their number and
// are imported again, and none of that is a "yes". One row per address and
// channel, written by the person (a signed link, an account that proved the
// address) or staff, taken away only by them (`MAY_UNDO_OPT_OUT`), and read by
// everything that would subscribe or send. It keeps the address itself while
// its person is a customer, and after an erasure (or a delete for good) only a keyed digest
// (`contactMark`), so whoever reads the list asks for both. Rotating
// SCALIUS_SECRET makes the digests unknowable; the readable rows stay.
import type { Database } from "@scalius/database/client";
import { marketingOptOuts } from "@scalius/database/schema";
import type { MarketingChannel, MarketingConsentSource } from "@scalius/shared/customer-marketing";
import { hmacSha256Hex } from "@scalius/shared/hash";
import { deriveRuntimeSecret, readMasterSecret, type MasterSecretEnvironment } from "@scalius/shared/runtime-secrets";
import { ServiceUnavailableError } from "@scalius/core/errors";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";

/**
 * A keyed digest of an address: enough to know it again, nothing to read it
 * from. The list keeps it for an erased person's.
 */
export async function contactMark(env: MasterSecretEnvironment, contact: string): Promise<string> {
    const master = readMasterSecret(env);
    if (!master) throw new ServiceUnavailableError("Marketing links are unavailable right now.");
    return (await hmacSha256Hex(await deriveRuntimeSecret(master, "marketing-contact-mark"), contact)).slice(0, 32);
}

/** How an address can stand on the list: as itself, or as its digest. */
export type OptOutKeys = readonly [contact: string, mark: string];

export async function optOutKeys(env: MasterSecretEnvironment, contact: string): Promise<OptOutKeys> {
    return [contact, await contactMark(env, contact)];
}

/** Whether an address (its `optOutKeys`, or a column that holds one) said no on this channel. */
export function optedOutSql(channel: MarketingChannel, contact: OptOutKeys | SQL): SQL {
    const keys = Array.isArray(contact) ? sql`${contact[0]}, ${contact[1]}` : contact;
    return sql`EXISTS (SELECT 1 FROM marketing_opt_outs AS said_no WHERE said_no.contact IN (${keys}) AND said_no.channel = ${channel})`;
}

const rowOf = (channel: MarketingChannel, keys: OptOutKeys) => and(inJsonArray(marketingOptOuts.contact, keys), eq(marketingOptOuts.channel, channel))!;

export async function hasOptedOut(db: Database, env: MasterSecretEnvironment, channel: MarketingChannel, contact: string): Promise<boolean> {
    return await db.select({ contact: marketingOptOuts.contact }).from(marketingOptOuts)
        .where(rowOf(channel, await optOutKeys(env, contact))).limit(1).get() !== undefined;
}

/**
 * Puts an address on the list; one already there stays as it is. With its `mark`
 * it is written as that while no customer has the address: the person whose link
 * said it was erased since, and nothing readable of them may come back.
 */
export function addOptOutStatement(db: Database, input: { contact: string; mark?: string; channel: MarketingChannel; source: MarketingConsentSource; at: number }) {
    const { contact, mark, channel, source, at } = input;
    return db.insert(marketingOptOuts).select(sql`SELECT CASE WHEN ${mark === undefined ? sql`1 = 1` : sql`EXISTS (SELECT 1 FROM customers AS holder WHERE holder.phone = ${contact})
            OR EXISTS (SELECT 1 FROM customers AS holder WHERE lower(trim(holder.email)) = ${contact})
            OR EXISTS (SELECT 1 FROM customer_marketing_consents AS holding WHERE holding.contact = ${contact})`}
            THEN CAST(${contact} AS text) ELSE CAST(${mark ?? contact} AS text) END, ${sql.raw(`'${channel}'`)}, ${sql.raw(`'${source}'`)}, ${sql.raw(String(Math.trunc(at)))} WHERE 1 = 1`).onConflictDoNothing();
}

/** Takes an address off the list, only while `where` still holds. */
export function removeOptOutStatement(db: Database, channel: MarketingChannel, keys: OptOutKeys, where: SQL) {
    return db.delete(marketingOptOuts).where(and(rowOf(channel, keys), where));
}

/** Which of these addresses said no, and on which channels. */
export async function readOptOuts(db: Database, env: MasterSecretEnvironment, contacts: readonly string[]): Promise<(channel: string, contact: string) => boolean> {
    if (contacts.length === 0) return () => false;
    const keys = await Promise.all(contacts.map((contact) => optOutKeys(env, contact)));
    const named = new Map(keys.flatMap(([contact, mark]) => [[contact, contact], [mark, contact]] as const));
    const rows = await db.select({ contact: marketingOptOuts.contact, channel: marketingOptOuts.channel }).from(marketingOptOuts)
        .where(inJsonArray(marketingOptOuts.contact, [...named.keys()]));
    const saidNo = new Set(rows.map((row) => `${row.channel} ${named.get(row.contact)}`));
    return (channel, contact) => saidNo.has(`${channel} ${contact}`);
}

/**
 * What an erasure, or deleting customers for good, does to their addresses: each
 * row keeps its "no" under the digest, and the address goes. Nothing (and no key
 * needed) for people who never opted out.
 */
export async function eraseOptOutContacts(db: Database, env: MasterSecretEnvironment, contacts: readonly string[]) {
    if (contacts.length === 0) return [];
    const listed = (await db.selectDistinct({ contact: marketingOptOuts.contact }).from(marketingOptOuts).where(inJsonArray(marketingOptOuts.contact, contacts))).map((row) => row.contact);
    if (listed.length === 0) return [];
    // One bound value however many there are: a bulk delete can name more than D1 binds.
    const marks = JSON.stringify(await Promise.all(listed.map(async (contact) => ({ contact, mark: await contactMark(env, contact) }))));
    return [
        db.insert(marketingOptOuts).select(sql`SELECT json_extract(marked.value, '$.mark'), ${marketingOptOuts.channel}, ${marketingOptOuts.source}, ${marketingOptOuts.createdAt}
            FROM json_each(${marks}) AS marked INNER JOIN ${marketingOptOuts} ON ${marketingOptOuts.contact} = json_extract(marked.value, '$.contact') WHERE 1 = 1`).onConflictDoNothing(),
        db.delete(marketingOptOuts).where(inJsonArray(marketingOptOuts.contact, listed)),
    ];
}
