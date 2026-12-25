// Customer import. A customer is matched by phone (the identity in
// Bangladesh; an account that proved the phone wins over a guest record),
// then by e-mail. A row whose e-mail belongs to a customer with another
// phone is refused rather than merged into the wrong person.
//
// Modes:
// - create: new customers only; a matched customer is skipped.
// - upsert: also fills what a matched customer is missing (a name that is
//   still just the phone, an e-mail, an empty address book) and adds tags. It never
//   overwrites what the customer already has and never removes anything.
//
// Marketing consent is recorded only for a channel the file says yes to,
// with source `import`, the importing staff member as actor, and the file's
// own wording as the note (the consent module's audit trigger keeps it). A
// "no" or a blank is never turned into an unsubscribe, so an import cannot
// undo a consent the buyer gave in the store; nor can a "yes" undo an
// opt-out, and the row says so.
//
// All writes of a request go to D1 as one batch; if that batch fails, each
// customer is written on its own so one bad row cannot sink the others.

import type { Database } from "@scalius/database/client";
import { safeBatch } from "@scalius/database/client";
import { CUSTOMER_ADDRESS_ID_PREFIX, customerAddresses, customerHistory, customerMarketingConsents, customerTagLinks, customers, firstCustomerAddressId } from "@scalius/database/schema";
import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { CUSTOMER_TAGS_PER_CUSTOMER_MAX, MARKETING_CONTACT_CHANNELS } from "@scalius/shared/customer-marketing";
import type { CustomerImportBatch, CustomerImportItem } from "@scalius/shared/store-transfer/customers";
import { readPhoneReading } from "../settings";
import {
  readOptOuts,
  chooseOrderCustomer,
  customerAddressColumns,
  insertCustomer,
  isSignInChangedError,
  resolveAddressFromRows,
  writeCustomerWhere,
  writeSignIn,
  type AddressValidationError,
} from "../customers";
import {
  type ConsentChange,
  type ConsentRuntime,
  type MarketingLinkEnv,
  prepareConsentChanges,
  type PreparedConsentChanges,
  readConsentChangeResults,
} from "../customer-marketing";
import { ImportBudget, isWorkerLimitError } from "./budget";

export type CustomerImportStatus = "created" | "updated" | "unchanged" | "skipped" | "failed" | "would_create" | "would_update" | "would_skip";

export interface CustomerImportIssue {
  code: string;
  message: string;
  field?: string;
}

export interface CustomerImportResult {
  ref: string;
  status: CustomerImportStatus;
  customerId: string | null;
  /** Channels this row subscribed (a dry run: would subscribe). */
  subscribed: (typeof MARKETING_CONTACT_CHANNELS)[number][];
  issues: CustomerImportIssue[];
}

export interface CustomerImportResponse {
  results: CustomerImportResult[];
  /** Items handled; send `items.slice(processed)` again when it is short. */
  processed: number;
  stoppedEarly: boolean;
}

export interface CustomerImportContext {
  actorId?: string | null;
  env: MarketingLinkEnv;
  /** Where consent confirmations would be sent (imports subscribe directly, so none are). */
  send?: ConsentRuntime["send"];
  budget?: ImportBudget;
}

type Existing = {
  id: string;
  name: string;
  email: string | null;
  /** Null for a customer without a phone (matched by email only). */
  phone: string | null;
  /** The customer has a saved address (an import fills an empty address book only). */
  hasAddress: number;
  accountClaimedAt: Date | null;
  phoneVerifiedAt: Date | null;
  emailVerifiedAt: Date | null;
  /** The version of how it signs in, as read: an email filled in names it. */
  signInVersion: number;
};

type PlannedWrite = {
  index: number;
  statements: unknown[];
  consent: PreparedConsentChanges | null;
  status: "created" | "updated";
};

const lower = (value: string | null | undefined) => value?.trim().toLowerCase() ?? null;

