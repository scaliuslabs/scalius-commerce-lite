// Editing the items of a placed order, in the stable app API
// (operation-registry/README.md), mounted at /admin/resources: a preview that
// writes nothing and the confirm of exactly that preview. The dashboard, apps
// and assistants change an order through these two (core orders/admin/order-edit.ts).
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  confirmOrderEdit, LINE_FLOOR_REASONS, ORDER_EDIT_WARNINGS, orderEditFields, previewOrderEdit, refineOrderEdit, type OrderEditInput, type OrderEditServices,
} from "@scalius/core/modules/orders";
import { createManualOrderAppFunctions } from "@scalius/core/modules/checkout";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { minorMoney } from "@scalius/shared/money-field";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { createRoute } from "../../openapi/route";
import { autoFulfilAfterResponse } from "../../background/auto-fulfil";
import { notificationSender } from "../../background/notification-sender";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { ok } from "../../utils/api-response";
import { getOptionalExecutionContext } from "../../utils/execution-context";
import { sendOrderNotification } from "../../utils/order-notifications";
import { adminRouter } from "./admin-router";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "./idempotency";
import { OrderResource, readOrderResource } from "./order-resource";
import { manualOrderApps } from "./orders/create";
import { requireActorId } from "./request-actor";

const app = adminRouter();
const EDIT = "dashboard.resources.orders.update_items";

const amount = (description?: string) => {
  const minor = minorMoney(z.number().int().nonnegative(), "named");
  return description ? minor.openapi({ description }) : minor;
};
const beforeAfter = z.object({ beforeMinor: amount(), afterMinor: amount() }).openapi("OrderEditAmounts");

// Built in core, before this app's zod knows `openapi`: described in zod's own words.
const { lines, add, staffDiscountMinor, delivery, note } = orderEditFields.shape;
const editBody = z.object({
  expectedRevision: z.number().int().min(1).openapi({
    description: "The order `revision` you read (orders.get, or any order write's answer); a change since is refused with 409 `order_revision_conflict` and nothing changes.",
  }),
  lines: lines.describe("Lines whose units change, by the order's line id: the new quantity, 0 to take the line off. A line left out stays as it is."),
  add: add.describe("Items to add, each by its SKU at today's price (or `unitPriceMinor`), with the answers and purchase options it asks for. No code or automatic discount reaches them."),
  staffDiscountMinor: staffDiscountMinor.describe("The whole discount the store itself gives on the items, codes and apps' discounts apart. Left out: what the units that stay carry of it. Once anything was paid or sent it only goes up."),
  delivery: delivery.describe("The delivery charge, before tax where prices exclude it. `shippingMethodId` names one the order's address gets, null a charge set by hand; left out, the order keeps its method."),
  note: note.describe("The order's note; null clears it. Left out: it stays."),
}).strict();

const lineSchema = z.object({
  orderItemId: z.string().nullable().openapi({ description: "Null for a line the edit adds." }),
  moreOfOrderItemId: z.string().nullable().openapi({ description: "More units of this line, on a line of their own at the same price: they carry none of its old discount." }),
  addIndex: z.number().int().nullable().openapi({ description: "Its place in `add`; a kit's items share one." }),
  change: z.enum(["kept", "changed", "removed", "added"]),
  productId: z.string(),
  variantId: z.string().nullable(),
  title: z.string(),
  variantLabel: z.string().nullable(),
  unitPriceMinor: amount(),
  quantity: z.object({ before: z.number().int(), after: z.number().int() }),
  minQuantity: z.number().int().openapi({ description: "The fewest units the line may have; 0: it may go." }),
  minQuantityReason: z.enum(LINE_FLOOR_REASONS).nullable().openapi({
    description: "Why: `handed_over`, units are in a parcel or with the customer; `issued`, its licence key or gift card is given out; `refunded`, units were refunded; `price_lowered`, a refund lowered the price of units still to send; `on_record`, a failed refund or a cancelled return names the line.",
  }),
  unitsHandedOver: z.number().int(),
  unitsRefunded: z.number().int().openapi({ description: "Units a refund took off the order." }),
  kit: z.object({ id: z.string(), title: z.string(), perUnit: z.number().int() }).nullable().openapi({
    description: "The kit it was sold in: all lines with this id change together, `perUnit` units of this one for each kit.",
  }),
  discount: beforeAfter,
  tax: beforeAfter,
  total: beforeAfter,
});

