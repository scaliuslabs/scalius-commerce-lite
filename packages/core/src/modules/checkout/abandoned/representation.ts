// Abandoned checkouts as apps and webhooks see them (`EVENT_REPRESENTATION_SCHEMAS.checkout`),
// read for a page of ids in one batch: the snapshot rows, and the live
// customer records of the snapshots' phones and e-mails with their marketing consents
// (every list bound as one JSON value). Money comes out in minor units of
// the page's currency (the store's when an older snapshot did not say).
// The recovery link is signed only when the caller passes the runtime.

import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { abandonedCheckouts, customerMarketingConsents, customers } from "@scalius/database/schema";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { readSavedCart, type SavedCartLine, type SavedCartProperty } from "@scalius/shared/saved-cart";
import { buildEventRepresentation, type EventRepresentation } from "@scalius/shared/events";
import { allProtectedData } from "@scalius/shared/plugins/protected-data";
import { filterNull, inJsonArray } from "../../../utils/in-json-array";
import { normalizeContactEmail } from "../../customers";
import { readStoreCurrency } from "../../markets";
import { checkoutRecoveryLink, type CheckoutRecoveryEnv } from "./recovery";

/** Checkouts one read takes: a page of a list (D1 binds the list as one value). */
export const ABANDONED_CHECKOUT_REPRESENTATIONS_MAX = 90;

export interface CheckoutRecoveryRuntime {
  env: CheckoutRecoveryEnv;
  storefrontUrl: string | null | undefined;
}

type Snapshot = Record<string, unknown>;

const record = (value: unknown): Snapshot | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Snapshot : null);
const string = (value: unknown, max = 500): string | null => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
const iso = (value: Date | null | undefined): string | null => (value && Number.isFinite(value.getTime()) ? value.toISOString() : null);

function parse(json: string): Snapshot {
  try {
    return record(JSON.parse(json)) ?? {};
  } catch {
    return {};
  }
}

/** A snapshot's major-unit amount in minor units (never negative, never past the money bound). */
function minor(value: unknown, places: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(MAX_MINOR_AMOUNT, Math.round(value * 10 ** places))
    : 0;
}

/** The checkout's lines, as apps and webhooks read them. */
function lines(items: readonly SavedCartLine[], places: number): EventRepresentation<"checkout">["lines"] {
  return items.map((item) => {
    const unitPriceMinor = minor(item.price, places);
    return {
      productId: item.id,
      variantId: item.variantId ?? null,
      title: item.name,
      options: (item.options ?? []).map(({ name, label }) => ({ name, value: label })),
      quantity: item.quantity,
      unitPriceMinor,
      totalMinor: Math.min(MAX_MINOR_AMOUNT, unitPriceMinor * item.quantity),
    };
  });
}

