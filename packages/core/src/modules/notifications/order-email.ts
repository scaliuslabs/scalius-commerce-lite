import { isEmailAddress } from "@scalius/shared/text-scan";
import { countryDisplayName, usesDeliveryHierarchy } from "@scalius/shared/address";
import { addressRulesFor, formatAddressLines } from "@scalius/shared/address-metadata";
import { safeBatch, type Database } from "@scalius/database/client";
import { deliveryShipments, orderPayments, orderReturnLines, orders, orderItems, currentLineEntries, paymentPlans } from "@scalius/database/schema";
import { asBuyerReads, buyerLineNames, cameBackSql, foldBuyerOrderLines, parcelItemsSql, type ParcelItem, readOrderCharges, readParcelItems, refundedMinorSql, returnedNotChargedMinorSql, returnOwedMinorSql, unitsLeftSql, orderPaymentPlanStatusSql } from "../order-kernel";
import { orderGiftCardTendersColumn, orderGiftCardTendersFromJson } from "../gift-cards";
import { orderDiscountLineStatements, resolveOrderDiscountLines } from "../promotions";
import { normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { orderDueMinor } from "@scalius/shared/order-due";
import { orderDeliveryMode, orderSummaryRows, refundedOfTotalMinor, type OrderDeliveryMode, type OrderSummaryRow } from "@scalius/shared/order-summary-rows";
import { cashCollectionPoint, cashDuePlace, HAND_SETTLED_PAYMENT_METHODS } from "@scalius/shared/order-payment-methods";
import { readerFormat, type ReaderFormat, type ReaderLocale } from "@scalius/shared/reader-format";
import { presentLineEntry, type LineEntryWords } from "@scalius/shared/line-entry-words";
import { printedLineAnswers } from "@scalius/shared/line-input-surfaces";
import { buyerLineAddOnRows, rowItemsOnly } from "@scalius/shared/buyer-line-add-on-text";
import { addOnDocumentRows } from "@scalius/shared/add-on-document";
import { buyerOrderAddOnTotals } from "@scalius/shared/add-on-folding";
import { deliveryNoteText, deliveryPromiseText, readDeliveryPromise } from "@scalius/shared/delivery-promise";
import { currentStoreTimeZone } from "../../utils/store-time-zone";
import { formatOrderNumberIn } from "@scalius/shared/order-utils";
import { storeAddressLine } from "@scalius/shared/store-address";
import { formatBdMobile } from "@scalius/shared/phone-input";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { MESSAGE_COPY, requestCopy, type MessageLanguage } from "./message-copy";
import { messageFactColumns, overtakenBy } from "./message-truth";
import type { OrderNotificationType, OvertakingFact } from "./notification-types";
import {
  orderSummaryRowWords,
  renderEmailTemplate,
  renderOrderEmail,
  renderSmsTemplate,
  type EmailPayment,
  type EmailTemplate,
  type NotificationVariableValues,
  type OrderEmailFacts,
  unlinked,
} from "./notification-templates";
import { rememberNotificationProviderBlocks, selectNotificationProviderBlocks } from "./notification-provider-health";
import { buyerMessageScope, type BuyerMessageScope, buyerStorefrontLink, resolveStoreIdentity, storeIdentityStatements } from "./store-messages";
import { notificationsDocument, notificationTemplatesDocument } from "./documents";
import { messageLineCopyColumns, messageLineWords } from "./line-words";
import { checkoutAttributeAppsFromJson, orderAttributeAppsColumn } from "../order-kernel";
import { readCheckoutAttributes } from "@scalius/shared/plugins/buyer-ui";
import { checkoutAttributeLines, presentCheckoutAttributes } from "@scalius/shared/plugins/checkout-attribute-text";
import { checkoutDocument, emailDocument, firebaseDocument, paymentMethodsDocument, stripeDocument } from "../settings";
import { rememberSettingsDocuments, selectSettingsDocuments, type SettingsDocumentRow } from "../../settings-store";

/** The documents an order message's channels read: `firebase` for the staff push, and those that say whether the order can be paid online. */
const MESSAGE_DOCUMENTS = [notificationsDocument, notificationTemplatesDocument, emailDocument, paymentMethodsDocument, stripeDocument, checkoutDocument, firebaseDocument];

/**
 * The emails that offer paying online what is still due. Not once a parcel is
 * on its way: its courier was already told what to collect.
 */
const PAY_NOW_EVENTS: ReadonlySet<OrderNotificationType> = new Set(["order_created", "order_confirmed", "order_processing", "order_updated", "order_ready_for_pickup"]);

export interface OrderMessageInput {
  orderId: string;
  type: OrderNotificationType;
  /** The queued name; the saved order's customer name wins when present. */
  name?: string;
  data?: Record<string, unknown>;
  /** The outbox row's key: it names the refund a message is about. */
  dedupeKey?: string;
  storefrontUrl?: string;
}

/** Everything a customer or staff message can say about one order. */
export interface OrderMessageContext {
  event: OrderNotificationType;
  /** What made the message untrue since it was written (message-truth.ts); it is then not sent. */
  overtaken: OvertakingFact | null;
  /** The buyer's language: the order's presence's, else the store's (`buyerMessageScope`). */
  language: MessageLanguage;
  /** The store's default language: the merchant's own template wording is in it, and staff read it. */
  storeLanguage: MessageLanguage;
  /** The storefront path of the buyer's presence (`/bn`), or "" at the root. */
  path: string;
  /** The buyer's presence locale (`bn`), for the merchant's template in it; null at the root. */
  locale: string | null;
  /** Where the buyer is reached: the order's saved contact and account. */
  contact: { email: string | null; phone: string | null; customerId: string | null };
  variables: NotificationVariableValues;
  facts: OrderEmailFacts;
  /** The same variables and facts in the store's language (money, dates, words), for staff. */
  staff: { variables: NotificationVariableValues; facts: OrderEmailFacts };
  /** What the buyer may pay online now; the email offers it only when a method can take it (`takesOnlinePayment` of the send). */
  payable: { amount: string; cash: boolean } | null;
}

/**
 * Who the order is for, their phone, and where they get it: the ship-to
 * address, the pickup's address and hours, or nothing more. A Bangladesh
 * address reads as it always has (line, then "area, thana, city"); another
 * country's prints in its own format, then the country name.
 */
function recipientLines(order: {
    customerName: string; customerPhone: string | null; shippingName: string | null; shippingPhone: string | null;
    shippingAddress: string | null; shippingAddressLine2: string | null; shippingCountryCode: string | null;
    shippingDependentLocality: string | null; shippingLocality: string | null; shippingAdminArea: string | null;
    shippingPostalCode: string | null; shippingCompany: string | null;
    areaName: string | null; zoneName: string | null; cityName: string | null;
    pickupAddress: string | null; pickupHours: string | null;
}, mode: OrderDeliveryMode, language: MessageLanguage, format: ReaderFormat): string[] {
    const phone = order.shippingPhone ?? order.customerPhone;
    // A phone is read aloud: in the message's digits ("০১৭১২-৩৪৫৬৭৮" in Bangla).
    const head = [order.shippingName ?? order.customerName, phone ? format.digits(formatBdMobile(phone)) : null];
    const rules = usesDeliveryHierarchy(order.shippingCountryCode) ? null : addressRulesFor(order.shippingCountryCode);
    const body = mode !== "ship"
        ? mode === "pickup" ? [order.pickupAddress, order.pickupHours] : []
        : rules
        ? [
            ...formatAddressLines({
                company: order.shippingCompany,
                line1: order.shippingAddress,
                line2: order.shippingAddressLine2,
                dependentLocality: order.shippingDependentLocality,
                locality: order.shippingLocality,
                adminArea: order.shippingAdminArea,
                postalCode: order.shippingPostalCode,
            }, rules),
            countryDisplayName(rules.countryCode, language),
        ]
        : [
            order.shippingAddress,
            order.shippingAddressLine2,
            [order.areaName, order.zoneName, order.cityName].map((part) => part?.trim()).filter(Boolean).join(", "),
        ];
    return [...head, ...body].map((line) => line?.trim()).filter((line): line is string => Boolean(line));
}

// Read only persisted purchase facts, never today's catalog or an invoice issuance.
function orderFactStatements(db: Database, input: OrderMessageInput) {
  const { orderId } = input;
  const rows = db.select({ order: {
    customerName: orders.customerName,
    customerPhone: orders.customerPhone,
    customerEmail: orders.customerEmail,
    customerId: orders.customerId,
    shippingAddress: orders.shippingAddress,
    shippingAddressLine2: orders.shippingAddressLine2,
    shippingCountryCode: orders.shippingCountryCode,
    shippingDependentLocality: orders.shippingDependentLocality,
    shippingLocality: orders.shippingLocality,
    shippingAdminArea: orders.shippingAdminArea,
    shippingPostalCode: orders.shippingPostalCode,
    shippingCompany: orders.shippingCompany,
    shippingName: orders.shippingName,
    shippingPhone: orders.shippingPhone,
    areaName: orders.areaName,
    zoneName: orders.zoneName,
    cityName: orders.cityName,
    shippingMethodName: orders.shippingMethodName,
    shippingMethodDescription: orders.shippingMethodDescription,
    expectedDelivery: orders.expectedDelivery,
    shippingMethodBaseAmountMinor: orders.shippingMethodBaseAmountMinor,
    accountOwnerCustomerId: orders.accountOwnerCustomerId,
    presence: orders.presence,
    orderNumber: orders.orderNumber,
    status: orders.status,
    paymentMethod: orders.paymentMethod,
    paymentStatus: orders.paymentStatus,
    balanceDueMinor: orders.balanceDueMinor,
    paidAmountMinor: orders.paidAmountMinor,
    paymentTermsDays: orders.paymentTermsDays,
    paymentDueAt: orders.paymentDueAt,
    // A deposit not paid yet is what the order asks for now, and a payment held for it asks for no other.
    depositDueMinor: sql<number | null>`(SELECT ${paymentPlans.depositAmountMinor} FROM ${paymentPlans}
      WHERE ${paymentPlans.orderId} = ${orderId} AND ${paymentPlans.status} = 'pending')`.mapWith((value) => value === null ? null : Number(value)),
    // How a deposit's rest is paid: cash where the order is handed over, unless an app said `later`.
    depositRest: sql<string | null>`(SELECT ${paymentPlans.rest} FROM ${paymentPlans} WHERE ${paymentPlans.orderId} = ${orderId})`,
    paymentPlanStatus: orderPaymentPlanStatusSql(orderId),
    paidByHand: sql<number>`EXISTS (SELECT 1 FROM ${orderPayments} WHERE ${orderPayments.orderId} = ${orderId}
      AND ${orderPayments.status} = 'succeeded' AND ${inArray(orderPayments.paymentMethod, [...HAND_SETTLED_PAYMENT_METHODS])})`.mapWith(Number),
    paymentHeld: sql<number>`(SELECT count(*) FROM ${orderPayments} WHERE ${orderPayments.orderId} = ${orderId}
      AND ${orderPayments.status} = 'authorized' AND coalesce(json_extract(${orderPayments.metadata}, '$.latePayment.counts'), '') <> 'no')`.mapWith(Number),
    currencyCode: orders.currencyCode,
    currencyDecimalPlaces: orders.currencyDecimalPlaces,
    subtotalAmountMinor: orders.subtotalAmountMinor,
    shippingAmountMinor: orders.shippingAmountMinor,
    discountAmountMinor: orders.discountAmountMinor,
    taxAmountMinor: orders.taxAmountMinor,
    totalAmountMinor: orders.totalAmountMinor,
    returnedMinor: returnedNotChargedMinorSql(),
    refundedMinor: refundedMinorSql(),
    taxLabel: orders.taxLabel,
    pricesIncludeTax: orders.pricesIncludeTax,
    pickupAddress: orders.pickupAddress,
    pickupHours: orders.pickupHours,
    shippingMethodKind: orders.shippingMethodKind,
    requiresShipping: orders.requiresShipping,
    ...messageFactColumns(input),
    attributes: orders.attributes,
    // The words of the apps those answers name (`[]` without answers).
    attributeApps: orderAttributeAppsColumn(),
    // The gift cards still paying for it, as the receipt lists them.
    giftCards: orderGiftCardTendersColumn(db),
    // The merchant's checkout copies: a line's own words ("Yes", "Add-on") in the message's language.
    ...messageLineCopyColumns(),
  }, item: {
    id: orderItems.id,
    variantId: orderItems.variantId,
    productName: orderItems.productName,
    variantLabel: orderItems.variantLabel,
    buyerText: orderItems.buyerText,
    quantity: orderItems.quantity,
    unitPriceMinor: orderItems.unitPriceMinor,
    lineSubtotalMinor: orderItems.lineSubtotalMinor,
    properties: currentLineEntries,
    fulfillmentType: orderItems.fulfillmentType,
    // Null with the line's other columns when the order has none.
    left: sql<number>`CASE WHEN ${orderItems.id} IS NOT NULL THEN ${unitsLeftSql()} END`.mapWith(Number),
  } }).from(orders)
    .leftJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(eq(orders.id, orderId))
    .orderBy(asc(orderItems.createdAt), asc(orderItems.id));
  // The discount lines the receipt reads.
  return [rows, ...orderDiscountLineStatements(db, orderId)] as const;
}

type OrderFactRows = {
  [K in keyof ReturnType<typeof orderFactStatements>]: Awaited<ReturnType<typeof orderFactStatements>[K]>;
};

/** The order's facts from `orderFactStatements` results; null when the order is gone. */
function resolveOrderFacts([orderRows, discountRows, appRows]: OrderFactRows) {
  const order = orderRows[0]?.order;
  if (!order) return null;
  const lines = orderRows.flatMap((row) => row.item ? [row.item] : []);
  return {
    order,
    // The order's real lines: its add-on summary rows come from them (`buyerOrderAddOnTotals`), as the receipt's do.
    lines,
    // The buyer's rows: a kit's item split into two lines is one (`foldBuyerOrderLines`).
    items: foldBuyerOrderLines(lines, { sum: ["lineSubtotalMinor", "left"] }),
    discounts: resolveOrderDiscountLines([discountRows, appRows]),
    giftCards: orderGiftCardTendersFromJson(order.giftCards),
  };
}

/**
 * The line's frozen buyer inputs as "Engraving: Anika (+৳200)", read from the
 * immutable `order_items.properties` snapshot. Plain text: the email template
 * escapes it. Emails only; SMS variables never carry buyer inputs. An
 * app-drawn choice the row's add-on of the same app states (`addOnApps`) is
 * not printed beside it (`printedLineAnswers`).
 */
function linePropertiesText(stored: string | null, money: ((minor: number) => string) | null, words: LineEntryWords, reader: ReaderLocale, addOnApps: ReadonlyArray<string | null> = []): string[] {
  if (!stored) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const records = parsed.filter((entry: unknown): entry is Record<string, unknown> & { key: string } => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as { key?: unknown }).key === "string");
  return printedLineAnswers(records, addOnApps).flatMap((frozen) => {
    // The platform's words ("Yes", "Add-on") in the message's language; the merchant's and apps' as frozen.
    const { priceMinor } = frozen;
    const { label, value, displayValue } = typeof frozen.key === "string" && typeof frozen.label === "string" && typeof frozen.displayValue === "string"
      ? presentLineEntry({ key: frozen.key, label: frozen.label, displayValue: frozen.displayValue, type: typeof frozen.type === "string" ? frozen.type : undefined, value: typeof frozen.value === "string" ? frozen.value : undefined }, words, reader)
      : frozen;
    const shown = typeof displayValue === "string" ? displayValue : typeof value === "string" ? value : null;
    if (typeof label !== "string" || shown === null) return [];
    const surcharge = money && typeof priceMinor === "number" && Number.isSafeInteger(priceMinor) && priceMinor > 0
      ? ` (+${money(priceMinor)})`
      : "";
    return [`${label}: ${shown}${surcharge}`];
  });
}

