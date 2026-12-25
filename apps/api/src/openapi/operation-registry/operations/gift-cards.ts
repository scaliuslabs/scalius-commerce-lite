// A staff gift-card balance adjustment (gift-cards.ts), and the vocabulary
// every gift-card value write shares: the card summary, the retry key and a
// staff-entered amount on the store's price increment.
import { z } from "@hono/zod-openapi";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { getStaffGiftCardSummary, prepareGiftCardAdjustment, type GiftCardAdjustmentInput } from "@scalius/core/modules/gift-cards";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { priceIncrementForCurrency } from "@scalius/core/modules/settings";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { isWholeUnitIncrement } from "@scalius/shared/currency-policy";
import { isIncrementMultipleMinor, priceIncrementMessage, toMinor } from "@scalius/shared/money";
import { majorMoney } from "@scalius/shared/money-field";
import { conflictResponse, errorResponses, successEnvelope } from "../../../schemas/responses";
import { protectedField as pii } from "../../../schemas/protected";
import { UnauthorizedError, ValidationError } from "../../../utils/api-error";
import { idempotencyKeyHeaderSchema } from "../../../routes/admin/idempotency";
import { requiredRequestKey } from "../../../routes/admin/idempotency-key";
import { requestAppId, requestStaffId } from "../../../routes/admin/request-actor";
import { defineOperation } from "../define";

/** The staff member who issues or adjusts (null for an app, which `requestAppId` names). */
export function staffId(c: Parameters<typeof requestStaffId>[0]): string | null {
  if (requestAppId(c)) return null;
  const id = requestStaffId(c);
  if (!id) throw new UnauthorizedError("Sign in again to manage gift cards.");
  return id;
}

const isoTimestamp = z.string().openapi({ format: "date-time" });

export const giftCardSummarySchema = z.object({
  id: z.string(),
  last4: z.string(),
  currencyCode: z.string(),
  initialAmount: z.number(),
  initialAmountMinor: z.number().int(),
  balance: z.number(),
  balanceMinor: z.number().int(),
  status: z.enum(["active", "disabled"]),
  expiresAt: isoTimestamp.nullable(),
  expired: z.boolean(),
  source: z.enum(["purchase", "manual", "refund"]),
  customer: z.object({ id: z.string(), name: pii("name", z.string()) }).nullable(),
  recipientName: pii("name", z.string().nullable()),
  recipientContactMasked: z.string().nullable(),
  createdAt: isoTimestamp,
  version: z.number().int(),
}).openapi("AdminGiftCardSummary");

/** A staff-entered amount, on the store's price increment (a BDT store's default: whole taka). */
export function amountToMinor(amount: number, currencyCode: string, priceIncrementMinor: number, label: string): number {
  // An adjustment may take balance off; toMinor reads amounts, never signs.
  const minor = Math.sign(amount) * toMinor(Math.abs(amount), getDecimalPlaces(currencyCode));
  if (!Number.isSafeInteger(minor)) throw new ValidationError(`${label} is not a valid amount.`);
  if (!isIncrementMultipleMinor(Math.abs(minor), priceIncrementMinor)) {
    throw new ValidationError(isWholeUnitIncrement(currencyCode, priceIncrementMinor)
      ? `${label} must be a whole amount in ${currencyCode}.`
      : `${label}: ${priceIncrementMessage(currencyCode, priceIncrementMinor)}`);
  }
  return minor;
}

/** Issuing or moving value takes one key, in the body or as the Idempotency-Key header (`requiredRequestKey`). */
export const keyReusedResponse = {
  description: "Another request under a used key (`idempotency_key_reused`): the key's request was recorded",
  content: { "application/json": { schema: errorResponses[400].content["application/json"].schema } },
};

export const requestKeySchema = z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9:_-]+$/).optional().openapi({
  description: "One key per change: a repeat returns the first. Required unless the Idempotency-Key header carries it; it wins when both are sent.",
});
export const valueKeyHeaders = z.object({
  "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].openapi({
    description: "The retry key, instead of body.requestKey.",
  }),
});

const adjustBody = z.object({
  requestKey: requestKeySchema,
  amount: majorMoney(z.number()),
  reason: z.string().trim().min(1).max(500),
}).strict();

export const GIFT_CARD_ADJUST = defineOperation({
  route: {
    operationId: "dashboard.gift_cards.adjust",
    method: "post",
    path: "/{giftCardId}/adjust",
    tags: ["Admin - Gift cards"],
    summary: "Adjust a gift card balance",
    description: "Adds (positive) or removes (negative) balance with a required reason, as one ledger transaction. Idempotent by `requestKey` (or the Idempotency-Key header); one is required: the same adjustment again answers the card, and another adjustment under the key is refused (422 `idempotency_key_reused`): the key's adjustment was applied.",
    request: {
      params: z.object({ giftCardId: z.string().min(4).max(80) }),
      headers: valueKeyHeaders,
      body: { required: true, content: { "application/json": { schema: adjustBody } } },
    },
    responses: {
      200: {
        description: "Adjusted gift card",
        content: { "application/json": { schema: successEnvelope(z.object({ giftCard: giftCardSummarySchema })) } },
      },
      ...errorResponses,
      409: conflictResponse,
      422: keyReusedResponse,
    },
  },
  // Gift cards issue money: their own sensitive permission, never folded into orders permissions.
  permission: { permission: PERMISSIONS.GIFT_CARDS_MANAGE },
  // Stored value: confirmation-gated, one retry key (body or Idempotency-Key header).
  agent: { risk: "financial", confirmation: "required", batch: "forbidden", idempotency: "required" },
  when: "Use when adding to or taking from a gift card's balance.",
  input: async (c, db, { param, json, header }: { param: { giftCardId: string }; json: z.infer<typeof adjustBody>; header: { "idempotency-key"?: string } }): Promise<GiftCardAdjustmentInput> => {
    const { giftCardId } = param;
    const requestKey = await requiredRequestKey(c, "dashboard.gift_cards.adjust", header["idempotency-key"], json.requestKey, "requestKey");
    const [card, store] = await Promise.all([getStaffGiftCardSummary(db, giftCardId), readStoreCurrency(db)]);
    const amountMinor = amountToMinor(json.amount, card.currencyCode, priceIncrementForCurrency(store, card.currencyCode), "The adjustment");
    return { giftCardId, amountMinor, reason: json.reason, requestKey, actorUserId: staffId(c), appId: requestAppId(c) };
  },
  prepare: (_c, db, input) => prepareGiftCardAdjustment(db, input),
});
