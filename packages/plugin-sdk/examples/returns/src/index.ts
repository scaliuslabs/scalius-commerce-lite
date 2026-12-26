// Return requests (`acme.returns`): the buyer asks for a return on their own order page, a guest too.
//
// - `account.order` (the order in the account) and `order.confirmation` (the receipt, which a guest opens on Track your
//   order with a code) draw a small form of the store's own inputs once the order is delivered.
// - Its button calls the public route `return`, which says `needs: "order"`: the store proves the order again at the
//   press and hands it over as `request.order`. The handler never runs for anybody else, so there is no check to forget.
// - `orders.get` says what is on that order; the request is kept once per line, however often the buyer presses.
// - The store's own returns (`returns.create`) stay the merchant's: staff read the requests on the app's page and decide.

import { definePlugin, PLUGIN_API_VERSION, t, ui, type PluginManifestInput, type PluginExtensionHandler } from "@scalius/plugin-sdk";

const REASONS = [{ value: "size", label: "Wrong size" }, { value: "damaged", label: "Damaged" }, { value: "other", label: "Something else" }];
const FIELDS = [
  { key: "line", label: "Which item?", type: "text", required: true },
  { key: "reason", label: "Why?", type: "choice", required: true, choices: REASONS },
  { key: "note", label: "What happened? (optional)", type: "multiline", maxLength: 300 },
] satisfies NonNullable<NonNullable<NonNullable<PluginManifestInput["storefront"]>["extensions"]>[number]["fields"]>;

export const manifest = {
  id: "acme.returns",
  name: "Return requests",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Buyers ask for a return on their order page. You see each request with its reason.",
  author: { name: "Acme" },
  scopes: ["read_orders"],
  objects: {
    requests: {
      name: "Return requests",
      fields: [
        { key: "order_id", name: "Order", type: "single_line_text" },
        { key: "title", name: "Item", type: "single_line_text" },
        { key: "reason", name: "Reason", type: "single_line_text" },
        { key: "note", name: "Note", type: "multi_line_text" },
      ],
    },
  },
  routes: {
    admin: [{ name: "requests", methods: ["GET"] }],
    public: [{ name: "return", methods: ["POST"], needs: "order" }],
  },
  admin: { pages: [{ id: "requests", title: "Return requests", route: "requests", placement: "orders" }] },
  translations: {
    bn: {
      name: "ফেরতের অনুরোধ",
      storefront: { fields: {
        line: { label: "কোন পণ্যটি?" },
        reason: { label: "কেন?", choices: { size: "সাইজ মেলেনি", damaged: "নষ্ট ছিল", other: "অন্য কারণ" } },
        note: { label: "কী হয়েছে? (না লিখলেও চলবে)" },
      } },
    },
  },
  storefront: { proxy: true, extensions: [{ target: "account.order", fields: FIELDS }, { target: "order.confirmation", fields: FIELDS }] },
} satisfies PluginManifestInput;

const form: PluginExtensionHandler = (input) => {
  if (!input.order || !["delivered", "completed"].includes(input.order.status) || !input.orderLines?.length) return { ui: null };
  const say = (en: string, bn: string) => t(input.language, { en, bn });
  return {
    ui: ui.view([
      ui.disclosure(say("Return something", "কিছু ফেরত দিন"), [
        ui.field("line", { choices: input.orderLines.map((line) => ({ value: line.lineIds[0]!, label: line.title })) }),
        ui.field("reason"),
        ui.field("note"),
        ui.button(say("Ask for a return", "ফেরতের অনুরোধ করুন"), ui.route("return")),
      ]),
    ]),
  };
};

const words = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";

export default definePlugin({
  manifest,
  extensions: { "account.order": form, "order.confirmation": form },
  routes: {
    public: {
      return: async (request, ctx) => {
        const orderId = request.order!.id;
        const body = (request.body ?? {}) as Record<string, unknown>;
        const read = await ctx.api.call("orders.get", { path: { id: orderId } });
        if (!read.ok || !read.data) return { status: 503, body: ui.result({ errors: { line: "Try again in a minute." } }) };
        // The form is the buyer's word: only a line of the proven order counts, and only a reason of ours.
        const line = read.data.order.lines.find((entry) => entry.id === body.line);
        const reason = REASONS.find((choice) => choice.value === body.reason);
        if (!line || !reason) return { status: 422, body: ui.result({ errors: { line: "Choose the item and the reason." } }) };
        await ctx.objects.requests!.put(line.id, { order_id: orderId, title: line.title ?? "", reason: reason.label, note: words(body.note, 300) });
        return { body: ui.result({ toast: "Thank you. We will write to you about the return." }) };
      },
    },
    admin: {
      requests: async (request, ctx) => {
        const page = await ctx.objects.requests!.query({ limit: 25, cursor: request.query.cursor ?? null });
        return {
          body: ui.page([ui.card("Return requests", [ui.table({
            caption: "Return requests",
            columns: [{ key: "title", label: "Item" }, { key: "reason", label: "Reason" }, { key: "note", label: "Note" }],
            rows: page.records.map(({ id, data }) => ({ id, to: ui.to.resource("order", String(data.order_id)), cells: { title: String(data.title), reason: String(data.reason), note: String(data.note ?? "") } })),
            pagination: { next: page.nextCursor },
            empty: { title: "No requests yet", text: "A buyer asks on the page of a delivered order." },
          })])]),
        };
      },
    },
  },
});