async function readExisting(db: Database, env: CustomerImportContext["env"], items: readonly CustomerImportItem[]) {
  const phones = [...new Set(items.map((item) => item.phone))];
  const emails = [...new Set(items.flatMap((item) => item.email ? [item.email.toLowerCase()] : []))];
  const columns = {
    id: customers.id,
    name: customers.name,
    email: customers.email,
    phone: customers.phone,
    // Qualified: drizzle leaves a one-table select's columns bare, and a bare name binds inside the subquery first.
    hasAddress: sql<number>`EXISTS (SELECT 1 FROM customer_addresses AS imported_book WHERE imported_book.customer_id = "customers"."id")`,
    accountClaimedAt: customers.accountClaimedAt,
    phoneVerifiedAt: customers.phoneVerifiedAt,
    emailVerifiedAt: customers.emailVerifiedAt,
    signInVersion: customers.signInVersion,
  };
  const [phoneRows, emailRows, ownOptOuts, saidNo] = await Promise.all([
    db.select(columns).from(customers).where(and(
      sql`${customers.phone} IN (SELECT value FROM json_each(${JSON.stringify(phones)}))`,
      // `+`: a live-customer filter, never the index (without statistics SQLite
      // would walk every live customer on the deleted_at index instead).
      sql`+${customers.deletedAt} IS NULL`,
    )),
    emails.length === 0 ? [] : db.select(columns).from(customers).where(and(
      // A bare `value`: a CAST on the right-hand side keeps SQLite off the expression index.
      sql`lower(trim(${customers.email})) IN (SELECT value FROM json_each(${JSON.stringify(emails)}))`,
      sql`+${customers.deletedAt} IS NULL`,
    )),
    // For the report; the write itself refuses them too (`subscribeStatement`).
    db.select({ customerId: customerMarketingConsents.customerId, channel: customerMarketingConsents.channel }).from(customerMarketingConsents).where(and(
      sql`${customerMarketingConsents.customerId} IN (SELECT holder.id FROM customers AS holder WHERE holder.phone IN (SELECT value FROM json_each(${JSON.stringify(phones)})))`,
      eq(customerMarketingConsents.state, "unsubscribed"),
    )),
    // Only the contacts the file would subscribe.
    readOptOuts(db, env, [...new Set(items.flatMap(({ marketing, phone, email }) => [
      ...(marketing.sms || marketing.whatsapp ? [phone] : []), ...(marketing.email && email ? [email.toLowerCase()] : []),
    ]))]),
  ]);
  const holders = new Map<string | null, Existing[]>();
  for (const row of phoneRows) holders.set(row.phone, [...(holders.get(row.phone) ?? []), row]);
  // The account that proved the phone, else the phone's guest record; never an account that only typed it.
  const byPhone = new Map<string, Existing>(phones.flatMap((phone) => {
    const rows = holders.get(phone) ?? [];
    const chosen = chooseOrderCustomer(rows, { phone });
    const row = rows.find((candidate) => candidate.id === chosen?.customerId);
    return row ? [[phone, row]] : [];
  }));
  const byEmail = new Map<string, Existing[]>();
  for (const row of emailRows) {
    const key = lower(row.email)!;
    byEmail.set(key, [...(byEmail.get(key) ?? []), row]);
  }
  /** An opt-out that keeps this record from being subscribed there: the address's, or the record's own. */
  const optedOutOf = (channel: string, contact: string, recordId: string | null) =>
    saidNo(channel, contact) || ownOptOuts.some((row) => row.channel === channel && row.customerId === recordId);
  return { byPhone, byEmail, optedOutOf };
}

function displayName(item: CustomerImportItem): string {
  return item.name?.trim() || item.phone;
}

function consentChanges(item: CustomerImportItem, actorId: string | null, recordEmail: string | null, optedOut: (channel: string, contact: string) => boolean): { changes: Array<ConsentChange & { channel: (typeof MARKETING_CONTACT_CHANNELS)[number] }>; skipped: CustomerImportIssue[] } {
  const note = (item.consentEvidence ?? "Marked as subscribed in the imported file").slice(0, 500);
  const author = { source: "import" as const, actor: "staff" as const, actorId, note };
  const changes: Array<ConsentChange & { channel: (typeof MARKETING_CONTACT_CHANNELS)[number] }> = [];
  const skipped: CustomerImportIssue[] = [];
  if (item.marketing.email) {
    if (recordEmail && item.email && lower(recordEmail) === lower(item.email)) {
      changes.push({ ...author, channel: "email", action: "subscribe", contact: item.email.toLowerCase() });
    } else {
      skipped.push({ code: "email_consent_skipped", message: "Email marketing was not recorded: the customer's saved email is different from the file's.", field: "email" });
    }
  }
  if (item.marketing.sms) changes.push({ ...author, channel: "sms", action: "subscribe", contact: item.phone });
  if (item.marketing.whatsapp) changes.push({ ...author, channel: "whatsapp", action: "subscribe", contact: item.phone });
  const kept = changes.filter((change) => change.action === "subscribe" && optedOut(change.channel, change.contact));
  if (kept.length === 0) return { changes, skipped };
  skipped.push({ code: "opted_out", message: `Marketing by ${kept.map((change) => change.channel).join(", ")} was not turned on: this customer opted out.` });
  return { changes: changes.filter((change) => !kept.includes(change)), skipped };
}

/**
 * The default-address insert of an imported address. A file has no
 * Bangladesh City/Thana ids, so an address that breaks its country's rules is
 * kept, marked validation_skipped; a missing country is Bangladesh's.
 */
