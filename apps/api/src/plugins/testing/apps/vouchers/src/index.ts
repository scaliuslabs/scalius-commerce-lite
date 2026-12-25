// Vouchers (`acme.vouchers`): codes an app gives out for a discount of the
// store, each good for one order.
//
// - checkout.discounts reads the record of each code the buyer typed
//   (`key: "discountCode"`) and claims an unused one for its discount: the
//   store's own discount applies, with its rules and limits.
// - The commit marks the code used and notes it under the order
//   (`key: "order"`), in the order's own write: of two buyers with one code
//   at the same moment, one order is placed.
// - An order that ends (`order.cancelled`, or `order.expired` for a checkout
//   never paid) gives its code back, once.
import { defineManifest, definePlugin, PLUGIN_API_VERSION, readMany, type PluginContextOf } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.vouchers",
  name: "Vouchers",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Gives out codes for a store discount, each good for one order.",
  author: { name: "Acme" },
  scopes: ["read_orders"],
  events: ["order.cancelled", "order.expired"],
  functions: [{
    point: "checkout.discounts",
    reads: [{ as: "vouchers", object: "vouchers", key: "discountCode" }, { as: "taken", object: "taken", key: "order" }],
  }],
  objects: {
    // Record id: the code, upper case.
    vouchers: { name: "Vouchers", fields: [{ key: "discount_id", name: "Discount", type: "single_line_text", required: true }, { key: "used", name: "Used", type: "boolean" }] },
    // Record id: the order that holds a voucher.
    taken: { name: "Vouchers in orders", fields: [{ key: "code", name: "Code", type: "single_line_text", required: true }] },
  },
});

/** `taken` goes in the same write as the code comes back, so an event sent again finds nothing to give back. */
async function giveBack(ctx: PluginContextOf<typeof manifest>, orderId: string): Promise<void> {
  const taken = await ctx.objects.taken.getVersion(orderId);
  if (!taken) return;
  const voucher = await ctx.objects.vouchers.get(taken.data.code);
  await ctx.objects.batch([
    { op: "delete", object: "taken", id: orderId, expectedRevision: taken.revision },
    ...(voucher ? [{ op: "put" as const, object: "vouchers", id: taken.data.code, record: { ...voucher, used: false } }] : []),
  ]);
}

export default definePlugin({
  manifest,
  functions: {
    "checkout.discounts": ({ reads }) => {
      const [code, voucher] = Object.entries(readMany<{ discount_id: string; used?: boolean }>(reads, "vouchers")).find(([, record]) => !record.data.used) ?? [];
      if (!code || !voucher) return { discounts: [] };
      return {
        discounts: [],
        claims: [{ code, discountId: voucher.data.discount_id }],
        commit: [{ as: "vouchers", key: code, record: { ...voucher.data, used: true } }, { as: "taken", record: { code } }],
      };
    },
  },
  events: {
    "order.cancelled": (event, ctx) => giveBack(ctx, event.facts.orderId),
    "order.expired": (event, ctx) => giveBack(ctx, event.facts.orderId),
  },
});
