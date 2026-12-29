// `orders.update_line_inputs`: an app's change of its own answer on an order's
// line, bound to this request: the inputs its manifest declares in the words
// of the order's page, and every active app's pricing for the check that the
// order costs the same (core orders/line-answers.ts, checkout/line-answer-price.ts).
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { orders } from "@scalius/database/schema";
import { appsChargeTheSame, checkoutLineInputs } from "@scalius/core/modules/checkout";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { changeOrderLineAnswers } from "@scalius/core/modules/orders";
import { listActiveCheckoutRegistrations } from "@scalius/core/modules/plugins";
import { priceIncrementForCurrency } from "@scalius/core/modules/settings";
import { readCheckoutAttributes, type FunctionCart } from "@scalius/shared/plugins";
import { createCheckoutAppFunctions, requestBuyerLanguage } from "../../plugins/checkout-functions";
import { getOptionalExecutionContext } from "../../utils/execution-context";
import { NotFoundError } from "../../utils/api-error";

const CHANNELS: ReadonlySet<string> = new Set(["online_store", "admin", "pos", "agent", "app"] satisfies FunctionCart["channel"][]);

export async function updateAppLineInputs(
  c: Context<{ Bindings: Env }>,
  input: { orderId: string; lineId: string; appId: string; answers: Record<string, string | null>; expectedRevision: number },
): Promise<void> {
  const db = c.get("db");
  const [order, registrations, store] = await Promise.all([
    db.select({
      currencyCode: orders.currencyCode, decimalPlaces: orders.currencyDecimalPlaces, channel: orders.channel, presence: orders.presence,
      customerId: orders.accountOwnerCustomerId, shippingCountry: orders.shippingCountryCode, billingCountry: orders.billingCountryCode, attributes: orders.attributes,
      subtotalMinor: orders.subtotalAmountMinor, shippingMinor: orders.shippingAmountMinor, discountMinor: orders.discountAmountMinor,
    }).from(orders).where(eq(orders.id, input.orderId)).get(),
    listActiveCheckoutRegistrations(db),
    readStoreCurrency(db),
  ]);
  if (!order) throw new NotFoundError("Order line not found");
  const apps = createCheckoutAppFunctions({
    env: c.env,
    language: requestBuyerLanguage(order.presence, undefined),
    ctx: getOptionalExecutionContext(c) as ExecutionContext | undefined,
    db,
    registrations,
    buyerRequest: null,
  });
  await changeOrderLineAnswers(db, {
    orderId: input.orderId,
    orderItemId: input.lineId,
    app: checkoutLineInputs(apps).find((app) => app.appId === input.appId) ?? { appId: input.appId, inputs: [] },
    answers: input.answers,
    expectedVersion: input.expectedRevision,
    keepsPrice: (before, after) => appsChargeTheSame(db, apps, {
      currency: { code: order.currencyCode, decimalPlaces: order.decimalPlaces, priceIncrementMinor: priceIncrementForCurrency(store, order.currencyCode) },
      storeCurrency: { code: store.code, decimalPlaces: store.decimalPlaces },
      channel: (CHANNELS.has(order.channel) ? order.channel : "online_store") as FunctionCart["channel"],
      customerId: order.customerId,
      marketCountry: order.shippingCountry ?? order.billingCountry,
      attributes: readCheckoutAttributes(order.attributes),
      subtotalMinor: order.subtotalMinor,
      shippingMinor: order.shippingMinor,
      discountMinor: order.discountMinor,
    }, before, after, {
      appId: input.appId,
      points: registrations.filter((registration) => registration.installation.pluginId === input.appId).map((registration) => registration.name),
    }),
  });
}
