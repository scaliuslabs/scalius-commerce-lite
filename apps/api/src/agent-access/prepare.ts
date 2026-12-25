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
// Gated operations without a prepare are listed in prepare.census.test.ts, a
// list that only shrinks.
import type { Context } from "hono";
import type { z } from "@hono/zod-openapi";
import type { Database } from "@scalius/database/client";
import type { AgentOperationPolicy } from "../openapi/agent-operation-manifest";
import type { AgentOperationInput } from "./dispatch-error";
import { routeConfigForOperation } from "./route-validation";
import type { ValidatedRequest } from "../openapi/operation-registry/define";

type Prepare = (c: Context, db: Database, request: ValidatedRequest) => Promise<void>;

/** The prepare a declaration carries (operation-registry/define.ts): its request mapping, then its read-only plan. */
function declared<Input>(load: () => Promise<{
  input: (c: Context, db: Database, request: ValidatedRequest) => Promise<Input>;
  prepare: (c: Context, db: Database, input: Input) => Promise<unknown>;
}>): Prepare {
  return async (c, db, request) => {
    const operation = await load();
    await operation.prepare(c, db, await operation.input(c, db, request));
  };
}

/** A price list is one thing to the dashboard and to an app: one check for each of its two writes. */
const prepareNewPriceList: Prepare = async (_c, db, { json }) => {
  const [{ prepareCreatePriceList }, { newPriceListInput }] = await Promise.all([
    import("@scalius/core/modules/price-lists"),
    import("../schemas/price-lists"),
  ]);
  await prepareCreatePriceList(db, newPriceListInput(json));
};
const preparePriceListEdit: Prepare = async (_c, db, { param, json }) => {
  const [{ prepareUpdatePriceList }, { priceListEditInput }] = await Promise.all([
    import("@scalius/core/modules/price-lists"),
    import("../schemas/price-lists"),
  ]);
  await prepareUpdatePriceList(db, param.id, priceListEditInput(json));
};

/**
 * By operation id. Services and declarations load when an agent's change is
 * prepared, never at the admin boundary's start.
 */
export const OPERATION_PREPARES: Readonly<Record<string, Prepare>> = {
  "dashboard.orders.refund": declared(async () => (await import("../openapi/operation-registry/operations/refunds")).ORDER_REFUND),
  "dashboard.resources.refunds.create": declared(async () => (await import("../openapi/operation-registry/operations/refunds")).APP_REFUND),
  "dashboard.resources.payments.create": declared(async () => (await import("../openapi/operation-registry/operations/payments")).RECORD_PAYMENT),
  "dashboard.gift_cards.adjust": declared(async () => (await import("../openapi/operation-registry/operations/gift-cards")).GIFT_CARD_ADJUST),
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
  "dashboard.orders.bulk_fulfill": async (_c, db, { json }) => {
    const { prepareBulkFulfillOrders } = await import("@scalius/core/modules/fulfilment");
    await prepareBulkFulfillOrders(db, json.orderIds);
  },
  "dashboard.price_lists.create": prepareNewPriceList,
  "dashboard.resources.price_lists.create": prepareNewPriceList,
  "dashboard.price_lists.update": preparePriceListEdit,
  "dashboard.resources.price_lists.update": preparePriceListEdit,
  "dashboard.customers.reset_sign_in": async (_c, db, { param, json }) => {
    const [{ prepareCustomerSignInReset }, { signInResetContact }] = await Promise.all([
      import("@scalius/core/modules/customers"),
      import("../routes/admin/customers"),
    ]);
    await prepareCustomerSignInReset(db, param.id, signInResetContact(json));
  },
  "dashboard.resources.theme.apply_template": async (c, db, { json }) => {
    const { prepareApplyTemplate } = await import("../routes/admin/resources-theme");
    await prepareApplyTemplate(c, db, json);
  },
  "dashboard.discounts.create": async (_c, db, { json }) => {
    const [{ prepareCreatePromotion }, { serviceRule, withWireRefusals }] = await Promise.all([
      import("@scalius/core/modules/promotions"),
      import("../routes/admin/discount-wire"),
    ]);
    await withWireRefusals(() => prepareCreatePromotion(db, serviceRule(json)));
  },
  "dashboard.discounts.update": async (_c, db, { param, json }) => {
    const [{ prepareUpdatePromotion }, { serviceUpdate, withWireRefusals }] = await Promise.all([
      import("@scalius/core/modules/promotions"),
      import("../routes/admin/discount-wire"),
    ]);
    await withWireRefusals(() => prepareUpdatePromotion(db, param.id, serviceUpdate(json)));
  },
  "dashboard.discounts.activate": async (_c, db, { param }) => {
    const { prepareActivatePromotion } = await import("@scalius/core/modules/promotions");
    await prepareActivatePromotion(db, param.id);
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
function preparedRequest(operation: AgentOperationPolicy, input: AgentOperationInput, headers: Headers): ValidatedRequest {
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
