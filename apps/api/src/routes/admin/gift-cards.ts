// Dashboard gift-card routes (Wave B §4.2, §7.2), mounted at /admin/gift-cards
// (admin sales family). Gift cards issue money, so their
// permissions are never folded into the orders ones. Staff see last 4 only;
// the full code is in the issue response once, and never in a URL or log.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import type { Database } from "@scalius/database/client";
import {
  GIFT_CARD_LIST_FILTERS,
  adjustGiftCardBalance,
  getGiftCardForStaff,
  getStaffGiftCardSummary,
  giftCardExpiryFromMonths,
  giftCardLiabilitySummary,
  issueManualGiftCard,
  listGiftCardsForStaff,
  normalizeGiftCardMessage,
  parseGiftCardRecipientStrict,
  readSendableGiftCard,
  updateGiftCardForStaff,
  type GiftCardUpdateInput,
  type ManualGiftCardInput,
  type StaffGiftCardSummary,
} from "@scalius/core/modules/gift-cards";
import {
  buildNotificationOutboxInsert,
  recordAndSendNotification,
} from "@scalius/core/modules/notifications";
import { GIFT_CARD_APP_DAILY_LIMIT_MAX_MINOR, giftCardsDocument, readGiftCardSettings } from "@scalius/core/modules/settings";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { customers } from "@scalius/database/schema";
import { and, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { formatGiftCardCode } from "@scalius/shared/gift-card-code";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { ok, created } from "../../utils/api-response";
import { ServiceUnavailableError, ValidationError } from "../../utils/api-error";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  serviceUnavailableResponse,
  successEnvelope,
} from "../../schemas/responses";
import { protectedField as pii } from "../../schemas/protected";
import { notificationSender } from "../../background/notification-sender";
import { requiredRequestKey } from "./idempotency-key";
import { requestAppId } from "./request-actor";
import {
  GIFT_CARD_ADJUST,
  amountToMinor,
  giftCardSummarySchema,
  keyReusedResponse,
  requestKeySchema,
  staffId,
  valueKeyHeaders,
} from "../../openapi/operation-registry/operations/gift-cards";
import { validatedRequest } from "../../openapi/operation-registry/define";
import { majorMoney, minorMoney } from "@scalius/shared/money-field";
import { buyerText } from "@scalius/shared/buyer-text";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const isoTimestamp = z.string().openapi({ format: "date-time" });
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

const giftCardDetailSchema = giftCardSummarySchema.extend({
  note: z.string().nullable(),
  message: buyerText(z.string().nullable()),
  recipientEmail: pii("email", z.string().nullable()),
  recipientPhone: pii("phone", z.string().nullable()),
  sourceOrder: z.object({ id: z.string(), orderNumber: z.number().int().nullable().openapi({ description: "The order's number, unformatted: the reader writes it (#1001, #১০০১ in Bangla)." }) }).nullable(),
  issuedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
}).openapi("AdminGiftCardDetail");

const giftCardTransactionSchema = z.object({
  id: z.string(),
  kind: z.enum(["issue", "redeem", "release", "refund", "adjust"]),
  amount: majorMoney(z.number()),
  amountMinor: minorMoney(z.number().int()),
  balanceAfter: z.number(),
  balanceAfterMinor: z.number().int(),
  orderId: z.string().nullable(),
  orderNumber: z.number().int().nullable().openapi({ description: "The order's number, unformatted: the reader writes it (#1001, #১০০১ in Bangla)." }),
  actorType: z.enum(["system", "admin", "customer"]),
  actorId: z.string().nullable().openapi({ description: "Who wrote the row: `app:<id>` for an app (actorType system), the staff member's id, the customer's id, or null for the system." }),
  actorName: z.string().nullable(),
  reason: z.string().nullable(),
  createdAt: isoTimestamp,
}).openapi("AdminGiftCardTransaction");