/** The refund in this message (major units in the queued facts), in the order's currency. */
function refundAmount(amount: unknown, currency: string | null, language: MessageLanguage, format: ReaderFormat, data?: Record<string, unknown>): string {
  const value = typeof amount === "number" ? amount : typeof amount === "string" ? Number(amount) : Number.NaN;
  const formatted = currency && Number.isFinite(value) && value > 0 ? format.money(value, currency) : "";
  // A store-credit refund is a new gift card, not money back: say so (last 4 only, never the code).
  if (formatted && data?.settlement === "store_credit") {
    const last4 = typeof data.storeCreditLast4 === "string" && /^[0-9A-Z]{4}$/.test(data.storeCreditLast4)
      ? data.storeCreditLast4
      : null;
    return MESSAGE_COPY[language].storeCreditRefund(formatted, last4);
  }
  return formatted;
}

/** Placed and not yet handed over: a promised day is still ahead. */
const AWAITED_STATUSES = new Set(["pending", "confirmed", "processing", "shipped"]);
const summaryRow = (label: string, value: string): OrderSummaryRow => ({ label, value, struck: null, codes: "" });

const CLOSED_STATUSES = new Set(["cancelled", "returned", "refunded", "partially_refunded"]);

/** The order's parcels, newest first (`resolveShipment` picks the message's). */
function shipmentStatement(db: Database, orderId: string) {
  return db.select({
    id: deliveryShipments.id,
    status: deliveryShipments.status,
    trackingId: deliveryShipments.trackingId,
    trackingUrl: deliveryShipments.trackingUrl,
    courierName: deliveryShipments.courierName,
    itemsJson: parcelItemsSql(),
  }).from(deliveryShipments)
    .where(eq(deliveryShipments.orderId, orderId))
    .orderBy(desc(deliveryShipments.createdAt), desc(deliveryShipments.id))
    .limit(10);
}

