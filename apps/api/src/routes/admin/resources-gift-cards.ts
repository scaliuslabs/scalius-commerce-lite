// Gift cards in the stable app API (operation-registry/README.md), mounted at
// /admin/resources: the same core issue, ledger and update paths as the
// dashboard (routes/admin/gift-cards.ts), in integer minor units of the
// card's currency. Every write is financial and confirmation-gated for
// agents; an app reaches them only under the Sensitive `write_gift_cards`.
//
// The card's code never reaches an app or an agent: an issue answers with the
// card (last four characters only), and `notify` has the store deliver the
// code to the recipient, else the owning customer. Recipient contacts are
// protected customer data.
//
// An app (security audit S2) is held to more, since whoever owns a card or
// receives its notification can spend it:
//   - its `notify` reaches only the owning customer's stored contact, never an
//     address the app supplies (a recipient contact is for staff to send to);
//   - it never changes the owner of a card that still has a balance;
//   - what it adds in a day (issues and top-ups) stays within the merchant's
//     `gift_cards.appDailyLimitMinor` (core `buildAppGiftCardValueStatements`).
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
  adjustGiftCardBalance,
  appGiftCardLimitError,
  buildAppGiftCardValueStatements,
  getStaffGiftCardSummary,
  giftCardExpiryFromMonths,
  isAppGiftCardLimitError,
  issueManualGiftCard,
  listGiftCardsForStaff,
  normalizeGiftCardMessage,
  parseGiftCardRecipientStrict,
  readAppGiftCardValueToday,
  updateGiftCardForStaff,
  type GiftCardAdjustmentInput,
  type GiftCardUpdateInput,
  type ManualGiftCardInput,
} from "@scalius/core/modules/gift-cards";
import type { Database } from "@scalius/database/client";
import { buildNotificationOutboxInsert } from "@scalius/core/modules/notifications";
import { priceIncrementForCurrency, readGiftCardSettings } from "@scalius/core/modules/settings";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { customers } from "@scalius/database/schema";
import { and, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { isWholeUnitIncrement } from "@scalius/shared/currency-policy";
import { isIncrementMultipleMinor, MAX_MINOR_AMOUNT, priceIncrementMessage } from "@scalius/shared/money";
import { created, ok } from "../../utils/api-response";
import { ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError, ValidationError } from "../../utils/api-error";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  serviceUnavailableResponse,
  successEnvelope,
} from "../../schemas/responses";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { GIFT_CARD_TRANSACTIONS_LISTED, readGiftCardRepresentation, readGiftCardRepresentations } from "../../events/representations";
import { notificationSender } from "../../background/notification-sender";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "./idempotency";
import { requestAppId, requestStaffId } from "./request-actor";
import { minorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
});

// A card (listed, read or written) and its ledger entries are the sealed
// representations a `gift_card` and a `gift_card_transaction` webhook
// delivery carry, so a truncated delivery's fetch hint (gift_cards.get)
// answers the same shapes.
const GiftCardTransactionResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.gift_card_transaction, "GiftCardTransactionResource");
const GiftCardResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.gift_card, "GiftCardResource");

/** The card and its newest ledger entries ({@link GIFT_CARD_TRANSACTIONS_LISTED}), newest first. */
async function readGiftCardResource(c: Context, giftCardId: string) {
  const read = await readGiftCardRepresentation(c.get("db"), giftCardId);
  if (!read) throw new NotFoundError("Gift card not found.");
  return read;
}

/** The staff member a write is recorded as; null for an app, which the ledger records as itself (`appId`). */
function actorId(c: Context): string | null {
  if (requestAppId(c)) return null;
  const id = requestStaffId(c);
  if (!id) throw new UnauthorizedError("Sign in again to manage gift cards.");
  return id;
}

/** ISO date-time → epoch seconds; null clears. Past expiries are refused. */
function parseExpiry(value: string | null | undefined): number | null | undefined {
  if (value === undefined || value === null) return value;
  const seconds = Math.floor(Date.parse(value) / 1000);
  if (!Number.isFinite(seconds)) throw new ValidationError("Enter a valid expiry date.", { field: "expiresAt" });
  if (seconds <= Math.floor(Date.now() / 1000)) throw new ValidationError("The expiry date must be in the future.", { field: "expiresAt" });
  return seconds;
}

/** An amount on the currency's price increment (a BDT store's default: whole taka). */
function assertIncrement(amountMinor: number, currencyCode: string, priceIncrementMinor: number, field: string): void {
  if (isIncrementMultipleMinor(Math.abs(amountMinor), priceIncrementMinor)) return;
  throw new ValidationError(isWholeUnitIncrement(currencyCode, priceIncrementMinor)
    ? `${field} must be a whole amount in ${currencyCode}.`
    : `${field}: ${priceIncrementMessage(currencyCode, priceIncrementMinor)}`, { field });
}