function presentSummary(card: StaffGiftCardSummary) {
  const places = getDecimalPlaces(card.currencyCode);
  return {
    id: card.id,
    last4: card.last4,
    currencyCode: card.currencyCode,
    initialAmount: fromMinor(card.initialAmountMinor, places),
    initialAmountMinor: card.initialAmountMinor,
    balance: fromMinor(card.balanceMinor, places),
    balanceMinor: card.balanceMinor,
    status: card.status,
    expiresAt: card.expiresAt === null ? null : iso(card.expiresAt),
    expired: card.expired,
    source: card.source,
    customer: card.customer,
    recipientName: card.recipientName,
    recipientContactMasked: card.recipientContactMasked,
    createdAt: iso(card.createdAt),
    version: card.version,
  };
}

/** ISO date-time or date → epoch seconds; null clears. Past expiries are refused. */
function parseExpiry(value: string | null | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value.trim() === "") return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new ValidationError("Enter a valid expiry date.");
  const seconds = Math.floor(at / 1000);
  if (seconds <= Math.floor(Date.now() / 1000)) throw new ValidationError("The expiry date must be in the future.");
  return seconds;
}

// ── List ──

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.list",
  permission: PERMISSIONS.GIFT_CARDS_VIEW,
  when: "Use when listing or searching gift cards by code ending or customer.",
  method: "get",
  path: "/",
  tags: ["Admin - Gift cards"],
  summary: "List gift cards",
  description: "Newest first, keyset paginated. `q` matches the last 4 characters of a code or a customer's name, phone or email.",
  request: {
    query: z.object({
      q: z.string().trim().max(120).optional(),
      status: z.enum(GIFT_CARD_LIST_FILTERS).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().max(200).optional(),
    }),
  },
  responses: {
    200: jsonResponse("Gift cards", successEnvelope(z.object({
      items: z.array(giftCardSummarySchema),
      nextCursor: z.string().nullable(),
      total: z.number().int().nonnegative().openapi({ description: "Cards the filter matches: exact up to the count cap (1,000; 10,000 at standard capacity), else the cap with totalIsCapped." }),
      totalIsCapped: z.boolean(),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const page = await listGiftCardsForStaff(c.get("db"), query);
  return ok(c, { items: page.items.map(presentSummary), nextCursor: page.nextCursor, total: page.total, totalIsCapped: page.totalIsCapped });
});

// ── Liability summary ──

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.summary",
  permission: PERMISSIONS.GIFT_CARDS_VIEW,
  when: "Use when asked how much gift card balance is outstanding (the store's liability).",
  method: "get",
  path: "/summary",
  tags: ["Admin - Gift cards"],
  summary: "Outstanding gift card balance",
  description: "The store's liability: the balance left on active, unexpired cards, per currency.",
  responses: {
    200: jsonResponse("Outstanding balance per currency", successEnvelope(z.object({
      outstanding: z.array(z.object({
        currencyCode: z.string(),
        balance: z.number(),
        balanceMinor: z.number().int(),
        cards: z.number().int(),
      })),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  const rows = await giftCardLiabilitySummary(c.get("db"));
  return ok(c, {
    outstanding: rows.map((row) => ({
      currencyCode: row.currencyCode,
      balance: fromMinor(row.balanceMinor, getDecimalPlaces(row.currencyCode)),
      balanceMinor: row.balanceMinor,
      cards: row.cards,
    })),
  });
});

// ── Settings: what apps may add (security audit S2) ──

const giftCardSettingsSchema = z.object({
  appDailyLimit: z.number().openapi({ description: "The most one app may add to gift cards per UTC date (cards it issues plus top-ups), in the store currency. 0: apps add no value." }),
  appDailyLimitMinor: z.number().int(),
  currencyCode: z.string(),
  revision: z.number().int().min(0),
});

async function giftCardSettingsView(c: { get: (key: "db") => never }) {
  const db = c.get("db");
  const [currency, settings] = await Promise.all([readStoreCurrency(db), readGiftCardSettings(db)]);
  if (!settings.ok) throw new ServiceUnavailableError("Gift-card settings can't be read right now. Try again.");
  return {
    appDailyLimit: fromMinor(settings.value.appDailyLimitMinor, currency.decimalPlaces),
    appDailyLimitMinor: settings.value.appDailyLimitMinor,
    currencyCode: currency.code,
    revision: settings.revision,
  };
}

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.settings_get",
  // What apps may add a day: never callable by an app (internal operation).
  permission: PERMISSIONS.GIFT_CARDS_VIEW,
  // The daily cap on what apps add (security audit S2): no app may raise its own.
  agent: { stability: "internal" },
  when: "Use when asked how much value an app may add to gift cards per UTC date.",
  method: "get",
  path: "/settings",
  tags: ["Admin - Gift cards"],
  summary: "Gift card settings",
  description: "How much value one app may add to gift cards per UTC date, in the store currency.",
  responses: { 200: jsonResponse("The settings", successEnvelope(giftCardSettingsSchema)), ...errorResponses, 503: serviceUnavailableResponse },
}), async (c) => {
  return ok(c, await giftCardSettingsView(c as never));
});

/** The settings a new daily limit saves, or its refusal (the route and its prepare). */
export async function appDailyLimitOf(db: Database, body: { appDailyLimit: number }): Promise<{ appDailyLimitMinor: number }> {
  const appDailyLimitMinor = toMinor(body.appDailyLimit, (await readStoreCurrency(db)).decimalPlaces);
  if (!Number.isSafeInteger(appDailyLimitMinor) || appDailyLimitMinor < 0 || appDailyLimitMinor > GIFT_CARD_APP_DAILY_LIMIT_MAX_MINOR) {
    throw new ValidationError("Enter a daily limit from 0 up to the largest gift card value.", { field: "appDailyLimit" });
  }
  return { appDailyLimitMinor };
}

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.settings_update",
  permission: PERMISSIONS.GIFT_CARDS_MANAGE,
  agent: { risk: "financial", confirmation: "required", batch: "forbidden", stability: "internal" },
  when: "Use when changing how much value one app may add to gift cards per UTC date.",
  method: "put",
  path: "/settings",
  tags: ["Admin - Gift cards"],
  summary: "Change gift card settings",
  description: "Sets the most one app may add to gift cards per UTC date (issued cards and top-ups together), in the store currency. Staff are never limited.",
  request: {
    body: jsonBody(z.object({
      appDailyLimit: z.number().min(0).openapi({ description: "In the store currency; 0 stops apps adding value." }),
      expectedRevision: z.number().int().min(0).openapi({ description: "The `revision` you read; a newer one is refused with 409." }),
    }).strict()),
  },
  responses: {
    200: jsonResponse("The saved settings", successEnvelope(giftCardSettingsSchema)),
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const db = c.get("db");
  const { expectedRevision, ...limit } = c.req.valid("json");
  await giftCardsDocument.write(db, await appDailyLimitOf(db, limit), {}, { expectedRevision });
  return ok(c, await giftCardSettingsView(c as never));
});

// ── Detail ──

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.get",
  permission: PERMISSIONS.GIFT_CARDS_VIEW,
  when: "Use when reading one gift card's balance, status and transactions.",
  method: "get",
  path: "/{giftCardId}",
  tags: ["Admin - Gift cards"],
  summary: "Get a gift card and its transactions",
  request: { params: z.object({ giftCardId: z.string().min(4).max(80) }) },
  responses: {
    200: jsonResponse("Gift card detail", successEnvelope(z.object({
      giftCard: giftCardDetailSchema,
      transactions: z.array(giftCardTransactionSchema),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  const { giftCardId } = c.req.valid("param");
  const { giftCard, transactions } = await getGiftCardForStaff(c.get("db"), giftCardId);
  const places = getDecimalPlaces(giftCard.currencyCode);
  return ok(c, {
    giftCard: {
      ...presentSummary(giftCard),
      note: giftCard.note,
      message: giftCard.message,
      recipientEmail: giftCard.recipientEmail,
      recipientPhone: giftCard.recipientPhone,
      sourceOrder: giftCard.sourceOrder
        ? { id: giftCard.sourceOrder.id, orderNumber: giftCard.sourceOrder.orderNumber ?? null }
        : null,
      issuedBy: giftCard.issuedBy,
    },
    transactions: transactions.map((transaction) => ({
      id: transaction.id,
      kind: transaction.kind,
      amount: fromMinor(transaction.amountMinor, places),
      amountMinor: transaction.amountMinor,
      balanceAfter: fromMinor(transaction.balanceAfterMinor, places),
      balanceAfterMinor: transaction.balanceAfterMinor,
      orderId: transaction.orderId,
      orderNumber: transaction.orderId ? transaction.orderNumber ?? null : null,
      actorType: transaction.actorType,
      actorId: transaction.actorId,
      actorName: transaction.actorName,
      reason: transaction.reason,
      createdAt: iso(transaction.createdAt),
    })),
  });
});

// ── Issue ──

const recipientSchema = z.object({
  name: z.string().trim().max(120).optional().nullable(),
  email: z.string().trim().max(254).optional().nullable(),
  phone: z.string().trim().max(40).optional().nullable(),
}).strict();

function giftCardIssuedNotification(giftCardId: string, source: string, dedupeSuffix = "") {
  return {
    subjectType: "gift_card" as const,
    subjectId: giftCardId,
    audience: "customer" as const,
    notificationType: "gift_card_issued" as const,
    dedupeKey: `gift_card_issued:${giftCardId}${dedupeSuffix}`,
    source,
  };
}

const issueBody = z.object({
  requestKey: requestKeySchema,
  amount: majorMoney(z.number().positive()),
  expiresAt: z.string().max(40).nullable().optional(),
  customerId: z.string().min(1).max(80).nullable().optional(),
  recipient: recipientSchema.nullable().optional(),
  message: z.string().max(400).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  notify: z.boolean().default(false),
}).strict();

/** The card a request issues, from its validated request, or its refusal (the route and its prepare). */
export async function manualGiftCardOf(
  c: Context,
  db: Database,
  body: z.output<typeof issueBody>,
  headerKey: string | undefined,
): Promise<{ input: ManualGiftCardInput; notify: boolean }> {
  const requestKey = await requiredRequestKey(c, "dashboard.gift_cards.create", headerKey, body.requestKey, "requestKey");
  const actorUserId = staffId(c);
  const [currency, settings] = await Promise.all([readStoreCurrency(db), readGiftCardSettings(db)]);
  if (!settings.ok) throw new ServiceUnavailableError("Gift-card settings can't be read right now. Try again.");
  const amountMinor = amountToMinor(body.amount, currency.code, currency.priceIncrementMinor, "The amount");
  if (amountMinor <= 0) throw new ValidationError("The amount must be more than zero.");
  const expiresAt = body.expiresAt === undefined
    ? giftCardExpiryFromMonths(settings.value.defaultExpiryMonths)
    : parseExpiry(body.expiresAt) ?? null;
  if (body.customerId) {
    const customer = await db.select({ id: customers.id }).from(customers)
      .where(and(eq(customers.id, body.customerId), isNull(customers.deletedAt))).get();
    if (!customer) throw new ValidationError("That customer doesn't exist.");
  }
  const recipient = parseGiftCardRecipientStrict(body.recipient ?? null);
  const notify = body.notify && Boolean(recipient?.email || recipient?.phone || body.customerId);
  return {
    notify,
    input: {
      requestKey,
      amountMinor,
      currencyCode: currency.code,
      expiresAt,
      customerId: body.customerId ?? null,
      recipient,
      message: normalizeGiftCardMessage(body.message),
      note: body.note?.trim() || null,
      actorUserId,
      appId: requestAppId(c),
    },
  };
}

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.create",
  permission: PERMISSIONS.GIFT_CARDS_MANAGE,
  // Issuing or moving value takes one retry key (body or Idempotency-Key header).
  agent: { risk: "financial", confirmation: "required", batch: "forbidden", sensitive: true, idempotency: "required" },
  when: "Use when issuing a gift card of an amount to a customer or recipient; the code is shown to staff and sent to the recipient.",
  method: "post",
  path: "/",
  tags: ["Admin - Gift cards"],
  summary: "Issue a gift card",
  description: "Issues a manual gift card. Idempotent by `requestKey` (or the Idempotency-Key header); one is required: the same request again answers the same card, and another request under the key is refused (422 `idempotency_key_reused`): the key's card was issued. The response carries the full code once; afterwards staff see the last 4 characters only.",
  request: {
    headers: valueKeyHeaders,
    body: jsonBody(issueBody),
  },
  responses: {
    201: jsonResponse("Gift card issued", successEnvelope(z.object({
      giftCard: giftCardSummarySchema,
      code: z.string().openapi({ description: "XXXX-XXXX-XXXX-XXXX, shown once." }),
    }))),
    ...errorResponses,
    422: keyReusedResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const db = c.get("db");
  const { input, notify } = await manualGiftCardOf(c, db, c.req.valid("json"), c.req.valid("header")["idempotency-key"]);
  let outboxId: string | null = null;
  const result = await issueManualGiftCard(db, getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>), input, (giftCardId) => {
    if (!notify) return [];
    const insert = buildNotificationOutboxInsert(db, giftCardIssuedNotification(giftCardId, "admin-gift-card-issue"));
    outboxId = insert.outboxId;
    return [insert.statement as unknown as BatchItem<"sqlite">];
  });
  if (result.created && outboxId) await notificationSender(c)([outboxId]);
  const summary = await getStaffGiftCardSummary(db, result.giftCardId);
  return created(c, { giftCard: presentSummary(summary), code: formatGiftCardCode(result.code) });
});

// ── Adjust ──

app.openapi(GIFT_CARD_ADJUST.route, async (c) => {
  const db = c.get("db");
  const summary = await adjustGiftCardBalance(db, await GIFT_CARD_ADJUST.input(c, db, validatedRequest(c)));
  return ok(c, { giftCard: presentSummary(summary) });
});

// ── Update (status, expiry, owner, note) ──

/** A card edit's input, from its validated request (the route and its prepare). */
export function giftCardUpdateOf(giftCardId: string, body: Omit<GiftCardUpdateInput, "giftCardId" | "expiresAt"> & { expiresAt?: string | null }): GiftCardUpdateInput {
  return { ...body, giftCardId, expiresAt: parseExpiry(body.expiresAt) };
}

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.update",
  permission: PERMISSIONS.GIFT_CARDS_MANAGE,
  agent: { risk: "financial", confirmation: "required", batch: "forbidden" },
  when: "Use when changing a gift card's expiry, note or recipient, or disabling it.",
  method: "patch",
  path: "/{giftCardId}",
  tags: ["Admin - Gift cards"],
  summary: "Update a gift card",
  description: "Disable or enable, change or remove the expiry, change the owning customer or the staff note. Requires the current `version`.",
  request: {
    params: z.object({ giftCardId: z.string().min(4).max(80) }),
    body: jsonBody(z.object({
      version: z.number().int().min(1),
      status: z.enum(["active", "disabled"]).optional(),
      expiresAt: z.string().max(40).nullable().optional(),
      customerId: z.string().min(1).max(80).nullable().optional(),
      note: z.string().max(500).nullable().optional(),
    }).strict()),
  },
  responses: {
    200: jsonResponse("Updated gift card", successEnvelope(z.object({ giftCard: giftCardSummarySchema }))),
    ...errorResponses,
    409: conflictResponse,
  },
}), async (c) => {
  const summary = await updateGiftCardForStaff(c.get("db"), giftCardUpdateOf(c.req.valid("param").giftCardId, c.req.valid("json")));
  return ok(c, { giftCard: presentSummary(summary) });
});

// ── Resend ──

app.openapi(createRoute({
  operationId: "dashboard.gift_cards.resend",
  permission: PERMISSIONS.GIFT_CARDS_MANAGE,
  agent: { risk: "financial", confirmation: "required", batch: "forbidden" },
  when: "Use when a gift card's recipient needs its message again.",
  method: "post",
  path: "/{giftCardId}/resend",
  tags: ["Admin - Gift cards"],
  summary: "Send the gift card message again",
  description: "Queues the gift card email/SMS again to the card's recipient, else the order contact, else the owning customer.",
  request: { params: z.object({ giftCardId: z.string().min(4).max(80) }) },
  responses: { 200: jsonResponse("Queued", successEnvelope(z.object({ queued: z.boolean() }))), ...errorResponses },
}), async (c) => {
  const db = c.get("db");
  const { giftCardId } = c.req.valid("param");
  await readSendableGiftCard(db, giftCardId);
  const result = await recordAndSendNotification({
    db,
    send: notificationSender(c),
    notification: giftCardIssuedNotification(giftCardId, "admin-gift-card-resend", `:resend:${crypto.randomUUID()}`),
  });
  return ok(c, { queued: result.enqueued });
});

export { app as adminGiftCardRoutes };