/** The parcel a shipped message is about: the queued one, else the one with the queued tracking ID, else the newest. */
function resolveShipment(shipments: Awaited<ReturnType<typeof shipmentStatement>>, shipmentId: string, trackingId: string) {
  const shipment = shipments.find((row) => row.id === shipmentId)
    ?? shipments.find((row) => trackingId && row.trackingId === trackingId) ?? shipments[0];
  if (!shipment) return null;
  const tracking = trackingId || shipment.trackingId?.trim() || "";
  const url = shipment.trackingUrl?.trim() || "";
  return {
    status: shipment.status,
    items: readParcelItems(shipment.itemsJson),
    trackingId: tracking,
    courierName: shipment.courierName?.trim() || "",
    // Only a public http(s) page may become a link in the message.
    trackingUrl: /^https?:\/\/[^\s]+$/.test(url) ? url : "",
  };
}

/** The items of the return a message names. */
function returnItemsStatement(db: Database, type: OrderNotificationType, orderId: string, returnId: string) {
  if ((type !== "return_approved" && type !== "return_received") || !returnId) return null;
  const { productName: name, variantLabel } = buyerLineNames();
  return db.select({
    name,
    variantLabel,
    quantity: type === "return_approved" ? orderReturnLines.approvedQuantity : orderReturnLines.receivedQuantity,
  }).from(orderReturnLines).innerJoin(orderItems, eq(orderItems.id, orderReturnLines.orderItemId)).where(and(eq(orderReturnLines.orderId, orderId), eq(orderReturnLines.returnId, returnId)));
}