/**
 * An app's daily value guard for `amountMinor` more. It commits with a new
 * card or adjustment only: a replay returns before any batch, so it counts once.
 */
function appValueStatements(c: Context, pluginId: string, amountMinor: number, limitMinor: number): BatchItem<"sqlite">[] {
  return buildAppGiftCardValueStatements(c.get("db"), { pluginId, amountMinor, limitMinor });
}

/** Maps a batch the daily limit refused to the app's refusal (403 `app_gift_card_limit`). */
function appLimitRefusal(c: Context, pluginId: string | undefined, limitMinor: number, currencyCode: string) {
  return async (error: unknown): Promise<never> => {
    if (pluginId && isAppGiftCardLimitError(error)) {
      throw appGiftCardLimitError({ limitMinor, usedMinor: await readAppGiftCardValueToday(c.get("db"), pluginId), currencyCode });
    }
    throw error;
  };
}

const giftCardId = z.object({ id: z.string().min(4).max(80) });
/** Issuing or moving value: the key is required, so a retry after a lost response never issues twice. */
const valueKeyHeaders = z.object({
  "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
    description: "Required: one key makes one change; a repeat returns the first.",
  }),
});
const expectedRevision = z.number().int().positive().openapi({ description: "The card's `revision` you read; a card changed since is refused with 409." });
const giftCardEnvelope = successEnvelope(z.object({
  giftCard: GiftCardResource,
  transactions: z.array(GiftCardTransactionResource).openapi({ description: `The card's ledger, newest first: its newest ${GIFT_CARD_TRANSACTIONS_LISTED} entries.` }),
}));
const writeResponses = { ...errorResponses, 409: conflictResponse };

