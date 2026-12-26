// A fee for cash: ৳20 more when the courier collects the money, a row of its
// own at checkout, on the receipt and on the invoice.
import { defineManifest, definePlugin, PLUGIN_API_VERSION, t } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.cash-fee",
  name: "Cash fee",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Adds a fee to orders paid in cash at the door.",
  author: { name: "Acme" },
  functions: [{ point: "checkout.charges", uses: ["paymentMethod"] }],
  settings: [{ key: "fee", label: "Cash fee (in your store currency)", type: "number", min: 0, default: 20 }],
});

export default definePlugin({
  manifest,
  functions: {
    "checkout.charges": (input, settings) => ({
      // True for cash on delivery and for an advance whose rest is cash: ask this, never the method's id.
      charges: input.cart.paymentMethod?.cashOnDelivery
        ? [{ key: "cash_fee", title: t(input, { en: "Cash on delivery fee", bn: "ক্যাশ অন ডেলিভারি ফি" }), amountMinor: Math.round(Number(settings.fee) * 10 ** input.cart.storeCurrency.decimalPlaces), currency: "store", taxable: true }]
        : [],
    }),
  },
});