/** A message that goods came back may promise their refund. */
const tellsOfReturn = (type: OrderNotificationType) => type === "return_received" || type === "order_returned";

/** What the buyer still gets back: what the returned goods are owed, or for a parcel that came back unopened all the store holds. */
function refundOwedStatement(db: Database, orderId: string) {
  return db.select({
    owedMinor: sql<number>`CASE WHEN ${cameBackSql()} THEN ${returnOwedMinorSql()} WHEN ${orders.status} = 'returned' THEN ${orders.paidAmountMinor} - ${orders.disputedMinor} ELSE 0 END`.mapWith(Number),
    refundedMinor: refundedMinorSql(),
  }).from(orders).where(eq(orders.id, orderId));
}

/** Items a message names before it counts the rest. */
const NAMED_ITEMS = 4;

/** "2 × Panjabi (L), 1 × Mug": what part of the order a message is about. */
function partItemsText(items: readonly ParcelItem[], language: MessageLanguage, format: ReaderFormat): string {
  const names = new Map<string, number>();
  for (const { name: productName, variantLabel, quantity } of items) {
    if (quantity <= 0) continue;
    const variant = variantLabel?.trim();
    const name = `${productName?.trim() || MESSAGE_COPY[language].itemUnavailable}${variant ? ` (${variant})` : ""}`;
    names.set(name, (names.get(name) ?? 0) + quantity);
  }
  const { count } = format;
  const named = [...names].slice(0, NAMED_ITEMS).map(([name, quantity]) => `${count(quantity)} × ${name}`);
  return [...named, ...(names.size > NAMED_ITEMS ? [`+${count(names.size - NAMED_ITEMS)}`] : [])].join(", ");
}