const warningSchema = z.object({
  code: z.enum(ORDER_EDIT_WARNINGS).openapi({
    description: "`courier_told`: a carrier was told to collect `amountMinor` (left out when no amount was written down) and is not told again, though `dueMinor` is due. `deposit`: the deposit of `amountMinor` stays as agreed (`paid` or not). `discount_kept`: a code or an app's discount stays on the kept units though the order it was given for changed. `gift_kept`: a gift, or an item cheaper for buying another, stays so. `bundle_changed`: only part of an app's set changes. `charge_kept`: an app's charge keeps its amount. `app_answers_kept`: units with an app's answers (a booking) change, its answers stay. `message_lost`: a removed line's delivery message goes with it. `payment_page_closes`: the page the customer left open closes. `nothing_left_to_send`: the order goes on to `status`. `nothing_ships`: the delivery charge and address go.",
  }),
  orderItemIds: z.array(z.string()).optional(),
  appIds: z.array(z.string()).optional(),
  title: z.string().nullable().optional(),
  courierName: z.string().nullable().optional(),
  shipmentId: z.string().optional(),
  status: z.string().optional(),
  paid: z.boolean().optional(),
  amountMinor: amount().optional(),
  dueMinor: amount().optional(),
});

const previewSchema = z.object({
  orderId: z.string(),
  revision: z.number().int(),
  currencyCode: z.string(),
  decimalPlaces: z.number().int(),
  priceIncrementMinor: z.number().int().openapi({ description: "The step of every amount you send." }),
  pricesIncludeTax: z.boolean(),
  taxLabel: z.string().nullable(),
  changed: z.boolean().openapi({ description: "False when the edit changes nothing: the answer then says what may change." }),
  lines: z.array(lineSchema),
  discounts: z.array(z.object({
    source: z.enum(["store", "app", "staff"]),
    title: z.string().nullable(),
    code: z.string().nullable(),
    appId: z.string().nullable(),
    items: beforeAfter,
    delivery: beforeAfter,
  })).openapi({ description: "Each discount on the order and what it comes to: `store` a code or an automatic one, `app` an app's, `staff` the store's own." }),
  staffDiscount: beforeAfter.extend({ minMinor: amount(), maxMinor: amount() }).openapi({ description: "What `staffDiscountMinor` is and may be on these lines." }),
  delivery: beforeAfter.extend({
    methodId: z.string().nullable(),
    methodName: z.string().nullable(),
    locked: z.enum(["discount", "nothing_ships"]).nullable().openapi({ description: "Why the charge can't change: a discount pays for part of it, or nothing ships." }),
  }),
  charges: z.array(z.object({ appId: z.string(), key: z.string(), title: z.string(), amountMinor: amount() })),
  money: z.object({
    subtotal: beforeAfter, discount: beforeAfter, delivery: beforeAfter, charges: beforeAfter, tax: beforeAfter, total: beforeAfter,
    paid: beforeAfter,
    due: beforeAfter,
    giveBack: beforeAfter.openapi({ description: "Paid beyond what the order costs: yours to refund (`goodwill`: it is for no item). An edit never refunds." }),
  }),
  dueBy: z.enum(["cash_on_delivery", "invoice", "payment_link"]).nullable().openapi({ description: "How what is due reaches the store; null when nothing is due. An edit never charges a card." }),
  paymentStatus: z.object({ before: z.string(), after: z.string() }),
  warnings: z.array(warningSchema),
  quoteFingerprint: z.string().openapi({ description: "Confirm this preview with it." }),
});

/** The apps' rules and choices, and the tax provider, that an edit asks. */
async function editServices(c: Context<{ Bindings: Env }>, adds: boolean): Promise<OrderEditServices> {
  const db = c.get("db");
  const appProviders = requestAppProviders(c);
  if (!adds) return { appProviders };
  return { appProviders, apps: createManualOrderAppFunctions(db, await manualOrderApps(c.env, getOptionalExecutionContext(c) as ExecutionContext | undefined, db)) };
}
const editOf = ({ expectedRevision, ...change }: z.output<typeof editBody>): OrderEditInput => ({ expectedVersion: expectedRevision, ...change });
/** Whether it may take units the order does not have: only those are for the apps' rules. */
const mayAdd = (edit: OrderEditInput) => (edit.add?.length ?? 0) > 0 || (edit.lines ?? []).some((line) => line.quantity > 0);

