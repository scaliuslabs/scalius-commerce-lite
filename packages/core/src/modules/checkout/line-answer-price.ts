// Whether the apps charge an order's lines the same after an app changes its
// own answer on one (orders/admin/line-answers.ts). The apps' own functions
// say so: each point that can move money runs on the order's cart with the old
// answers and with the new ones, and both runs must answer alike. The two are
// compared with each other, never with the price the order has, so a price
// list, a sale or a rate that moved since the order was placed does not matter.
import type { Database } from "@scalius/database/client";
import type { FunctionCart, PluginFunctionPoint } from "@scalius/shared/plugins";
import { isLineInputEntry, readLinePurchaseOptions, readOrderLineBundle, type ResolvedLineProperty } from "@scalius/shared/line-properties";
import { ServiceUnavailableError } from "@scalius/core/errors";
import { buildAppFunctionCart, loadAppFunctionCartFacts, type CheckoutAppFunctions } from "./app-functions";
import { lineInputAnswers } from "@scalius/shared/plugins/function-reads";
import { appCartFactIds } from "./app-reads";

/** The points that price lines and the order. Apps' delivery rates are not asked: the order's rate was chosen at checkout. */
const MONEY_POINTS = ["cart.line_prices", "checkout.discounts", "checkout.charges"] as const satisfies readonly PluginFunctionPoint[];

export interface PricedOrderLine {
  id: string;
  productId: string;
  variantId: string | null;
  productName: string | null;
  variantLabel: string | null;
  quantity: number;
  unitPriceMinor: number;
  entries: readonly ResolvedLineProperty[];
}

export interface PricedOrder {
  currency: { code: string; decimalPlaces: number; priceIncrementMinor: number };
  storeCurrency: { code: string; decimalPlaces: number };
  channel: FunctionCart["channel"];
  customerId: string | null;
  marketCountry: string | null;
  attributes: Record<string, string>;
  discountMinor: number;
  shippingMinor: number;
  subtotalMinor: number;
}

export async function appsChargeTheSame(
  db: Database,
  apps: CheckoutAppFunctions,
  order: PricedOrder,
  before: readonly PricedOrderLine[],
  after: readonly PricedOrderLine[],
  /** The app whose answer changes, and the points it prices at: it must answer both runs. */
  own: { appId: string; points: readonly string[] },
): Promise<boolean> {
  const points = MONEY_POINTS.filter((point) => apps.points.has(point));
  if (points.length === 0) return true;

  const charged = async (lines: readonly PricedOrderLine[]) => {
    const sources = lines.map((line) => {
      const bundle = readOrderLineBundle(line.entries, line.quantity);
      return {
        lineId: line.id,
        productId: line.productId,
        variantId: line.variantId ?? line.productId,
        title: line.variantLabel ? `${line.productName ?? ""} (${line.variantLabel})` : line.productName ?? "",
        quantity: line.quantity,
        unitPriceMinor: line.unitPriceMinor,
        discountMinor: 0,
        properties: line.entries.filter((entry) => isLineInputEntry(entry.key)),
        purchaseOptions: readLinePurchaseOptions(line.entries),
        bundle: bundle?.kind === "kit" ? { id: bundle.id, title: bundle.title, kind: "kit" as const, units: bundle.units, parent: bundle.parent } : null,
      };
    });
    const facts = await loadAppFunctionCartFacts(db, {
      ...appCartFactIds(sources),
      customerId: order.customerId,
      marketCountry: order.marketCountry,
      apps,
      points,
      attributes: order.attributes,
      discountCodes: [],
      lineInputs: lineInputAnswers(sources.map((line) => ({ properties: Object.fromEntries(line.properties.map(({ key, value }) => [key, value])) }))),
    });
    const cart = buildAppFunctionCart({
      currency: order.currency, storeCurrency: order.storeCurrency, channel: order.channel, lines: sources, facts,
      destination: null, discountCodes: [], attributes: order.attributes,
    });
    const dueMinor = Math.max(0, order.subtotalMinor + order.shippingMinor - order.discountMinor);
    const results = await Promise.all(points.map((point) => {
      if (point === "cart.line_prices") return apps.run(point, { cart, lines: cart.lines.map((line) => ({ lineId: line.lineId, source: "base" as const, bundle: null })) });
      return point === "checkout.discounts" ? apps.run(point, { cart })
        : apps.run(point, { cart, discountMinor: order.discountMinor, shippingMinor: order.shippingMinor, dueMinor });
    }));
    // An app left out for a fault says nothing about the price: try again rather than guess.
    if (points.some((point, index) => own.points.includes(point) && !results[index]!.some((result) => result.pluginId === own.appId))) {
      throw new ServiceUnavailableError("Your app's price for this answer could not be worked out now. Try again shortly.");
    }
    return results.map((each) => each.map(({ pluginId, output }) => {
      // What a discount holds in the app's records is no price.
      const { commit: _commit, ...money } = output as Record<string, unknown>;
      return [pluginId, money];
    }));
  };
  return JSON.stringify(await charged(before)) === JSON.stringify(await charged(after));
}
