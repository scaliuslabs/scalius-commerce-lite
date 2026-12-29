// What erasure clears beyond the buyer's own records: the words and contacts
// people left on their orders, returns, messages and shared carts. Money,
// quantities, statuses, choices from a list and ids stay for the books. Every
// statement changes only what still holds such text, so a repeat changes
// nothing. `customer-erasure-columns.d1.test.ts` walks the schema: a new text
// column of a table linked to a buyer is cleared here or named there with the
// reason it stays.
import type { Database } from "@scalius/database/client";
import {
  agentStorefrontContexts,
  analyticsOrderFacts,
  codTracking,
  conversationCartShares,
  customerSessions,
  customerTagLinks,
  customFieldDefinitions,
  customFieldValues,
  deliveryShipments,
  eventOutbox,
  giftCards,
  notificationDeliveryReceipts,
  notificationOutbox,
  orderAmendments,
  orderEvents,
  orderHolds,
  orderItems,
  orderPaymentRecoveryChallenges,
  orderPayments,
  orderReturnCommands,
  orderReturnLines,
  orderReturnReceiptLines,
  orderReturns,
  orders,
  orderSupportRequests,
  orderTagLinks,
  paymentDisputes,
  refundAttempts,
} from "@scalius/database/schema";
import type { CustomFieldType } from "@scalius/shared/custom-fields";
import { ERASED_TEXT } from "@scalius/shared/customer-erasure";
import { REFUND_REASON_CODES } from "@scalius/shared/refund-reasons";
import { LINE_ADJUSTMENT_PROPERTY_KEY, LINE_BUNDLE_PROPERTY_KEY, LINE_PURCHASE_OPTION_PROPERTY_KEY } from "@scalius/shared/line-properties";
import { and, eq, inArray, isNotNull, ne, notInArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

type SQLiteBatchItem = BatchItem<"sqlite">;

/** The rows erasure covers, as conditions (customer-erasure.ts `erasureScope`). */
export interface ErasureTextScope {
  inIds(column: SQLWrapper): SQL;
  orderIdSet(column: SQLWrapper): SQL;
  inTheirConversations(column: SQLWrapper): SQL;
}

/** An order's custom fields of these types hold someone's words; a number, date, flag or reference stays. */
const WORD_FIELD_TYPES = [
  "single_line_text", "multi_line_text", "url", "json", "list.single_line_text", "list.multi_line_text", "list.url",
] as const satisfies readonly CustomFieldType[];

/**
 * The rows of a table that any of these finds, each by its own index:
 * PostgreSQL reads the whole table for an OR of two lookups. At most five (D1's
 * limit of a compound SELECT).
 */
export const foundByAny = (id: SQLiteColumn, ...ways: readonly SQL[]): SQL =>
  sql`${id} IN (${sql.join(ways.map((way) => sql`SELECT ${id} FROM ${id.table} WHERE ${way}`), sql` UNION `)})`;

/** Written, and not yet the marker. */
const holdsText = (column: SQLWrapper): SQL => sql`(${column} IS NOT NULL AND ${column} <> ${ERASED_TEXT})`;

/** Holds a refund reason in someone's own words, not one of the platform's codes. */
const holdsReason = (column: SQLWrapper): SQL => and(holdsText(column), notInArray(column as SQL, [...REFUND_REASON_CODES]))!;

/**
 * An order line's entries, as sold and as an app changed them, without what the buyer typed or uploaded:
 * the entry keeps its label and price ("Engraving, +5.00") and reads the
 * marker, a gift card's recipient included. A choice from a list, a ticked
 * box, a bundle, a purchase option and an add-on's title say what was sold and
 * stay; an add-on's detail lines (an app's text about the choice) go.
 */
function scrubLineEntries(db: Database, scope: ErasureTextScope, stored: "soldProperties" | "answers"): SQLiteBatchItem {
  const column = orderItems[stored];
  const field = (path: string): SQL => sql`json_extract(entry.value, ${sql.raw(`'$.${path}'`)})`;
  const typed = sql`(${field("type")} NOT IN ('select', 'checkbox') AND ${field("key")} NOT IN (${LINE_BUNDLE_PROPERTY_KEY}, ${LINE_PURCHASE_OPTION_PROPERTY_KEY}, ${LINE_ADJUSTMENT_PROPERTY_KEY}))`;
  return db.update(orderItems).set({
    [stored]: sql`(SELECT json_group_array(json(CASE
        WHEN ${typed} THEN json_remove(json_set(entry.value, '$.value', ${ERASED_TEXT}, '$.displayValue', ${ERASED_TEXT}), '$.details')
        ELSE json_remove(entry.value, '$.details') END))
      FROM (SELECT line_entry.value AS value FROM json_each(${column}) AS line_entry ORDER BY CAST(line_entry.key AS INTEGER)) AS entry)`,
  }).where(and(
    scope.orderIdSet(orderItems.orderId),
    isNotNull(column),
    sql`EXISTS (SELECT 1 FROM json_each(${column}) AS entry
      WHERE json_type(entry.value, '$.details') IS NOT NULL
        OR (${typed} AND (${field("value")} <> ${ERASED_TEXT} OR ${field("displayValue")} <> ${ERASED_TEXT})))`,
  )) as unknown as SQLiteBatchItem;
}

/**
 * The order's timeline keeps each line, its kind, time and amounts. Its words
 * go: comments, notes and reasons, the buyer's reason repeated in a request's
 * facts, the fields an app wrote beside its message, and an answer it changed. The platform's own
 * text stays: a refund's reason code, and why stock is held.
 */
function scrubTimeline(db: Database, scope: ErasureTextScope): SQLiteBatchItem {
  const has = (kind: string, path: string): SQL =>
    sql`(${orderEvents.kind} = ${kind} AND json_type(${orderEvents.data}, ${sql.raw(`'${path}'`)}) IS NOT NULL)`;
  const words = and(ne(orderEvents.kind, "stock_held"), sql`CASE WHEN ${orderEvents.kind} = 'refund_recorded' THEN ${holdsReason(orderEvents.body)} ELSE ${holdsText(orderEvents.body)} END`)!;
  return db.update(orderEvents).set({
    body: sql`CASE WHEN ${words} THEN ${ERASED_TEXT} ELSE ${orderEvents.body} END`,
    data: sql`CASE
      WHEN ${has("request_submitted", "$.reason")} THEN json_remove(${orderEvents.data}, '$.reason')
      WHEN ${has("app_event", "$.fields")} THEN json_remove(${orderEvents.data}, '$.fields')
      WHEN ${has("details_edited", "$.answers")} THEN json_remove(${orderEvents.data}, '$.answers')
      ELSE ${orderEvents.data} END`,
  }).where(and(
    scope.orderIdSet(orderEvents.orderId),
    or(words, has("request_submitted", "$.reason"), has("app_event", "$.fields"), has("details_edited", "$.answers")),
  )) as unknown as SQLiteBatchItem;
}

/**
 * Staff's words about the money: a refund's reason that is not one of the
 * platform's codes, on its attempt and in both records' facts, and the note of a
 * payment they recorded. The amount, the
 * method and the provider's or bank's reference stay.
 */
function scrubPaymentWords(db: Database, scope: ErasureTextScope): SQLiteBatchItem[] {
  const fact = (metadata: SQLWrapper, key: "reason" | "note"): SQL =>
    sql`(CASE WHEN json_valid(${metadata}) THEN json_extract(${metadata}, ${sql.raw(`'$.${key}'`)}) END)`;
  const holds = (metadata: SQLWrapper, key: "reason" | "note"): SQL => key === "reason" ? holdsReason(fact(metadata, key)) : holdsText(fact(metadata, key));
  const cleared = (metadata: SQLWrapper): SQL =>
    sql`CASE WHEN ${holds(metadata, "reason")} OR ${holds(metadata, "note")} THEN json_remove(${metadata}, '$.reason', '$.note') ELSE ${metadata} END`;
  return [
    db.update(refundAttempts).set({
      reason: sql`CASE WHEN ${holdsReason(refundAttempts.reason)} THEN ${ERASED_TEXT} ELSE ${refundAttempts.reason} END`,
      metadata: cleared(refundAttempts.metadata),
    }).where(and(scope.orderIdSet(refundAttempts.orderId), or(holdsReason(refundAttempts.reason), holds(refundAttempts.metadata, "reason")))),
    db.update(orderPayments).set({ metadata: cleared(orderPayments.metadata) })
      .where(and(scope.orderIdSet(orderPayments.orderId), or(holds(orderPayments.metadata, "reason"), holds(orderPayments.metadata, "note")))),
  ] as unknown as SQLiteBatchItem[];
}

/**
 * The record of a message sent to the buyer, or about a gift card of theirs,
 * keeps when and how it went out. Whom it went to goes: the masked address,
 * its plain hash (a phone number is found again by trying them all), the key
 * that contains that hash, and the provider's answer.
 */
function scrubMessageRecipients(db: Database, scope: ErasureTextScope, theirCards: SQL): SQLiteBatchItem[] {
  // Word for word the condition of notification_outbox_person_idx, which holds no order's message.
  const aboutAPerson = sql`${notificationOutbox.subjectType} IN ('customer', 'gift_card')`;
  const toTheBuyer = and(eq(notificationOutbox.audience, "customer"), foundByAny(
    notificationOutbox.id,
    scope.orderIdSet(notificationOutbox.orderId),
    scope.inTheirConversations(notificationOutbox.conversationId),
    sql`${aboutAPerson} AND ${notificationOutbox.subjectType} = 'customer' AND ${scope.inIds(notificationOutbox.subjectId)}`,
    sql`${aboutAPerson} AND ${notificationOutbox.subjectType} = 'gift_card' AND ${notificationOutbox.subjectId} IN (SELECT ${giftCards.id} FROM ${giftCards} WHERE ${theirCards})`,
  ));
  return [
    db.update(notificationDeliveryReceipts).set({
      receiptKey: sql`'erased:' || ${notificationDeliveryReceipts.id}`,
      recipientHash: "erased",
      recipientMasked: null,
      rawResponse: null,
      lastError: null,
    }).where(and(
      sql`${notificationDeliveryReceipts.outboxId} IN (SELECT ${notificationOutbox.id} FROM ${notificationOutbox} WHERE ${toTheBuyer})`,
      ne(notificationDeliveryReceipts.recipientHash, "erased"),
    )),
    // `outcomes` stands for receipts already deleted: each channel and its result stay, the provider's answer goes.
    db.update(notificationOutbox).set({
      lastError: null,
      outcomes: sql`CASE WHEN ${notificationOutbox.outcomes} IS NOT NULL THEN (SELECT json_group_array(json(json_remove(answer.value, '$.error')))
        FROM (SELECT kept.value AS value FROM json_each(${notificationOutbox.outcomes}) AS kept ORDER BY CAST(kept.key AS INTEGER)) AS answer) END`,
    }).where(and(toTheBuyer, or(
      isNotNull(notificationOutbox.lastError),
      sql`EXISTS (SELECT 1 FROM json_each(coalesce(${notificationOutbox.outcomes}, '[]')) AS kept WHERE json_type(kept.value, '$.error') IS NOT NULL)`,
    ))),
  ] as unknown as SQLiteBatchItem[];
}

/**
 * A storefront cart of the buyer's browser or shopping agent (it lasts days):
 * found by their session, so before the sessions go, or by the phone it was
 * given (`phoneIsTheirs`). It is emptied, not deleted: whoever holds it goes on
 * with an empty cart.
 */
export function scrubStorefrontCarts(db: Database, scope: Pick<ErasureTextScope, "inIds">, phoneIsTheirs: SQL): SQLiteBatchItem {
  return db.update(agentStorefrontContexts).set({
    customerPhone: null,
    cartJson: "[]",
    discountCodesJson: "[]",
    cityId: null,
    zoneId: null,
    areaId: null,
    adminArea: null,
    postalCode: null,
    shippingMethodId: null,
    revision: sql`${agentStorefrontContexts.revision} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(or(
    sql`${agentStorefrontContexts.customerSessionTokenHash} IN (SELECT ${customerSessions.tokenHash} FROM ${customerSessions} WHERE ${scope.inIds(customerSessions.customerId)})`,
    and(isNotNull(agentStorefrontContexts.customerPhone), phoneIsTheirs),
  )) as unknown as SQLiteBatchItem;
}

/** Run after the orders are erased: an order line's entries change only once its order names nobody (0278_erasure_clears_line_words). */
export function scrubOrderText(db: Database, scope: ErasureTextScope): SQLiteBatchItem[] {
  const { inIds, orderIdSet, inTheirConversations } = scope;
  const now = sql`unixepoch()`;
  // The cards they own, and the cards they bought: the recipient and the message are what they typed.
  const theirCards = foundByAny(giftCards.id, inIds(giftCards.customerId), orderIdSet(giftCards.sourceOrderId));
  return [
    scrubLineEntries(db, scope, "soldProperties"),
    scrubLineEntries(db, scope, "answers"),
    scrubTimeline(db, scope),
    // Returns and requests keep their lines, quantities and decisions.
    db.update(orderReturns).set({ reason: ERASED_TEXT, notes: null })
      .where(and(orderIdSet(orderReturns.orderId), or(holdsText(orderReturns.reason), isNotNull(orderReturns.notes)))),
    db.update(orderReturnLines).set({ reason: null, notes: null })
      .where(and(orderIdSet(orderReturnLines.orderId), or(isNotNull(orderReturnLines.reason), isNotNull(orderReturnLines.notes)))),
    db.update(orderReturnReceiptLines).set({ notes: null })
      .where(and(orderIdSet(orderReturnReceiptLines.orderId), isNotNull(orderReturnReceiptLines.notes))),
    // A receipt still being recorded needs its request to finish; a recorded one never reads it again.
    db.update(orderReturnCommands).set({ requestPayload: null })
      .where(and(orderIdSet(orderReturnCommands.orderId), eq(orderReturnCommands.status, "committed"), isNotNull(orderReturnCommands.requestPayload))),
    db.update(orderSupportRequests).set({ reason: ERASED_TEXT })
      .where(and(foundByAny(orderSupportRequests.id, orderIdSet(orderSupportRequests.orderId), inIds(orderSupportRequests.customerId)), holdsText(orderSupportRequests.reason))),
    db.update(orderHolds).set({ reason: ERASED_TEXT }).where(and(orderIdSet(orderHolds.orderId), holdsText(orderHolds.reason))),
    // Copies of the order and its lines around a staff edit: contact, address and answers. Nothing reads
    // them back; the edit's totals are on the timeline and its stock in the movements.
    db.update(orderAmendments).set({ beforeSnapshot: "{}", afterSnapshot: "{}" })
      .where(and(orderIdSet(orderAmendments.orderId), or(ne(orderAmendments.beforeSnapshot, "{}"), ne(orderAmendments.afterSnapshot, "{}")))),
    // The parcel: the note to the courier and the courier's own facts go; a report that waits for staff stays.
    db.update(deliveryShipments).set({
      note: null,
      metadata: sql`CASE WHEN json_valid(${deliveryShipments.metadata}) THEN
        CASE WHEN json_type(${deliveryShipments.metadata}, '$.reconciliation') = 'object'
          THEN json_object('reconciliation', json_extract(${deliveryShipments.metadata}, '$.reconciliation')) END END`,
    }).where(and(orderIdSet(deliveryShipments.orderId), or(
      isNotNull(deliveryShipments.note),
      sql`(${deliveryShipments.metadata} IS NOT NULL AND NOT json_valid(${deliveryShipments.metadata}))`,
      sql`EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${deliveryShipments.metadata}) THEN ${deliveryShipments.metadata} ELSE '{}' END) AS fact WHERE fact.key <> 'reconciliation')`,
    ))),
    db.update(codTracking).set({ failureNote: null }).where(and(orderIdSet(codTracking.orderId), isNotNull(codTracking.failureNote))),
    db.update(paymentDisputes).set({ buyerMessage: null }).where(and(orderIdSet(paymentDisputes.orderId), isNotNull(paymentDisputes.buyerMessage))),
    ...scrubPaymentWords(db, scope),
    db.delete(orderPaymentRecoveryChallenges).where(orderIdSet(orderPaymentRecoveryChallenges.orderId)),
    // The card and its balance stay: whoever holds the code can spend it.
    db.update(giftCards).set({ recipientName: null, recipientEmail: null, recipientPhone: null, message: null, note: null, updatedAt: now })
      .where(and(theirCards, or(
        isNotNull(giftCards.recipientName), isNotNull(giftCards.recipientEmail), isNotNull(giftCards.recipientPhone), isNotNull(giftCards.message), isNotNull(giftCards.note),
      ))),
    ...scrubMessageRecipients(db, scope, theirCards),
    // A cart shared with staff is withdrawn, as the buyer can do themselves.
    db.update(conversationCartShares).set({ linesJson: "[]", withdrawnAt: now, version: sql`${conversationCartShares.version} + 1` })
      .where(and(inTheirConversations(conversationCartShares.conversationId), ne(conversationCartShares.linesJson, "[]"))),
    db.delete(customerTagLinks).where(inIds(customerTagLinks.customerId)),
    // Staff's own words about the buyer may stand in a tag.
    db.delete(orderTagLinks).where(orderIdSet(orderTagLinks.orderId)),
    // And in what was said of a tag before: waiting, or kept for a new try, it would still be sent.
    db.delete(eventOutbox).where(and(eq(eventOutbox.topic, "order.tags_changed"), eq(eventOutbox.resourceType, "order"), orderIdSet(eventOutbox.resourceId))),
    db.delete(eventOutbox).where(and(eq(eventOutbox.topic, "customer.tags_changed"), eq(eventOutbox.resourceType, "customer"), inIds(eventOutbox.resourceId))),
    db.delete(customFieldValues).where(and(
      eq(customFieldValues.ownerType, "order"), orderIdSet(customFieldValues.ownerId),
      sql`${customFieldValues.definitionId} IN (SELECT ${customFieldDefinitions.id} FROM ${customFieldDefinitions} WHERE ${inArray(customFieldDefinitions.type, [...WORD_FIELD_TYPES])})`,
    )),
    // Reports tell buyers apart by the order's customer record, or by its phone when it has none.
    db.update(analyticsOrderFacts).set({
      identity: sql`'c:' || (SELECT ${orders.accountOwnerCustomerId} FROM ${orders} WHERE ${orders.id} = ${analyticsOrderFacts.orderId})`,
    }).where(and(orderIdSet(analyticsOrderFacts.orderId), sql`substr(${analyticsOrderFacts.identity}, 1, 2) = 'p:'`)),
  ] as unknown as SQLiteBatchItem[];
}
