// Charges as the test asks for them (`rows`, JSON): the charge tests' own app.
// A row is charged always, or (`when: "cash"`) when cash is collected at the
// door; `percentOfDue` works its amount out from what is due. `fail` throws.
import { definePlugin, PLUGIN_API_VERSION, type PluginManifestInput } from "@scalius/plugin-sdk";

export const manifest = {
  id: "acme.charges",
  name: "Charges",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  author: { name: "Acme" },
  description: "Adds the charges its settings name.",
  functions: [{ point: "checkout.charges", uses: ["paymentMethod"] }],
  settings: [
    { key: "rows", label: "Rows", type: "text", default: "[]", maxLength: 500 },
    { key: "fail", label: "Fail", type: "boolean", default: false },
  ],
} satisfies PluginManifestInput;

export interface TestCharge { key: string; title: string; amountMinor?: number; percentOfDue?: number; taxable: boolean; when?: "cash"; method?: string; currency?: "store" }

export default definePlugin({
  manifest,
  functions: {
    "checkout.charges": (input, settings) => {
      if (settings.fail) throw new Error("No charges today");
      const rows = JSON.parse(String(settings.rows)) as TestCharge[];
      return {
        charges: rows
          .filter((row) => (row.when !== "cash" || input.cart.paymentMethod?.cashOnDelivery) && (!row.method || row.method === input.cart.paymentMethod?.id))
          .map(({ key, title, amountMinor, percentOfDue, taxable, currency }) => ({
            key, title, taxable, ...(currency ? { currency } : {}),
            amountMinor: percentOfDue ? Math.round((input.dueMinor * percentOfDue) / 100) : amountMinor ?? 0,
          })),
      };
    },
  },
});
