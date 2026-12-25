// Payouts in the stable app API (operation-registry/README.md), mounted at
// /admin/resources: an app (a marketplace paying its sellers) sends money to
// a payee through an installed payout provider (the `payout` port) and reads
// the payouts it sent, never another app's. Only an app calls them (staff
// and agents: 403 `app_principal_required`), under the Sensitive
// `write_payouts`.
//
// `payouts.create` takes the required Idempotency-Key. The payout is
// committed `pending` before the provider call, one per key (core
// `recordPayout`); the provider is called with the payout's id, which it
// applies once (plugins/providers/payout.ts). A decline answers the payout
// `failed` with its `failureCode`. A provider answer that is unknown is 503
// `payout_outcome_unknown` (`details.payoutId`), which is never kept as the
// key's answer: repeat the same request with the same key and it is
// resubmitted, never sent twice. The key with a different request is 422
// `idempotency_key_reused`. Money is integer minor units of `currency`.
//
// `payouts.reverse` takes money back from a paid payout through its provider
// (a marketplace clawing back a seller's share after a refund), in part or
// whole, under the same rules: a required Idempotency-Key, the reversal
// committed `pending` before the provider call (core `recordPayoutReversal`)
// and applied once per reversal id, never more than the payout has left to
// give back. It answers the payout with its `reversals`.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import type { Context } from "hono";
import { payouts, PAYOUT_STATUSES } from "@scalius/database/schema";
import { getAppPayout, listAppPayouts, payoutRepresentations, PAYOUT_LIST_MAX } from "@scalius/core/modules/payouts";
import { keysetCondition } from "@scalius/core/utils/keyset";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import type { ListCursorShape } from "@scalius/shared/pagination";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { adminRouter } from "./admin-router";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { requestAppId } from "./request-actor";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  serviceUnavailableResponse,
  successEnvelope,
} from "../../schemas/responses";
import { nextCursorSchema } from "../../utils/bounded-page";
import { created, ok } from "../../utils/api-response";
import { AppError, NotFoundError } from "../../utils/api-error";
import { epochSeconds, keysetRowsPage, resourcePageQueryWith, updatedOrder } from "../../utils/resource-page";
import {
  PAYOUT_OUTCOME_UNKNOWN_CODE,
  PAYOUT_REVERSAL_OUTCOME_UNKNOWN_CODE,
  reversePayout,
  sendPayout,
} from "../../plugins/providers/payout";
import { minorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
});

const TAG = "App API - Payouts";
const PayoutResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.payout, "PayoutResource");
const payoutEnvelope = successEnvelope(z.object({ payout: PayoutResource }));
const idParam = z.object({ id: z.string().min(1).max(128) });
const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };

/** The calling app: payouts are sent and read by apps only. */
export function appIdOf(c: Context): string {
  const appId = requestAppId(c);
  if (!appId) throw new AppError(403, "app_principal_required", "Only an app sends and reads its payouts.");
  return appId;
}

const LIST_CURSOR: ListCursorShape = { sort: "updatedAt", direction: "asc", kinds: ["number"] };
const LIST_ORDER = updatedOrder(payouts.updatedAt, payouts.id);