const RULES = "Any open order with something left to send may change, paid or not, with a code or a deposit, or in part sent; 409 `order_items_locked` says why another can't (`details.reason`). A unit in a parcel, with the customer, refunded or given out as a key or gift card stays (400 `validation_error`, `reason` `line_units_fixed`). Units that stay keep their price, answers, tax rates and share of every discount; a unit taken off takes its share with it; more of a line costs what the line costs.";

app.openapi(createRoute({
  operationId: "dashboard.resources.orders.quote_items",
  permission: PERMISSIONS.ORDERS_EDIT,
  agent: { risk: "read", revision: "required" },
  when: "Use when changing what is in a placed order: add one more item, swap or exchange a size, a quantity, take an item off, a discount or the delivery charge. Shows the new lines, total and what is due first.",
  method: "post",
  path: "/orders/{id}/edits/quote",
  tags: ["App API - Orders"],
  summary: "Preview an edit of a placed order's items",
  description: `Works out what an edit makes of the order and writes nothing: every line, discount and amount before and after, what is then due or to give back, and what to warn staff of. With nothing to change it answers what may change. ${RULES}`,
  request: { params: z.object({ id: z.string().min(1).max(128) }), body: jsonBody(editBody.superRefine(refineOrderEdit)) },
  responses: { 200: jsonResponse("What the edit comes to", successEnvelope(previewSchema)) },
  errors: [409, 503],
}), async (c) => {
  const edit = editOf(c.req.valid("json"));
  const { expectedVersion, ...preview } = await previewOrderEdit(c.get("db"), c.req.valid("param").id, edit, await editServices(c, mayAdd(edit)));
  return ok(c, { ...preview, revision: expectedVersion });
});

app.openapi(createRoute({
  operationId: EDIT,
  permission: PERMISSIONS.ORDERS_EDIT,
  agent: { impact: "money", idempotency: "required", revision: "required", batch: "forbidden" },
  when: "Use when applying a previewed edit (items added, swapped or taken off, a discount, a delivery charge) to a placed order.",
  method: "post",
  path: "/orders/{id}/edits",
  tags: ["App API - Orders"],
  summary: "Edit a placed order's items",
  description: `Writes a previewed edit in one step: the lines, their stock, the discounts, tax and totals, what is due, and a line on the order's timeline that names who changed what. Send the same body as the preview with its \`quoteFingerprint\` and its total; 409 \`order_edit_changed\` when it would come to something else now. More to pay is a plain balance (the pay link, cash on delivery); paid beyond the new total is money to give back: an edit never refunds and never charges a card. ${RULES} \`order.updated\` follows. Answers the order.`,
  request: {
    params: z.object({ id: z.string().min(1).max(128) }),
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(editBody.extend({
      quoteFingerprint: z.string().regex(/^[a-f0-9]{64}$/).openapi({ description: "The preview's." }),
      expectedTotalMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT), "order").openapi({ description: "The preview's `money.total.afterMinor`: the order's total once it is edited." }),
      notifyCustomer: z.boolean().optional().openapi({ description: "Send the customer the updated order. Default false." }),
    }).superRefine(refineOrderEdit)),
  },
  responses: { 200: jsonResponse("The order", successEnvelope(z.object({
    order: OrderResource,
    changed: z.boolean().openapi({ description: "False when the edit changed nothing." }),
    giveBackMinor: minorMoney(z.number().int().nonnegative(), "order").openapi({ description: "Paid beyond what the order costs now, yours to refund." }),
  }))) },
  errors: [409, 503],
}), async (c) => {
  const { quoteFingerprint, expectedTotalMinor, notifyCustomer, ...body } = c.req.valid("json");
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const edit = editOf(body);
  const requestKey = await scopedRequestKey(c, EDIT, c.req.valid("header")["idempotency-key"]);
  const result = await confirmOrderEdit(db, orderId, { ...edit, requestKey, quoteFingerprint, expectedTotalMinor }, requireActorId(c, "Sign in again to change the order."), await editServices(c, mayAdd(edit)));
  if (result.changed && notifyCustomer) {
    // Once per edit, however often the request is repeated.
    await sendOrderNotification({ db, send: notificationSender(c), orderId, notificationType: "order_updated", dedupeKey: `order_updated:${orderId}:${result.version}`, source: "orders-edit" });
  }
  // A download or a gift card added to an order that owes nothing goes out now, as on a payment.
  if (result.changed && result.balanceDueMinor === 0) await autoFulfilAfterResponse(c, db, orderId, "order-edit");
  return ok(c, { order: await readOrderResource(db, orderId), changed: result.changed, giveBackMinor: result.giveBackMinor });
});

export { app as adminResourceOrderEditsRoutes };