app.openapi(createRoute({
  operationId: "dashboard.resources.gift_cards.list",
  // Gift cards issue and move stored value: their own sensitive permissions.
  permission: PERMISSIONS.GIFT_CARDS_VIEW,
  // Gift cards (routes/admin/resources-gift-cards.ts): stored value, so every
  // write is financial and confirmation-gated for agents; an app needs the
  // Sensitive write_gift_cards. The code never leaves the store.
  when: "Use when an app lists gift cards with their balances, newest first, or only the active, disabled, expired or empty ones.",
  method: "get",
  path: "/gift-cards",
  tags: ["App API - Gift cards"],
  summary: "List gift cards, newest first",
  description: "Gift cards with their balances in minor units of `currency`. `status` narrows to active, disabled, expired or empty cards.",
  request: {
    query: z.object({
      status: z.enum(["active", "disabled", "expired", "empty"]).optional(),
      cursor: z.string().max(200).optional().openapi({ description: "The `nextCursor` of the page before; leave it out for the first page." }),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }),
  },
  responses: {
    200: jsonResponse("A page of gift cards", successEnvelope(z.object({
      giftCards: z.array(GiftCardResource),
      nextCursor: z.string().nullable().openapi({ description: "Pass it as `cursor` for the next page; null on the last page." }),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const page = await listGiftCardsForStaff(c.get("db"), { status: query.status, cursor: query.cursor, limit: query.limit });
  return ok(c, { giftCards: await readGiftCardRepresentations(c.get("db"), page.items.map((card) => card.id)), nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.gift_cards.get",
  permission: PERMISSIONS.GIFT_CARDS_VIEW,
  when: "Use when an app reads one gift card's balance, status and ledger in minor units.",
  method: "get",
  path: "/gift-cards/{id}",
  tags: ["App API - Gift cards"],
  summary: "Get a gift card and its ledger",
  request: { params: giftCardId },
  responses: { 200: jsonResponse("The gift card", giftCardEnvelope), ...errorResponses },
}), async (c) => ok(c, await readGiftCardResource(c, c.req.valid("param").id)));

const recipientInput = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  email: z.string().trim().max(254).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
}).strict();

const issueBody = z.object({
  amountMinor: minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT)).openapi({ description: "Its value, in minor units of the store currency." }),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional()
    .openapi({ description: "Omit for the store's default expiry; null for none." }),
  customerId: z.string().min(1).max(80).nullable().optional(),
  recipient: recipientInput.nullable().optional(),
  message: z.string().max(400).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  notify: z.boolean().default(false).openapi({ description: "Send the code to the recipient (else the owning customer) now. From an app: to the owning customer's own contact only." }),
}).strict();

/** The card a request issues, from its validated request, or its refusal (the route and its prepare). */
export async function appGiftCardOf(c: Context, db: Database, body: z.output<typeof issueBody>, headerKey: string | undefined) {
  const actorUserId = actorId(c);
  const [currency, settings] = await Promise.all([readStoreCurrency(db), readGiftCardSettings(db)]);
  if (!settings.ok) throw new ServiceUnavailableError("Gift-card settings can't be read right now. Try again.");
  assertIncrement(body.amountMinor, currency.code, currency.priceIncrementMinor, "amountMinor");
  const expiresAt = body.expiresAt === undefined
    ? giftCardExpiryFromMonths(settings.value.defaultExpiryMonths)
    : parseExpiry(body.expiresAt) ?? null;
  if (body.customerId) {
    const customer = await db.select({ id: customers.id }).from(customers)
      .where(and(eq(customers.id, body.customerId), isNull(customers.deletedAt))).get();
    if (!customer) throw new ValidationError("That customer doesn't exist.", { field: "customerId" });
  }
  const recipient = parseGiftCardRecipientStrict(body.recipient ?? null);
  const appPrincipal = c.get("pluginPrincipal");
  if (appPrincipal && body.notify) {
    if (recipient?.email || recipient?.phone) {
      throw new ForbiddenError("An app's notify sends the code to the owning customer's own contact only. Leave out the recipient's email and phone, or don't notify.");
    }
    if (!body.customerId) throw new ValidationError("notify sends the code to the owning customer: set customerId.", { field: "customerId" });
  }
  const notify = body.notify && Boolean(recipient?.email || recipient?.phone || body.customerId);
  const appValue = appPrincipal
    ? appValueStatements(c, appPrincipal.pluginId, body.amountMinor, settings.value.appDailyLimitMinor)
    : [];
  return {
    notify,
    appValue,
    refuseOverLimit: appLimitRefusal(c, appPrincipal?.pluginId, settings.value.appDailyLimitMinor, currency.code),
    input: {
      requestKey: await scopedRequestKey(c, "dashboard.resources.gift_cards.create", headerKey),
      amountMinor: body.amountMinor,
      currencyCode: currency.code,
      expiresAt,
      customerId: body.customerId ?? null,
      recipient,
      message: normalizeGiftCardMessage(body.message),
      note: body.note?.trim() || null,
      actorUserId,
      appId: requestAppId(c),
    } satisfies ManualGiftCardInput,
  };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.gift_cards.create",
  permission: PERMISSIONS.GIFT_CARDS_MANAGE,
  // Issuing or moving value requires the key: without one a retry issued again.
  agent: { risk: "financial", confirmation: "required", batch: "forbidden", idempotency: "required" },
  when: "Use when an app issues a gift card or store credit in minor units, optionally sending the code to the recipient.",
  method: "post",
  path: "/gift-cards",
  tags: ["App API - Gift cards"],
  summary: "Issue a gift card",
  description: "Issues a gift card in the store currency, in minor units at its price increment. The code is never returned: with `notify` the store sends it to the recipient, else the owning customer. An app's `notify` reaches only the owning customer's own contact (set `customerId`, no recipient email or phone), and what one app issues and tops up per UTC date stays within the store's limit (403 `app_gift_card_limit`, Gift cards > Settings). Send an Idempotency-Key: a repeat returns the first card.",
  request: {
    headers: valueKeyHeaders,
    body: jsonBody(issueBody),
  },
  responses: { 201: jsonResponse("The issued gift card", giftCardEnvelope), ...writeResponses, 503: serviceUnavailableResponse },
}), async (c) => {
  const db = c.get("db");
  const { input, notify, appValue, refuseOverLimit } = await appGiftCardOf(c, db, c.req.valid("json"), c.req.valid("header")["idempotency-key"]);
  let outboxId: string | null = null;
  const result = await issueManualGiftCard(db, getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>), input, (id) => {
    if (!notify) return appValue;
    const insert = buildNotificationOutboxInsert(db, {
      subjectType: "gift_card",
      subjectId: id,
      audience: "customer",
      notificationType: "gift_card_issued",
      dedupeKey: `gift_card_issued:${id}`,
      source: "app-api-gift-card-issue",
    });
    outboxId = insert.outboxId;
    return [...appValue, insert.statement as unknown as BatchItem<"sqlite">];
  }).catch(refuseOverLimit);
  if (result.created && outboxId) await notificationSender(c)([outboxId]);
  return created(c, await readGiftCardResource(c, result.giftCardId));
});

