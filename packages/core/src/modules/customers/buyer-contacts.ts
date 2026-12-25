import type { Database } from "@scalius/database/client";
import { customerHistory, customerMarketingConsentEvents, customerMarketingConsents, orders } from "@scalius/database/schema";
import { NO_PHONE } from "@scalius/shared/customer-auth-policy";
import { and, ne, type SQL, type SQLWrapper } from "drizzle-orm";

/**
 * The buyer's own contacts, now and before: the records' email and phone, those
 * their consents, consent log and history name, and their orders' email, phone
 * and WhatsApp. Whatever forgets a person looks for them by these.
 */
export async function buyerContacts(
  db: Database,
  records: ReadonlyArray<{ phone: string | null; email: string | null }>,
  inIds: (column: SQLWrapper) => SQL,
  /** Left out for people without an order. */
  theirOrders?: SQL,
): Promise<string[]> {
  const [onOrders, consented, logged, earlier] = await Promise.all([
    !theirOrders ? [] : db.selectDistinct({ email: orders.customerEmail, phone: orders.customerPhone, whatsapp: orders.customerWhatsapp }).from(orders).where(theirOrders).all(),
    db.selectDistinct({ contact: customerMarketingConsents.contact }).from(customerMarketingConsents)
      .where(and(inIds(customerMarketingConsents.customerId), ne(customerMarketingConsents.channel, "push"))).all(),
    db.selectDistinct({ contact: customerMarketingConsentEvents.contact }).from(customerMarketingConsentEvents)
      .where(and(inIds(customerMarketingConsentEvents.customerId), ne(customerMarketingConsentEvents.channel, "push"))).all(),
    db.selectDistinct({ email: customerHistory.email, phone: customerHistory.phone }).from(customerHistory).where(inIds(customerHistory.customerId)).all(),
  ]);
  const contacts = new Set<string>();
  for (const value of [
    ...[...records, ...earlier].flatMap((row) => [row.email, row.phone]),
    ...onOrders.flatMap((row) => [row.email, row.phone, row.whatsapp]),
    ...[...consented, ...logged].map((row) => row.contact),
  ]) {
    const contact = value?.trim().toLowerCase();
    if (contact && contact !== NO_PHONE) contacts.add(contact);
  }
  return [...contacts];
}