function importedAddressStatement(
  db: Database,
  customerId: string,
  address: CustomerImportItem["address"],
  options: { newRecord: boolean },
) {
  if (!address) return null;
  let resolved;
  try {
    resolved = resolveAddressFromRows(address, [], { skipValidation: true });
  } catch (error) {
    // Only a value too long for its field (or an unknown country) is refused outright: leave the address out.
    if ((error as AddressValidationError).issues) return null;
    throw error;
  }
  return db.insert(customerAddresses).values({
    // A new record's address is part of its creation; an existing record's is an update.
    id: options.newRecord ? firstCustomerAddressId(customerId) : `${CUSTOMER_ADDRESS_ID_PREFIX}${nanoid()}`,
    customerId,
    isDefault: true,
    ...customerAddressColumns(resolved),
    createdAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  });
}

/** Adds tags (never removes), keeping the customer within the per-customer limit. */
function tagStatement(db: Database, customerId: string, tags: readonly string[]) {
  const tagsJson = JSON.stringify(tags);
  return db.insert(customerTagLinks).select(db.select({
    customerId: sql<string>`${customerId}`.as("customer_id"),
    tag: sql<string>`tag_list.value`.as("tag"),
    createdAt: sql<number>`unixepoch()`.as("created_at"),
  }).from(sql`json_each(${tagsJson}) AS tag_list`).where(sql`(
      SELECT count(*) FROM ${customerTagLinks} AS existing WHERE existing.customer_id = ${customerId}
    ) + ${tags.length} <= ${CUSTOMER_TAGS_PER_CUSTOMER_MAX}`)).onConflictDoNothing();
}