/**
 * The downloads still being prepared, by name: a "delivered" message about
 * an order with such a line says the download is still to come instead of
 * implying everything arrived. Empty when every download is delivered.
 */
export function pendingDownloadNames(
  items: ReadonlyArray<{ productName: string | null; fulfillmentType: string; left: number }>,
): string {
  return items
    .filter((item) => item.fulfillmentType === "digital" && item.left > 0)
    .map((item) => item.productName?.trim())
    .filter((name): name is string => Boolean(name))
    .join(", ");
}

export async function readOrderMessageContext(input: OrderMessageInput, db: Database): Promise<OrderMessageContext> {
  const context = await findOrderMessageContext(input, db);
  if (!context) throw new Error("Order email details are unavailable");
  return context;
}

/**
 * The order's message context in one round trip (its facts, the store's
 * identity and, for a shipped message, its parcel); null when the order is gone.
 */
export async function findOrderMessageContext(input: OrderMessageInput, db: Database): Promise<OrderMessageContext | null> {
  const queuedTrackingId = String(input.data?.trackingId ?? "").trim();
  const returnItems = returnItemsStatement(db, input.type, input.orderId, String(input.data?.returnId ?? "").trim());
  const factStatements = orderFactStatements(db, input);
  const identityStatements = storeIdentityStatements(db);
  const results = await safeBatch(db, [
    ...factStatements,
    ...identityStatements,
    // The documents and the providers' blocks every channel of the message reads next: here, none later on a scoped handle.
    selectSettingsDocuments(db, MESSAGE_DOCUMENTS),
    selectNotificationProviderBlocks(db),
    ...(returnItems ? [returnItems] : []),
    ...(input.type === "order_shipped" ? [shipmentStatement(db, input.orderId)] : []),
    ...(tellsOfReturn(input.type) ? [refundOwedStatement(db, input.orderId)] : []),
  ]);
  const facts = resolveOrderFacts(results.slice(0, factStatements.length) as unknown as OrderFactRows);
  if (!facts) return null;
  const documentsAt = factStatements.length + identityStatements.length;
  const extrasAt = documentsAt + 2;
  const store = await resolveStoreIdentity(results.slice(factStatements.length, documentsAt), db);
  rememberSettingsDocuments(db, MESSAGE_DOCUMENTS, results[documentsAt] as SettingsDocumentRow[]);
  rememberNotificationProviderBlocks(db, results[documentsAt + 1] as Awaited<ReturnType<typeof selectNotificationProviderBlocks>>);
  const shipmentRows = input.type === "order_shipped" ? results[extrasAt] as unknown as Awaited<ReturnType<typeof shipmentStatement>> : null;
  const shipment = shipmentRows ? resolveShipment(shipmentRows, String(input.data?.shipmentId ?? ""), queuedTrackingId) : null;
  const { order, items, lines, discounts, giftCards } = facts;
  const charges = await readOrderCharges(db, { ...order, id: input.orderId });
  const dueMinor = orderDueMinor(order);
  const returned = tellsOfReturn(input.type) ? (results.at(-1) as unknown as Awaited<ReturnType<typeof refundOwedStatement>>)[0] : undefined;
  const refundOwed = returned && returned.owedMinor > 0 ? returned : null;
  // What the message is about when that is not the whole order: one parcel of several, or a return's items.
  const partItems = returnItems ? results[extrasAt] as unknown as ParcelItem[] : shipment?.items ?? [];
  // The apps' answers, worded from the installations read with the order (no statement more).
  const appAnswerValues = readCheckoutAttributes(order.attributes);
  const attributeApps = checkoutAttributeAppsFromJson(order.attributeApps);
  // The buyer's language and links: the presence the order was placed on (B5).
  const scope = buyerMessageScope(store, order.presence);
  const { language } = scope;

  // Null: the order's money can't be written, and nothing says an amount.
  const decimals = order.currencyDecimalPlaces;
  const currency = Number.isInteger(decimals) && decimals >= 0 && decimals <= 3 ? normalizeSupportedCurrencyCode(order.currencyCode) : null;
  // Account orders open in the account; guests verify on the public order page.
  // Phone and email never go into these URLs.
  // Links open in the presence the buyer ordered on (`/bn/...`), so its pages speak the email's language.
  const link = (path: string) => buyerStorefrontLink(input.storefrontUrl, order.presence, path);
  const base = link("")?.replace(/\/$/, "") ?? null;
  const orderLink = !base ? null : order.accountOwnerCustomerId
    ? { kind: "account" as const, href: link(`/account/orders/${encodeURIComponent(input.orderId)}`)! }
    : { kind: "track" as const, href: link(`/track-order?order=${encodeURIComponent(String(order.orderNumber ?? input.orderId))}`)! };

  const support: Array<{ label: string; href: string }> = [];
  const email = store.business.email.trim();
  const phone = store.business.phone.trim();
  if (email && isEmailAddress(email, { forbiddenCharacters: "<>?&#" })) {
    support.push({ label: email, href: `mailto:${encodeURIComponent(email)}` });
  }
  if (phone && /^\+?[\d][\d ()-]{5,24}$/.test(phone)) {
    support.push({ label: phone, href: `tel:${phone.replace(/[ ()-]/g, "")}` });
  }

  // Where the cash for what is owed is paid, null when it is paid another way; and what came in, gift cards apart.
  const cashAt = cashDuePlace({ ...order, due: dueMinor }) && cashCollectionPoint(order);
  const handedOver = input.type === "order_delivered" || order.status === "delivered" || order.status === "completed";
  const receivedMinor = Math.max(0, order.paidAmountMinor - giftCards.reduce((sum, card) => sum + card.amountMinor, 0));

  // The buyer's words, numbers and dates, and the store's for staff.
  const presentIn = (lang: MessageLanguage, reader: ReaderLocale, bought: typeof items) => {
    const format = readerFormat(reader);
    // Resolved from the whole checkout language, so once and not for every line.
    const words = messageLineWords(order, lang);
    const money = currency ? (minor: number) => format.money(fromMinor(minor, decimals), currency) : null;

    const copy = MESSAGE_COPY[lang];
    const online = !order.paidByHand;
    const due = money && dueMinor > 0 ? money(dueMinor) : null;
    const received = order.paymentStatus !== "partial" ? null : money && receivedMinor > 0 ? copy.received(money(receivedMinor), online) : copy.partiallyPaid;

    let payment: EmailPayment;
    if (order.paymentStatus === "refunded" || order.status === "refunded") payment = { state: "refunded" };
    else if (order.paymentStatus === "partially_refunded" || order.status === "partially_refunded") payment = { state: "partially_refunded" };
    else if (CLOSED_STATUSES.has(order.status)) payment = { state: "nothing_due" };
    else if (order.paymentStatus === "paid") payment = { state: "paid" };
    else if (cashAt) {
      payment = { state: "cod", due, received, at: cashAt, about: handedOver ? "delivered" : shipmentRows && partItems.length > 0 ? "parcel" : undefined };
    } else if (order.paymentTermsDays !== null && order.paymentDueAt) {
      // An invoice: what is left and the day it is due, as the buyer's pages write it, in the store's time zone.
      payment = {
        state: "invoice",
        due,
        dueDate: format.date(order.paymentDueAt, { dateStyle: "long", timeZone: currentStoreTimeZone() }),
        received,
      };
    } else if (dueMinor === 0) payment = { state: "nothing_due" };
    else if (order.paymentStatus === "partial") payment = { state: "partially_paid", due, received };
    else payment = { state: "not_completed", asks: currency && order.depositDueMinor !== null && order.depositDueMinor < dueMinor
      ? amountToPayText(order, { nowMinor: order.depositDueMinor, laterMinor: dueMinor - order.depositDueMinor, inCash: order.depositRest !== "later" }, { language: lang, reader })
      : null };

    // The apps' add-ons as their own summary rows, the receipt's rows and words: Subtotal is then the items alone, and so is each row.
    const addOns = money ? addOnDocumentRows(order.subtotalAmountMinor, buyerOrderAddOnTotals(lines, order.subtotalAmountMinor, lang).rows, {
      money, language: lang, lines: bought.map((item) => ({ grossSubtotalMinor: item.lineSubtotalMinor, addOns: item.addOns })),
    }) : null;
    const addOnsInSummary = (addOns?.rows.length ?? 0) > 0;
    const mode = orderDeliveryMode(order);
    // The day it was promised for, while it is still on its way.
    const promise = AWAITED_STATUSES.has(order.status) ? readDeliveryPromise(order.expectedDelivery) : null;
    const rows = money ? orderSummaryRows({
      mode,
      methodName: order.shippingMethodName,
      shippingMinor: order.shippingAmountMinor,
      methodFeeMinor: order.shippingMethodBaseAmountMinor,
      discountMinor: order.discountAmountMinor,
      discounts,
      charges,
      giftCards,
      returnedMinor: order.returnedMinor,
      refundedMinor: refundedOfTotalMinor(order),
    }, orderSummaryRowWords(lang, order), money) : null;
    const { request, status } = requestCopy(copy, input.data?.supportRequestType, input.data?.supportRequestStatus);
    const codDue = payment.state === "cod" ? payment.due : null;
    return {
      variables: {
        customer_name: order.customerName?.trim() || input.name?.trim() || "",
        order_number: formatOrderNumberIn(order.orderNumber, input.orderId, format.locale),
        order_total: money ? money(order.totalAmountMinor) : "",
        cod_amount: codDue ?? "",
        store_name: store.name ?? "",
        tracking_id: shipment?.trackingId ?? queuedTrackingId,
        courier_name: shipment?.courierName ?? "",
        tracking_url: shipment?.trackingUrl ?? "",
        refund_amount: refundAmount(input.data?.amount, currency, lang, format, input.data),
        payment_amount: input.type === "payment_balance_paid" ? refundAmount(input.data?.amount, currency, lang, format) : "",
        balance_due: due && cashAt && !handedOver ? copy.inCash(due, cashAt) : due ?? "",
        support_request: request,
        support_status: status,
        pickup_address: order.pickupAddress?.trim() ?? "",
        pickup_hours: order.pickupHours?.trim() ?? "",
        expected_delivery: promise ? deliveryPromiseText(promise, reader) : "",
        pending_downloads: pendingDownloadNames(bought),
        items: partItemsText(partItems, lang, format),
        return_address: storeAddressLine(store.business),
        // What the buyer paid, said only with a refund still to come.
        paid_amount: money && refundOwed ? money(order.paidAmountMinor + refundOwed.refundedMinor) : "",
      },
      facts: {
        reader,
        store: { name: store.name, logoUrl: store.logoUrl, accent: store.accent },
        items: bought.map((item) => {
          // The row's own amounts: what the apps charged on it is a summary row, never part of its price (`rowItemsOnly`).
          const own = rowItemsOnly({ unitPriceMinor: item.unitPriceMinor, grossSubtotalMinor: item.lineSubtotalMinor }, item, addOnsInSummary)!;
          return {
          name: item.productName?.trim() || null,
          variant: item.variantLabel?.trim() || null,
          quantity: item.quantity,
          // A folded row with no whole unit price shows its quantity and line total.
          unitPrice: money && own.unitPriceMinor !== null ? money(own.unitPriceMinor) : null,
          subtotal: money ? money(own.grossSubtotalMinor) : null,
          properties: [
            ...linePropertiesText(item.properties, money, words, reader, (item.addOns ?? []).map((addOn) => addOn.appId)),
            // What the apps charged on the row: its `addOns`, the one place a row says it.
            ...(money ? buyerLineAddOnRows(item.addOns, { label: words.lineAddOnText, money, language: lang }).map((row) => row.text) : []),
          ],
          };
        }),
        appAnswers: presentCheckoutAttributes(appAnswerValues, attributeApps, {
          locale: lang, defaultLocale: store.language, words, numbers: reader,
        }).map((group) => ({ appName: group.appName, lines: checkoutAttributeLines([group]) })),
        amounts: money && rows ? {
          subtotal: money(addOns?.itemsSubtotalMinor ?? order.subtotalAmountMinor),
          addOns: (addOns?.rows ?? []).map(({ title, amount, details }) => ({ title, amount, details })),
          discounts: rows.discounts,
          charges: rows.charges,
          delivery: rows.delivery && { ...rows.delivery, details: [deliveryNoteText(order.shippingMethodDescription, promise, reader)].filter(Boolean) },
          tax: order.taxAmountMinor > 0
            ? { label: order.taxLabel, amount: money(order.taxAmountMinor), included: Boolean(order.pricesIncludeTax) }
            : null,
          total: money(order.totalAmountMinor),
          returned: rows.returned,
          refunded: rows.refunded,
          giftCards: rows.giftCards,
          paid: due && received && receivedMinor > 0 ? summaryRow(copy.paidRow(online), money(receivedMinor)) : null,
          due: due && (giftCards.length > 0 || rows.returned || rows.refunded || received) ? summaryRow(cashAt && !handedOver ? copy.cashDue[cashAt] : copy.amountDue, due) : null,
        } : null,
        payment,
        recipient: { mode, lines: recipientLines(order, mode, lang, format) },
        // "Visit the store" opens the buyer's presence too.
        origin: base,
        orderLink,
        support,
      },
    };
  };
  const buyer = presentIn(language, scope.reader, items.map(asBuyerReads));
  const owes = PAY_NOW_EVENTS.has(input.type) && dueMinor > 0
    && order.paymentHeld === 0 && currency !== null;
  return {
    event: input.type,
    overtaken: overtakenBy(input.type, { ...order, parcelStatus: shipment?.status ?? null }),
    language,
    storeLanguage: store.language,
    path: scope.path,
    locale: scope.locale,
    contact: { email: order.customerEmail, phone: order.customerPhone, customerId: order.customerId },
    payable: owes
      ? { amount: readerFormat(scope.reader).money(fromMinor(order.depositDueMinor ?? dueMinor, decimals), currency!), cash: cashAt !== null }
      : null,
    ...buyer,
    // Staff read the store's language and numbers: the same facts in them, when the buyer's differ.
    staff: scope.reader === store.reader ? buyer : presentIn(store.language, store.reader, items),
  };
}

