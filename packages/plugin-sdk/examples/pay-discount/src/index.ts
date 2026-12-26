// Less for one way to pay: 5% off with bKash. The total follows the buyer's
// choice, and an unpaid order at that price can be paid by that method alone.
import { defineManifest, definePlugin, PLUGIN_API_VERSION, t } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.pay-discount",
  name: "Discount by payment method",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Takes a share off orders paid with the method you choose.",
  author: { name: "Acme" },
  functions: [{ point: "checkout.discounts", uses: ["paymentMethod"] }],
  settings: [
    { key: "method", label: "Payment method id", type: "text", required: true, default: "scalius.bkash:bkash", maxLength: 128 },
    { key: "percent", label: "Percent off", type: "number", min: 1, max: 50, default: 5 },
  ],
});

export default definePlugin({
  manifest,
  functions: {
    "checkout.discounts": (input, settings) => ({
      discounts: input.cart.paymentMethod?.id === settings.method
        ? [{
          title: t(input, { en: "Payment discount", bn: "পেমেন্ট ছাড়" }),
          target: { kind: "order" },
          value: { type: "percentage", percent: Number(settings.percent) },
          combinesWith: { product: true, order: true, shipping: true },
        }]
        : [],
    }),
  },
});
