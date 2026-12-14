// An operation's prepare: every read and refusal its write makes, run before
// anyone is asked to approve it, so no approval is spent on a change that
// then fails a business rule (a refund of an order nobody paid, cash recorded
// the wrong way, a hand-over of a cancelled order).
//
// A prepare is never a second copy of a rule. Each gated write service is
// split into a read-only `prepare` (it returns the plan or throws the
// refusal) and the write that runs that plan: `processRefund` runs
// `prepareRefund`, `recordOrderPayment` runs `prepareOrderPayment`, and so on.
// The route's own request mapping turns the validated request into the
// service's input for both, and the request is parsed here with the route's
// own schemas, so the prepare sees exactly what the route would. The write
// still runs its checks when it runs (the record can change in between): a
// prepare only says "this would be refused" early, it never decides what runs.
//
// Gated operations without a prepare are listed in prepare.census.test.ts,
// a list that only shrinks.
import type { Context } from "hono";
import type { z } from "@hono/zod-openapi";
import type { Database } from "@scalius/database/client";
import type { AgentOperationPolicy } from "../openapi/agent-operation-manifest";
import type { AgentOperationInput } from "./dispatch-error";
import { routeConfigForOperation } from "./route-validation";

/** The request as the route's validators hand it to its handler. */
/* eslint-disable @typescript-eslint/no-explicit-any -- the route's own schemas parsed these; the route's mapping functions type them. */
export interface PreparedRequest {
  param: Record<string, any>;
  json: any;
  header: Record<string, any>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

type Prepare = (c: Context, db: Database, request: PreparedRequest) => Promise<void>;

/** Every operation with a prepare, by operation id. */
export const OPERATION_PREPARES: Readonly<Record<string, Prepare>> = {
  "dashboard.orders.refund": async (c, db, { param, json, header }) => {
    const { dashboardRefundRequest, prepareOrderRefund } = await import("../routes/admin/orders-refund");
    await prepareOrderRefund(c, db, await dashboardRefundRequest(c, db, param.id, json, header["idempotency-key"]));
  },
  "dashboard.resources.refunds.create": async (c, db, { param, json, header }) => {
    const [{ prepareOrderRefund }, { resourceRefundRequest }] = await Promise.all([
      import("../routes/admin/orders-refund"),
      import("../routes/admin/resources-refunds"),
    ]);
    await prepareOrderRefund(c, db, await resourceRefundRequest(c, param.id, json, header["idempotency-key"]));
  },
  "dashboard.resources.payments.create": async (c, db, { param, json, header }) => {
    const [{ prepareOrderPayment }, { recordPaymentRequest }] = await Promise.all([
      import("@scalius/core/modules/payments"),
      import("../routes/admin/resources"),
    ]);
    await prepareOrderPayment(db, await recordPaymentRequest(c, db, param.id, json, header["idempotency-key"]));
  },
  "dashboard.orders.cod_update": async (_c, db, { param, json }) => {
    const { prepareCodAction } = await import("@scalius/core/modules/fulfilment");
    await prepareCodAction(db, param.id, json);
  },
  "dashboard.orders.fulfillment_create": async (c, db, { param, json }) => {
    const [{ prepareOrderFulfilment }, { dashboardHandOver, fulfilmentInputOf }] = await Promise.all([
      import("@scalius/core/modules/fulfilment"),
      import("../routes/admin/orders/fulfilments"),
    ]);
    await prepareOrderFulfilment(db, param.id, fulfilmentInputOf(await dashboardHandOver(c, json)));
  },
  "dashboard.resources.fulfillments.create": async (c, db, { param, json, header }) => {
    const [{ prepareOrderFulfilment }, { fulfilmentInputOf }, { resourceHandOver }] = await Promise.all([
      import("@scalius/core/modules/fulfilment"),
      import("../routes/admin/orders/fulfilments"),
      import("../routes/admin/resources"),
    ]);
    await prepareOrderFulfilment(db, param.id, fulfilmentInputOf(await resourceHandOver(c, json, header["idempotency-key"])));
  },
  "dashboard.discounts.activate": async (_c, db, { param }) => {
    const { prepareActivatePromotion } = await import("@scalius/core/modules/promotions");
    await prepareActivatePromotion(db, param.id);
  },
  "dashboard.gift_cards.adjust": async (c, db, { param, json, header }) => {
    const [{ prepareGiftCardAdjustment }, { staffGiftCardAdjustment }] = await Promise.all([
      import("@scalius/core/modules/gift-cards"),
      import("../routes/admin/gift-cards"),
    ]);
    await prepareGiftCardAdjustment(db, await staffGiftCardAdjustment(c, db, param.giftCardId, json, header["idempotency-key"]));
  },
  "dashboard.resources.gift_cards.adjust": async (c, db, { param, json, header }) => {
    const [{ prepareGiftCardAdjustment }, { appGiftCardAdjustment }] = await Promise.all([
      import("@scalius/core/modules/gift-cards"),
      import("../routes/admin/resources-gift-cards"),
    ]);
    await prepareGiftCardAdjustment(db, (await appGiftCardAdjustment(c, db, param.id, json, header["idempotency-key"])).input);
  },
  "dashboard.resources.payments.capture": async (_c, db, { param }) => {
    const { prepareAuthorizationCommand } = await import("@scalius/core/modules/payments");
    await prepareAuthorizationCommand(db, "capture", param.id);
  },
  "dashboard.resources.payments.void": async (_c, db, { param }) => {
    const { prepareAuthorizationCommand } = await import("@scalius/core/modules/payments");
    await prepareAuthorizationCommand(db, "void", param.id);
  },
  "dashboard.products.update_section": async (_c, db, { param, json }) => {
    if (param.section !== "base" || json?.section !== "base") return;
    const { assertBaseDiscountAllowed } = await import("@scalius/core/modules/product-admin");
    await assertBaseDiscountAllowed(db, param.id, json.patch ?? {});
  },
};

function parsed(schema: unknown, value: unknown): unknown {
  if (!schema || typeof (schema as z.ZodType).safeParse !== "function") return value;
  const result = (schema as z.ZodType).safeParse(value);
  return result.success ? result.data : value;
}

/** The request parsed by the route's own schemas (it already passed them: route-validation.ts). */
function preparedRequest(operation: AgentOperationPolicy, input: AgentOperationInput, headers: Headers): PreparedRequest {
  const route = routeConfigForOperation(operation.operationId, operation) as {
    request?: { params?: unknown; headers?: unknown; body?: { content?: Record<string, { schema?: unknown }> } };
  } | null;
  const request = route?.request ?? {};
  return {
    param: parsed(request.params, input.path ?? {}) as Record<string, unknown>,
    header: parsed(request.headers, Object.fromEntries(headers.entries())) as Record<string, unknown>,
    json: parsed(request.body?.content?.["application/json"]?.schema, input.body),
  };
}

/** True when this operation has a prepare. */
export function hasPrepare(operationId: string): boolean {
  return Object.hasOwn(OPERATION_PREPARES, operationId);
}

/**
 * Runs the operation's prepare on this request: throws the refusal the
 * operation itself would give (same status, code and details), or returns
 * when it would go on. Writes nothing.
 */
export async function prepareAgentOperation(
  c: Context,
  db: Database,
  operation: AgentOperationPolicy,
  input: AgentOperationInput,
  headers: Headers,
): Promise<void> {
  if (!hasPrepare(operation.operationId)) return;
  await OPERATION_PREPARES[operation.operationId]!(c, db, preparedRequest(operation, input, headers));
}