/** What a message asks the buyer to pay: the amount, or a deposit now and the rest where the order's cash is paid (`inCash`), else later. */
export function amountToPayText(
  order: { currencyCode: string; currencyDecimalPlaces: number; shippingMethodKind?: string | null; requiresShipping?: boolean | null },
  owed: { nowMinor: number; laterMinor: number; inCash: boolean },
  { language, reader }: Pick<BuyerMessageScope, "language" | "reader">,
): string {
  const { money: written } = readerFormat(reader);
  const money = (minor: number) => written(fromMinor(minor, order.currencyDecimalPlaces), order.currencyCode);
  if (owed.laterMinor > 0 && !owed.inCash) return MESSAGE_COPY[language].nowAndRest(money(owed.nowMinor), money(owed.laterMinor));
  return owed.laterMinor > 0
    ? MESSAGE_COPY[language].nowAndLater(money(owed.nowMinor), money(owed.laterMinor), cashCollectionPoint(order))
    : money(owed.nowMinor);
}

/** Called only after the email target is eligible (and its receipt is claimed). */
export function composeOrderEmail(context: OrderMessageContext, template: EmailTemplate, payHref: string | null = null) {
  const email = renderOrderEmail({
    language: context.language,
    facts: context.facts,
    ...renderEmailTemplate(context.event, context.language, template, context.variables),
    payLink: context.payable && payHref ? { href: payHref, ...context.payable } : null,
  });
  return { ...email, fromName: context.facts.store.name ?? undefined };
}

/** The customer's SMS for this order event, from the merchant's template. */
export function composeOrderSms(context: OrderMessageContext, body: string): string {
  return renderSmsTemplate(context.event, context.language, body, context.variables);
}

/** The staff "new order" email: the same order facts, linked to the dashboard. */
export function composeStaffOrderEmail(context: OrderMessageContext, dashboardOrderUrl: string | null) {
  // Staff read the store's language, whatever the buyer's.
  const copy = MESSAGE_COPY[context.storeLanguage].staffOrder;
  const { customer_name: typedName = "", order_number: order = "", order_total: total = "" } = context.staff.variables;
  const customer = unlinked(typedName);
  const email = renderOrderEmail({
    language: context.storeLanguage,
    // Staff never get the buyer's links or the store's own support contacts.
    facts: { ...context.staff.facts, origin: null, orderLink: null, support: [] },
    subject: copy.subject(context.facts.store.name, order, customer),
    body: copy.body(customer, order, total),
    action: dashboardOrderUrl ? { label: copy.action, href: dashboardOrderUrl } : undefined,
  });
  return { ...email, fromName: context.facts.store.name ?? undefined };
}