/** Applies (or dry-runs) one batch of customers. */
export async function importCustomers(
  db: Database,
  batch: CustomerImportBatch,
  context: CustomerImportContext,
): Promise<CustomerImportResponse> {
  const budget = context.budget ?? new ImportBudget();
  const actorId = context.actorId ?? null;
  const [existing, phoneReading] = await Promise.all([readExisting(db, context.env, batch.items), readPhoneReading(db)]);
  const results: CustomerImportResult[] = [];
  const writes: PlannedWrite[] = [];
  let stoppedEarly = false;

  for (const [index, item] of batch.items.entries()) {
    if (budget.exhausted()) {
      stoppedEarly = true;
      break;
    }
    const result: CustomerImportResult = { ref: item.ref, status: "failed", customerId: null, subscribed: [], issues: [] };
    results.push(result);
    try {
      validateAndFormatPhone(item.phone, phoneReading);
    } catch (error) {
      result.issues.push({ code: "phone_not_accepted", message: error instanceof Error ? error.message : "This phone number is not accepted.", field: "phone" });
      continue;
    }
    const match = existing.byPhone.get(item.phone);
    const emailOwners = item.email ? existing.byEmail.get(item.email.toLowerCase()) ?? [] : [];
    // An e-mail's own guest record (a newsletter reader) has no phone to differ from; an account's e-mail counts once it proved it.
    const emailConflict = emailOwners.find((owner) => owner.phone !== item.phone && (owner.accountClaimedAt ? owner.emailVerifiedAt : owner.phone));
    if (!match && emailConflict) {
      result.status = batch.dryRun ? "would_skip" : "skipped";
      result.customerId = emailConflict.id;
      result.issues.push({ code: "email_belongs_to_other_phone", message: `This email belongs to a customer with another phone (${emailConflict.phone}).`, field: "email" });
      continue;
    }

    if (match) {
      result.customerId = match.id;
      if (batch.mode === "create") {
        result.status = batch.dryRun ? "would_skip" : "skipped";
        result.issues.push({ code: "already_exists", message: "A customer with this phone is already in the store." });
        continue;
      }
      const updates: Partial<Pick<Existing, "name" | "email">> = {};
      const name = displayName(item);
      if ((!match.name.trim() || match.name === match.phone) && name !== match.phone) updates.name = name;
      if (!match.email && item.email && !emailConflict) updates.email = item.email;
      const addressStatement = Number(match.hasAddress) === 1 ? null : importedAddressStatement(db, match.id, item.address, { newRecord: false });
      const recordEmail = updates.email ?? match.email;
      const { changes, skipped } = consentChanges(item, actorId, recordEmail, (channel, contact) => existing.optedOutOf(channel, contact, match.id));
      result.issues.push(...skipped);
      const hasChanges = Object.keys(updates).length > 0 || addressStatement !== null || item.tags.length > 0 || changes.length > 0;
      if (!hasChanges || batch.dryRun) {
        result.status = !hasChanges ? (batch.dryRun ? "would_skip" : "unchanged") : "would_update";
        result.subscribed = changes.map((change) => change.channel);
        continue;
      }
      const statements: unknown[] = [];
      if (Object.keys(updates).length > 0) {
        // A filled email is a contact of how the customer signs in: the write names the version read.
        statements.push(...(updates.email
          ? writeSignIn(db, match, updates, sql`${customers.email} IS NULL`)
          : [writeCustomerWhere(db, sql`${customers.id} = ${match.id}`, { ...(updates.name ? { name: updates.name } : {}), updatedAt: sql`unixepoch()` })]));
        statements.push(db.insert(customerHistory).values({
          id: `hist_${nanoid()}`,
          customerId: match.id,
          name: updates.name ?? match.name,
          email: recordEmail,
          phone: match.phone,
          changeType: "updated",
          actor: "staff",
          actorId,
          createdAt: sql`unixepoch()`,
        }));
      }
      if (addressStatement) statements.push(addressStatement);
      if (item.tags.length > 0) statements.push(tagStatement(db, match.id, item.tags));
      const consent = changes.length > 0
        ? await prepareConsentChanges(db, { customerId: match.id, changes, env: context.env, offset: statements.length })
        : null;
      if (consent) statements.push(...consent.statements);
      writes.push({ index, statements, consent, status: "updated" });
      continue;
    }

    // A new customer.
    const { changes, skipped } = consentChanges(item, actorId, item.email, (channel, contact) => existing.optedOutOf(channel, contact, null));
    result.issues.push(...skipped);
    if (batch.dryRun) {
      result.status = "would_create";
      result.subscribed = changes.map((change) => change.channel);
      continue;
    }
    const customerId = `cust_${nanoid()}`;
    result.customerId = customerId;
    const name = displayName(item);
    const statements: unknown[] = [
      insertCustomer(db, {
        id: customerId,
        name,
        email: item.email,
        phone: item.phone,
        origin: "merchant",
        createdAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
      }),
      db.insert(customerHistory).values({
        id: `hist_${nanoid()}`,
        customerId,
        name,
        email: item.email,
        phone: item.phone,
        changeType: "created",
        actor: "staff",
        actorId,
        createdAt: sql`unixepoch()`,
      }),
    ];
    const addressStatement = importedAddressStatement(db, customerId, item.address, { newRecord: true });
    if (addressStatement) statements.push(addressStatement);
    if (item.tags.length > 0) statements.push(tagStatement(db, customerId, item.tags));
    const consent = changes.length > 0
      ? await prepareConsentChanges(db, { customerId, changes, env: context.env, offset: statements.length })
      : null;
    if (consent) statements.push(...consent.statements);
    writes.push({ index, statements, consent, status: "created" });
  }

  const commit = async (planned: readonly PlannedWrite[]) => {
    const outcome = await safeBatch(db, planned.flatMap((write) => write.statements) as Parameters<typeof safeBatch>[1]) as unknown[];
    let offset = 0;
    for (const write of planned) {
      const result = results[write.index]!;
      result.status = write.status;
      if (write.consent) {
        result.subscribed = readConsentChangeResults(write.consent, outcome.slice(offset, offset + write.statements.length))
          .filter((change) => change.changed)
          .map((change) => change.channel).filter((channel): channel is (typeof MARKETING_CONTACT_CHANNELS)[number] => channel !== "push");
        if (context.send && write.consent.outboxIds.length > 0) await context.send(write.consent.outboxIds);
      }
      offset += write.statements.length;
    }
  };
  const handBack = (fromIndex: number): CustomerImportResponse => {
    results.splice(fromIndex);
    return { results, processed: results.length, stoppedEarly: true };
  };
  if (writes.length > 0) {
    try {
      await commit(writes);
    } catch (error) {
      // Nothing of the batch committed. Out of queries: hand the writes back.
      if (isWorkerLimitError(error)) return handBack(writes[0]!.index);
      for (const write of writes) {
        try {
          await commit([write]);
        } catch (single) {
          if (isWorkerLimitError(single)) return handBack(write.index);
          const result = results[write.index]!;
          const message = single instanceof Error ? single.message : String(single);
          result.status = "failed";
          if (write.status === "created") result.customerId = null;
          result.issues.push({
            code: "write_failed",
            message: /customers_(guest_phone|verified_phone|verified_email)/i.test(message)
              ? "Another customer with this phone or email was saved at the same time. Import the file again."
              : isSignInChangedError(single)
                ? "This customer's phone or email changed while the file was imported. Import the file again."
                : "The customer could not be saved.",
          });
        }
      }
    }
  }
  return { results, processed: results.length, stoppedEarly };
}