app.openapi(createRoute({
  operationId: "dashboard.resources.gift_cards.adjust",
  permission: PERMISSIONS.GIFT_CARDS_MANAGE,
  agent: { risk: "financial", confirmation: "required", batch: "forbidden", idempotency: "required", revision: "required" },
  when: "Use when an app adds to or takes from a gift card balance with a reason, in minor units (store credit, goodwill, corrections).",
  method: "post",
  path: "/gift-cards/{id}/adjust",
  tags: ["App API - Gift cards"],
  summary: "Add to or take from a gift card balance",
  description: "One ledger movement with a reason: a positive `amountMinor` adds value, a negative one removes it (never below zero), in minor units of the card's currency. An app adds value only to cards in the store currency, within its limit per UTC date (403 `app_gift_card_limit`). Send an Idempotency-Key: a repeat moves the balance once.",
  request: {
    params: giftCardId,
    headers: valueKeyHeaders,
    body: jsonBody(z.object({
      expectedRevision,
      amountMinor: minorMoney(z.number().int().min(-MAX_MINOR_AMOUNT).max(MAX_MINOR_AMOUNT).refine((value) => value !== 0, "Enter an amount to add or remove.")),
      reason: z.string().trim().min(1).max(500),
    }).strict()),
  },
  responses: { 200: jsonResponse("The gift card", giftCardEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { input, limit, storeCode } = await appGiftCardAdjustment(c, db, id, c.req.valid("json"), c.req.valid("header")["idempotency-key"]);
  await adjustGiftCardBalance(db, input).catch(appLimitRefusal(c, limit?.pluginId, limit?.limitMinor ?? 0, storeCode));
  return ok(c, await readGiftCardResource(c, id));
});

/** The app API adjustment's input, from its validated request (the route and its prepare). */
export async function appGiftCardAdjustment(
  c: Parameters<typeof actorId>[0],
  db: Database,
  id: string,
  body: { amountMinor: number; reason: string; expectedRevision?: number },
  headerKey: string | undefined,
): Promise<{ input: GiftCardAdjustmentInput; limit: { pluginId: string; limitMinor: number } | null; storeCode: string }> {
  const [card, store] = await Promise.all([getStaffGiftCardSummary(db, id), readStoreCurrency(db)]);
  assertIncrement(body.amountMinor, card.currencyCode, priceIncrementForCurrency(store, card.currencyCode), "amountMinor");
  // An app's top-up counts toward its daily limit, kept in the store currency.
  const appPrincipal = c.get("pluginPrincipal");
  let limit: { pluginId: string; limitMinor: number } | null = null;
  if (appPrincipal && body.amountMinor > 0) {
    if (card.currencyCode !== store.code) {
      throw new ForbiddenError(`An app adds value only to cards in the store currency (${store.code}).`);
    }
    const settings = await readGiftCardSettings(db);
    if (!settings.ok) throw new ServiceUnavailableError("Gift-card settings can't be read right now. Try again.");
    limit = { pluginId: appPrincipal.pluginId, limitMinor: settings.value.appDailyLimitMinor };
  }
  return {
    input: {
      giftCardId: id,
      amountMinor: body.amountMinor,
      reason: body.reason,
      requestKey: await scopedRequestKey(c, "dashboard.resources.gift_cards.adjust", headerKey),
      actorUserId: actorId(c),
      appId: requestAppId(c),
      expectedVersion: body.expectedRevision,
      ...(limit ? { extraStatements: appValueStatements(c, limit.pluginId, body.amountMinor, limit.limitMinor) } : {}),
    },
    limit,
    storeCode: store.code,
  };
}

/** A card edit's input, from its validated request (the route and its prepare). */
export function appGiftCardUpdateOf(
  c: Context,
  giftCardId: string,
  { expectedRevision: version, expiresAt, ...changes }: Pick<GiftCardUpdateInput, "status" | "customerId" | "note"> & { expectedRevision: number; expiresAt?: string | null },
): GiftCardUpdateInput {
  return {
    ...changes,
    giftCardId,
    version,
    expiresAt: parseExpiry(expiresAt),
    // An app never moves a card with a balance to another owner (who could reveal its code).
    ownerFixedWhileFunded: Boolean(c.get("pluginPrincipal")),
  };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.gift_cards.update",
  permission: PERMISSIONS.GIFT_CARDS_MANAGE,
  agent: { risk: "financial", confirmation: "required", batch: "forbidden", revision: "required" },
  when: "Use when an app disables or re-enables a gift card, or changes its expiry, owner or note.",
  method: "patch",
  path: "/gift-cards/{id}",
  tags: ["App API - Gift cards"],
  summary: "Disable, enable or re-date a gift card",
  description: "`status: disabled` stops a card being spent (its balance stays); `active` turns it back on. Also changes the expiry, the owning customer or the store's note. An app cannot change the owner of a card with a balance (403). Fields left out keep their value.",
  request: {
    params: giftCardId,
    body: jsonBody(z.object({
      expectedRevision,
      status: z.enum(["active", "disabled"]).optional(),
      expiresAt: z.string().datetime({ offset: true }).nullable().optional().openapi({ description: "null removes the expiry." }),
      customerId: z.string().min(1).max(80).nullable().optional(),
      note: z.string().max(500).nullable().optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("The gift card", giftCardEnvelope), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await updateGiftCardForStaff(c.get("db"), appGiftCardUpdateOf(c, id, c.req.valid("json")));
  return ok(c, await readGiftCardResource(c, id));
});

export { app as adminResourceGiftCardRoutes };