/** These checkouts, in the order asked; unknown ids (recovered or cleaned up) are left out. */
export async function readAbandonedCheckoutRepresentations(
  db: Database,
  ids: readonly string[],
  runtime?: CheckoutRecoveryRuntime,
): Promise<EventRepresentation<"checkout">[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  if (unique.length > ABANDONED_CHECKOUT_REPRESENTATIONS_MAX) throw new RangeError(`Read at most ${ABANDONED_CHECKOUT_REPRESENTATIONS_MAX} checkouts at once.`);
  const rows = await db.select().from(abandonedCheckouts).where(inJsonArray(abandonedCheckouts.id, unique));
  if (rows.length === 0) return [];
  const phones = [...new Set(rows.flatMap((row) => row.customerPhone ? [row.customerPhone] : []))];
  const typedEmails = new Map(rows.map((row) => [row.id, normalizeContactEmail(string(parse(row.checkoutData).customerEmail, 320))]));
  const emails = [...new Set([...typedEmails.values()].filter((email) => email !== null))];
  const [store, people] = await Promise.all([
    readStoreCurrency(db),
    phones.length + emails.length === 0 ? Promise.resolve([]) : db.select({
      id: customers.id,
      phone: customers.phone,
      email: customers.email,
      claimed: sql<number>`${customers.accountClaimedAt} IS NOT NULL`,
      emailProven: sql<number>`${customers.emailVerifiedAt} IS NOT NULL`,
      channel: customerMarketingConsents.channel,
      state: customerMarketingConsents.state,
      source: customerMarketingConsents.source,
      subscribedAt: customerMarketingConsents.subscribedAt,
      reminderSentAt: customerMarketingConsents.reminderSentAt,
    }).from(customers)
      .leftJoin(customerMarketingConsents, eq(customerMarketingConsents.customerId, customers.id))
      // Each contact leads with its own index; a bare `value` keeps the e-mail's expression index.
      .where(and(
        sql`${customers.id} IN (SELECT by_phone.id FROM customers AS by_phone WHERE by_phone.phone IN (SELECT value FROM json_each(${JSON.stringify(phones)}))
          UNION ALL SELECT by_email.id FROM customers AS by_email WHERE lower(trim(by_email.email)) IN (SELECT value FROM json_each(${JSON.stringify(emails)})))`,
        filterNull(customers.deletedAt),
        filterNull(customers.mergedIntoCustomerId),
      )),
  ]);
  type Consent = EventRepresentation<"checkout">["marketingConsents"][number];
  type Person = { id: string; claimed: boolean; consents: Consent[] };
  const persons = new Map<string, Person>();
  // The phone's record as checkout files a guest under it: the unclaimed
  // profile first, else the account (COMMERCE-HOOKS H16).
  const byPhone = new Map<string, Person>();
  // The e-mail's own record: the account that proved it, else its guest
  // record without a phone (where a ticked e-mail box files, `flows.ts`).
  const byEmail = new Map<string, Person>();
  for (const person of people) {
    const claimed = Boolean(Number(person.claimed));
    let entry = persons.get(person.id);
    if (!entry) {
      entry = { id: person.id, claimed, consents: [] };
      persons.set(person.id, entry);
      const phoneHolder = person.phone ? byPhone.get(person.phone) : undefined;
      if (person.phone && (!phoneHolder || (phoneHolder.claimed && !claimed))) byPhone.set(person.phone, entry);
      const email = normalizeContactEmail(person.email);
      if (email && (claimed ? Number(person.emailProven) : !person.phone) && !byEmail.get(email)?.claimed) byEmail.set(email, entry);
    }
    if (person.channel && person.state && person.source) {
      const subscribedAt = person.state === "subscribed" && person.subscribedAt !== null ? new Date(Number(person.subscribedAt) * 1000) : null;
      entry.consents.push({
        channel: person.channel,
        state: person.state,
        source: person.source,
        consentedAt: iso(subscribedAt),
        // An unsubmitted checkout's consent allows one message (the cart reminder).
        messageAllowed: person.state === "subscribed" && !(person.source === "unsubmitted_checkout" && person.reminderSentAt !== null),
      });
    }
  }
  /** Who a message about this checkout goes to: the e-mail's record when only it may be e-mailed, else the phone's. */
  const recipientOf = (row: (typeof rows)[number]): Person | null => {
    const email = typedEmails.get(row.id);
    const phoneRecord = row.customerPhone ? byPhone.get(row.customerPhone) : undefined;
    const emailRecord = email ? byEmail.get(email) : undefined;
    const mayEmail = (person?: Person) => person?.consents.some((consent) => consent.channel === "email" && consent.messageAllowed) ?? false;
    return (mayEmail(emailRecord) && !mayEmail(phoneRecord) ? emailRecord : phoneRecord ?? emailRecord) ?? null;
  };
  const built = await Promise.all(rows.map(async (row) => {
    const snapshot = parse(row.checkoutData);
    const currency = string(snapshot.currency, 3) ?? store.code;
    const places = getDecimalPlaces(currency);
    const presence = string(snapshot.presence, 64);
    const cart = readSavedCart(snapshot.cart);
    const cartLines = lines(cart.items, places);
    const subtotalMinor = Math.min(MAX_MINOR_AMOUNT, cartLines.reduce((sum, line) => sum + line.totalMinor, 0));
    const discountMinor = Math.min(subtotalMinor, minor(cart.discountAmount, places));
    const shipping = record(snapshot.shipping);
    const shippingMinor = shipping && typeof shipping.fee === "number" ? minor(shipping.fee, places) : null;
    const customer = recipientOf(row);
    const link = runtime ? await checkoutRecoveryLink(runtime, { id: row.id, updatedAt: row.updatedAt, presence }) : null;
    return [row.id, buildEventRepresentation("checkout", {
      id: row.id,
      checkoutId: row.checkoutId,
      status: row.abandonedAt ? "abandoned" : "open",
      customerId: customer?.id ?? null,
      name: string(snapshot.customerName, 160),
      email: string(snapshot.customerEmail, 320),
      phone: row.customerPhone ?? null,
      currency,
      presence,
      language: string(snapshot.language, 16),
      lines: cartLines,
      subtotalMinor,
      discountMinor,
      shippingMinor,
      totalMinor: Math.min(MAX_MINOR_AMOUNT, subtotalMinor - discountMinor + (shippingMinor ?? 0)),
      marketingConsents: (customer?.consents ?? []).sort((left, right) => left.channel.localeCompare(right.channel)),
      recoveryUrl: link?.url ?? null,
      recoveryExpiresAt: iso(link?.expiresAt),
      abandonedAt: iso(row.abandonedAt),
      createdAt: iso(row.createdAt) ?? new Date(0).toISOString(),
      updatedAt: iso(row.updatedAt) ?? new Date(0).toISOString(),
    }, allProtectedData())] as const;
  }));
  const byId = new Map(built);
  return unique.flatMap((id) => byId.get(id) ?? []);
}

/**
 * What a valid recovery link puts back in a cart: each line's product,
 * variant, quantity, buyer inputs and purchase options, and the buyer's codes
 * (the store checks and prices all of it again), with the market presence;
 * null for a checkout that is gone.
 */
export async function readAbandonedCheckoutRecovery(db: Database, id: string): Promise<{
  presence: string | null;
  discountCodes: string[];
  lines: Array<{
    productId: string;
    variantId: string | null;
    quantity: number;
    title: string;
    slug: string | null;
    properties: SavedCartProperty[];
    purchaseOptions: string[];
  }>;
} | null> {
  const row = await db.select({ data: abandonedCheckouts.checkoutData }).from(abandonedCheckouts).where(eq(abandonedCheckouts.id, id)).get();
  if (!row) return null;
  const snapshot = parse(row.data);
  const cart = readSavedCart(snapshot.cart);
  return {
    presence: string(snapshot.presence, 64),
    discountCodes: cart.discountCodes,
    lines: cart.items.map((item) => ({
      productId: item.id,
      variantId: item.variantId ?? null,
      quantity: item.quantity,
      title: item.name,
      slug: item.slug ?? null,
      properties: item.properties ?? [],
      purchaseOptions: (item.purchaseOptions ?? []).map((option) => option.id),
    })),
  };
}