app.openapi(createRoute({
  operationId: "dashboard.resources.payouts.list",
  // Payouts send money out of the store: one sensitive permission reads and
  // sends (the routes answer an app its own payouts only).
  permission: PERMISSIONS.PAYOUTS_MANAGE,
  // Payouts (routes/admin/resources-payouts.ts): money out of the store
  // through an app payout provider, apps only (the Sensitive write_payouts).
  // The payout is committed before the provider call, one per required
  // Idempotency-Key, and the provider applies it once per payout id.
  agent: { principals: ["app"] },
  when: "Use when an app lists the payouts it sent by updatedAt, or only pending, processing, paid or failed ones.",
  method: "get",
  path: "/payouts",
  tags: [TAG],
  summary: "List the app's payouts, least recently updated first",
  description: "The payouts this app sent (PayoutResource), in (updatedAt, id) order, money in minor units of `currency`. `status` narrows to pending, processing, paid or failed; start a sync with updatedSince and follow nextCursor. Another app's payouts are never listed.",
  request: {
    query: z.object({
      ...resourcePageQueryWith(PAYOUT_LIST_MAX, 20),
      status: z.enum(PAYOUT_STATUSES).optional().openapi({ description: "Only payouts in this status." }),
    }),
  },
  responses: {
    200: jsonResponse("A page of payouts", successEnvelope(z.object({ payouts: z.array(PayoutResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const appId = appIdOf(c);
  const query = c.req.valid("query");
  const db = c.get("db");
  const page = await keysetRowsPage({
    shape: LIST_CURSOR,
    after: (cursor) => keysetCondition(LIST_ORDER, cursor),
    cursor: query.cursor,
    limit: query.limit,
    where: [],
    rows: (after, limit) => listAppPayouts(db, {
      appId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.updatedSince ? { updatedSinceSeconds: epochSeconds(query.updatedSince) } : {}),
      ...(after ? { after } : {}),
      limit,
    }),
    load: (rows) => payoutRepresentations(db, rows),
    position: (payout) => ({ values: [epochSeconds(payout.updatedAt)], id: payout.id }),
  });
  return ok(c, { payouts: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.payouts.get",
  permission: PERMISSIONS.PAYOUTS_MANAGE,
  agent: { principals: ["app"] },
  when: "Use when an app reads one payout it sent: its status, provider reference and failure code.",
  method: "get",
  path: "/payouts/{id}",
  tags: [TAG],
  summary: "Get one of the app's payouts",
  description: "A payout this app sent, as `payout.created` and `payout.updated` deliveries carry it. Another app's payout reads as 404.",
  request: { params: idParam },
  responses: { 200: jsonResponse("The payout", payoutEnvelope), ...readResponses },
}), async (c) => {
  const db = c.get("db");
  const row = await getAppPayout(db, appIdOf(c), c.req.valid("param").id);
  if (!row) throw new NotFoundError("Payout not found");
  return ok(c, { payout: (await payoutRepresentations(db, [row]))[0]! });
});

/** Sending money: the key is required, so a retry after a lost response never pays twice. */
const payoutKeyHeaders = z.object({
  "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
    description: "Required: one key sends one payout; a repeat answers it (or resubmits it while its outcome is unknown).",
  }),
});

const PayoutCreateInput = z.object({
  providerId: z.string().min(3).max(160).openapi({ description: "The payout provider, `<app id>:<provider id>` (an installed, set-up payout app)." }),
  payeeRef: z.string().trim().min(1).max(128).openapi({ description: "Your own reference for the payee (a seller id)." }),
  payeeAccountRef: z.string().trim().min(1).max(256).optional().openapi({ description: "The provider's reference for the payee's account (a wallet number, a connected account id); leave it out when the provider looks it up from payeeRef." }),
  amountMinor: minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "named").openapi({ description: "What to send, in minor units of `currency`." }),
  currency: z.string().regex(/^[A-Z]{3}$/).openapi({ description: "ISO 4217 code of the amount." }),
  description: z.string().trim().min(1).max(200).optional().openapi({ description: "Shown on the payee's statement where the provider supports it." }),
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.payouts.create",
  permission: PERMISSIONS.PAYOUTS_MANAGE,
  agent: { principals: ["app"], risk: "financial", confirmation: "required", batch: "forbidden", openWorld: true, idempotency: "required" },
  when: "Use when an app pays a payee (a marketplace seller, an affiliate) through an installed payout provider, in minor units.",
  method: "post",
  path: "/payouts",
  tags: [TAG],
  summary: "Send a payout to a payee",
  description: "Records the payout (pending) and sends it through the payout provider, which applies it once per payout id. Answers 201 with the payout: processing, paid, or failed with its `failureCode` (a decline). An unknown provider answer is 503 `payout_outcome_unknown` with `details.payoutId`: repeat the same request with the same Idempotency-Key to resubmit it; it is never sent twice. A repeat of an answered payout answers it without calling the provider. The key with another request is refused for good: 422 `idempotency_key_reused` (after the key's 24 hours with `details.payoutId`); a provider that is not an installed, active, set-up payout provider is 422 `payout_provider_unavailable`, with nothing recorded. Only an app sends payouts.",
  request: { headers: payoutKeyHeaders, body: jsonBody(PayoutCreateInput) },
  responses: {
    200: jsonResponse("The payout this key already sent", payoutEnvelope),
    201: jsonResponse("The payout", payoutEnvelope),
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const appId = appIdOf(c);
  const body = c.req.valid("json");
  const result = await sendPayout(c, {
    appId,
    providerId: body.providerId,
    payeeRef: body.payeeRef,
    payeeAccountRef: body.payeeAccountRef ?? null,
    amountMinor: body.amountMinor,
    currency: body.currency,
    description: body.description ?? null,
    idempotencyKey: c.req.valid("header")["idempotency-key"],
  });
  if (result.outcome === "unknown") {
    throw new AppError(503, PAYOUT_OUTCOME_UNKNOWN_CODE,
      "The payout is recorded, but the provider's answer is unknown. Send the same request again with the same Idempotency-Key to resubmit it; it is never sent twice.",
      { payoutId: result.payout.id, status: result.payout.status });
  }
  const answer = { payout: (await payoutRepresentations(c.get("db"), [result.payout]))[0]! };
  return result.created ? created(c, answer) : ok(c, answer);
});

const reversalEnvelope = successEnvelope(z.object({
  payout: PayoutResource,
  reversalId: z.string().min(1).max(128).openapi({ description: "The reversal this request made: its entry in `payout.reversals`." }),
}));

const PayoutReverseInput = z.object({
  amountMinor: minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "named").openapi({ description: "What to take back, in minor units of the payout's currency: at most what the payout has left to give back." }),
  currency: z.string().regex(/^[A-Z]{3}$/).openapi({ description: "The payout's currency (ISO 4217)." }),
  reason: z.string().trim().min(1).max(200).optional().openapi({ description: "Why (a refund of order …); the provider may show it to the payee." }),
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.payouts.reverse",
  permission: PERMISSIONS.PAYOUTS_MANAGE,
  agent: { principals: ["app"], risk: "financial", confirmation: "required", batch: "forbidden", openWorld: true, idempotency: "required" },
  when: "Use when an app takes money back from a paid payout it sent (a seller's share after a refund), in part or whole, in minor units.",
  method: "post",
  path: "/payouts/{id}/reverse",
  tags: [TAG],
  summary: "Take money back from a paid payout",
  description: "Records a reversal of one of the app's paid payouts (pending) and sends it through the payout's provider, which applies it once per reversal id. Partial reversals are allowed; together the reversals that have not failed never take back more than the payout. Answers 201 with the payout and `reversalId`, the reversal's entry in its `reversals`: processing, reversed, or failed with its `failureCode` (a decline). An unknown provider answer is 503 `payout_reversal_outcome_unknown` with `details.reversalId`: repeat the same request with the same Idempotency-Key to resume it; it is never applied twice. A repeat of an answered reversal answers it without calling the provider. Refused with nothing recorded: another app's payout (404), a payout that is not paid (409 `payout_not_reversible`), more than it has left (409 `payout_reversal_exceeds_payout`, `details.reversibleMinor`), another currency (422 `payout_reversal_currency_mismatch`), a provider that cannot reverse (422 `payout_reversal_unsupported`). The key with another request is refused for good: 422 `idempotency_key_reused` (after the key's 24 hours with `details.reversalId`).",
  request: {
    params: idParam,
    headers: z.object({
      "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
        description: "Required: one key takes back one amount; a repeat answers it (or resumes it while its outcome is unknown).",
      }),
    }),
    body: jsonBody(PayoutReverseInput),
  },
  responses: {
    200: jsonResponse("The payout, with the reversal this key already made", reversalEnvelope),
    201: jsonResponse("The payout, with the new reversal", reversalEnvelope),
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const appId = appIdOf(c);
  const body = c.req.valid("json");
  const payoutId = c.req.valid("param").id;
  const db = c.get("db");
  const result = await reversePayout(c, {
    appId,
    payoutId,
    amountMinor: body.amountMinor,
    currency: body.currency,
    reason: body.reason ?? null,
    idempotencyKey: c.req.valid("header")["idempotency-key"],
  });
  if (result.outcome === "unknown") {
    throw new AppError(503, PAYOUT_REVERSAL_OUTCOME_UNKNOWN_CODE,
      "The reversal is recorded, but the provider's answer is unknown. Send the same request again with the same Idempotency-Key to resume it; it is never applied twice.",
      { payoutId, reversalId: result.reversal.id, status: result.reversal.status });
  }
  const row = await getAppPayout(db, appId, payoutId);
  if (!row) throw new NotFoundError("Payout not found");
  const answer = { payout: (await payoutRepresentations(db, [row]))[0]!, reversalId: result.reversal.id };
  return result.created ? created(c, answer) : ok(c, answer);
});

export { app as adminResourcePayoutRoutes };
