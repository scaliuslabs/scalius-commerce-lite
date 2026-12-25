// What an app's service messages (all but marketing) keep to: whom they may
// reach by customer, and how many one app sends one person in a day
// (`PLUGIN_MESSAGE_LIMITS.personPerDay`). A person is their contact, so a
// customer, an order and an address of theirs count as one. The row
// (`utils/send-limit.ts`) names the contact only by a digest keyed with the
// store's credential key: a bare hash of a phone number is the number to
// whoever tries them all. It ends a day after the last message, or with the
// person's erasure.
import type { Database } from "@scalius/database/client";
import { customerOrderStats, customers, pluginInstallations, systemKv } from "@scalius/database/schema";
import { hmacSha256Hex } from "@scalius/shared/hash";
import { compactPhone, normalizeBdMobile } from "@scalius/shared/phone-input";
import { PLUGIN_MESSAGE_LIMITS } from "@scalius/shared/plugins/messaging";
import { and, count, gt, sql, type SQL } from "drizzle-orm";
import { ServiceUnavailableError } from "@scalius/core/errors";
import { qualifiedColumn } from "../../utils/qualified-column";
import type { SendWindow } from "../../utils/send-limit";
import { startsWithText } from "../../utils/text-match";

/**
 * Whether the store has dealt with this customer (1 or 0), for a statement that
 * reads `customers`: staff added them, they have an account, or they placed an
 * order. A record a checkout or a newsletter form made is only what somebody
 * typed: writing to it first is marketing. A merged record had orders, which
 * its account holds now. A customer without a count placed none.
 */
export function dealtWithSql(): SQL<number> {
  return sql<number>`(CASE WHEN ${customers.origin} <> 'order' OR ${customers.accountClaimedAt} IS NOT NULL OR ${customers.mergedIntoCustomerId} IS NOT NULL
    OR EXISTS (SELECT 1 FROM ${customerOrderStats} WHERE ${customerOrderStats.customerId} = ${qualifiedColumn(customers.id)} AND ${customerOrderStats.ordersCount} > 0) THEN 1 ELSE 0 END)`;
}

const PREFIX = "app-day:";
const DAY = 24 * 60 * 60;

/** One name for a contact however it is written: a send has the number as the gateway takes it (+880…), an erasure as the order kept it (01…). */
const contactName = (contact: string): string =>
  contact.includes("@") ? contact.trim().toLowerCase() : normalizeBdMobile(contact) ?? compactPhone(contact);

function digestOf(credentialKey: string | undefined, contact: string): Promise<string> {
  if (!credentialKey?.trim()) throw new ServiceUnavailableError("The store's credential key is missing.");
  return hmacSha256Hex(credentialKey.trim(), `app-message-contact:${contactName(contact)}`);
}

/** The day of one app and one contact (an e-mail address or a phone, in any spelling). */
export const appMessageDay = async (credentialKey: string | undefined, pluginId: string, contact: string): Promise<SendWindow> =>
  ({ key: `${PREFIX}${pluginId}:${await digestOf(credentialKey, contact)}`, seconds: DAY });

/** How many people had the day's last message this app may send them. */
export async function countPeopleAtAppMessageLimit(db: Database, pluginId: string, now = Math.floor(Date.now() / 1000)): Promise<number> {
  const row = await db.select({ people: count() }).from(systemKv).where(and(
    startsWithText(systemKv.key, `${PREFIX}${pluginId}:`),
    gt(systemKv.expiresAt, now),
    sql`json_array_length(${systemKv.value}) >= ${PLUGIN_MESSAGE_LIMITS.personPerDay}`,
  )).get();
  return Number(row?.people ?? 0);
}

/** Forgets these contacts in every app's count, for the erasure's batch. Without the key no message was counted. */
export async function forgetAppMessageDays(db: Database, credentialKey: string | undefined, contacts: readonly string[]) {
  if (!credentialKey?.trim() || contacts.length === 0) return [];
  const digests = JSON.stringify(await Promise.all(contacts.map((contact) => digestOf(credentialKey, contact))));
  return [db.delete(systemKv).where(sql`${systemKv.key} IN (
    SELECT ${PREFIX} || ${pluginInstallations.pluginId} || ':' || person.value FROM ${pluginInstallations} CROSS JOIN json_each(${digests}) AS person)`)];
}
