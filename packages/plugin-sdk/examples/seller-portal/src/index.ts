// Seller portal (`acme.sellers`): a seller signs in on the store itself, sees what of theirs was sold, and gives their
// products a photo.
//
// - A seller is a customer with the app's own role (`ctx.customers.roles`): staff give it on the customer's page and take
//   it away there. The store reads the roles with every request, so a seller whose role is gone is out at once.
// - `portal` and `photo` say `needs: "customer"`: the store asks for the sign-in, and nobody else reaches the code. What a
//   form says (which product) is only the form's word: `listings` says whose product it is.
// - `photo` declares `files`: the store checks and keeps the photo, private, before the handler runs. A refusal
//   (status 400 or more) deletes it again, so somebody who is no seller leaves nothing behind.
// - `media.import_file` makes that file a photo of the store: only then can anybody else see it. `products.update` puts it
//   on the product under the revision that was read before; when that fails the photo is deleted again. A product shows
//   eight at most, so no seller fills the store.

import { definePlugin, PLUGIN_API_VERSION, ui, type PluginManifestInput, type PluginRouteRequest } from "@scalius/plugin-sdk";

export const manifest = {
  id: "acme.sellers",
  name: "Seller portal",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Sellers sign in on your store, see their own sales and add photos to their products.",
  author: { name: "Acme" },
  scopes: ["read_orders", "read_customers", "write_products", "write_files"],
  events: ["order.created"],
  objects: {
    /** By product id. */
    listings: {
      name: "Listings",
      fields: [{ key: "seller_id", name: "Seller", type: "single_line_text" }, { key: "title", name: "Product", type: "single_line_text" }],
      indexes: ["seller_id"],
    },
    /** One a seller and order: what of the order is theirs, and nothing about who bought it. */
    sales: {
      name: "Sales",
      fields: [
        { key: "seller_id", name: "Seller", type: "single_line_text" },
        { key: "order_number", name: "Order", type: "single_line_text" },
        { key: "items", name: "Items", type: "multi_line_text" },
      ],
      indexes: ["seller_id"],
    },
  },
  routes: {
    admin: [{ name: "seller", methods: ["GET", "POST"], scope: "read_customers" }],
    public: [
      { name: "portal", methods: ["GET"], needs: "customer" },
      { name: "photo", methods: ["POST"], needs: "customer", files: [{ key: "photo", accept: ["image/jpeg", "image/png", "image/webp"] }] },
    ],
  },
  admin: { cards: [{ id: "seller", target: "customer", title: "Seller", route: "seller" }] },
  storefront: { proxy: true, components: [{ type: "portal_page", name: "Seller portal", targets: ["page"] }], stylesheet: true },
} satisfies PluginManifestInput;

const PORTAL = `/apps/${manifest.id}/portal`;
/** The signed-in customer's id while they are a seller. The roles are read with this request: one taken away counts now. */
const sellerOf = (request: PluginRouteRequest): string | null =>
  request.customer?.roles.some(({ role }) => role === "seller") ? request.customer.id : null;

/** What one product shows: without an end to it, whoever sends photos fills the store. */
const PHOTOS_PER_PRODUCT = 8;

export default definePlugin({
  manifest,
  events: {
    "order.created": async (event, ctx) => {
      const read = await ctx.api.call("orders.get", { path: { id: event.resource.id } });
      if (!read.ok || !read.data) throw new Error(`orders.get failed: ${read.error?.code ?? "unknown"}`);
      const { id, orderNumber, lines } = read.data.order;
      const items = new Map<string, string[]>();
      for (const line of lines) {
        const seller = line.productId ? (await ctx.objects.listings!.get(line.productId))?.seller_id as string | undefined : undefined;
        if (seller) items.set(seller, [...items.get(seller) ?? [], `${line.quantity} x ${line.title}`]);
      }
      // The same event again writes the same records.
      for (const [seller, sold] of items) await ctx.objects.sales!.put(`${id}:${seller}`, { seller_id: seller, order_number: String(orderNumber ?? id), items: sold.join("\n") });
    },
  },
  routes: {
    public: {
      portal: async (request, ctx) => {
        const seller = sellerOf(request);
        const mine = { where: { seller_id: seller ?? "" }, limit: 50 };
        const [sales, listings] = seller ? await Promise.all([ctx.objects.sales!.query(mine), ctx.objects.listings!.query(mine)]) : [];
        return {
          body: {
            page: {
              title: "Seller portal",
              component: "portal_page",
              props: {
                seller: seller !== null,
                sales: (sales?.records ?? []).map(({ id, data }) => ({ id, order: data.order_number, items: data.items })),
                products: (listings?.records ?? []).map(({ id, data }) => ({ id, title: data.title })),
                // The address keeps an earlier answer beside the last: a problem is always the last.
                sent: request.query.sent === "1" && !request.query.file_problem && !request.query.full,
                full: request.query.full === "1",
                problem: request.query.file_problem ?? null,
              },
            },
          },
        };
      },
      photo: async (request, ctx) => {
        const seller = sellerOf(request);
        const productId = (request.body as { product?: unknown } | null)?.product;
        const [photo] = request.files!.photo!;
        const listing = seller && typeof productId === "string" ? await ctx.objects.listings!.get(productId) : null;
        // No seller, or another seller's product: one answer for both, and the photo is deleted.
        if (!seller || typeof productId !== "string" || listing?.seller_id !== seller) return { status: 404, body: { redirect: PORTAL } };
        if (!photo) return { status: 422, body: { redirect: PORTAL } };
        // The product first: a photo nothing can show is not made.
        const read = await ctx.api.call("products.get", { path: { id: productId } });
        if (!read.ok || !read.data) return { status: 503, body: { redirect: PORTAL } };
        const { revision, media } = read.data.product;
        if (media.length >= PHOTOS_PER_PRODUCT) return { status: 409, body: { redirect: `${PORTAL}?full=1` } };
        const made = await ctx.api.call("media.import_file", { body: { fileId: photo.id }, idempotencyKey: `photo-${photo.id}` });
        // Its bytes started like a photo's and are none, or the store has no room for more.
        if (!made.ok || !made.data) return { status: made.status, body: { redirect: `${PORTAL}?file_problem=${made.error?.code === "quota_storage" ? "uploads_full" : "upload_type_not_accepted"}` } };
        const { file } = made.data;
        const saved = await ctx.api.call("products.update", { path: { id: productId }, body: { expectedRevision: revision, mediaIds: [file.id, ...media.map(({ mediaId }) => mediaId)] } });
        if (!saved.ok) {
          // Somebody saved the product meanwhile: the photo goes for good (the trash still takes room), and the seller sends it again.
          const trashed = await ctx.api.call("media.trash", { path: { id: file.id }, body: { expectedRevision: file.revision } });
          if (trashed.data) await ctx.api.call("app_content.delete", { body: { items: [{ type: "media", id: file.id, expectedRevision: trashed.data.file.revision }] } });
          return { status: 503, body: { redirect: PORTAL } };
        }
        await ctx.files.delete(photo.id);
        return { body: { redirect: `${PORTAL}?sent=1` } };
      },
    },
    admin: {
      seller: async (request, ctx) => {
        const customerId = request.method === "POST" ? (request.body as { customerId?: string } | null)?.customerId : request.query.id;
        if (!customerId) return { status: 422, body: ui.result({ toast: { message: "Open a customer first.", tone: "critical" } }) };
        const roles = ctx.customers.roles;
        const is = (await roles.list(customerId)).some(({ role }) => role === "seller");
        if (request.method === "POST") {
          await (is ? roles.revoke(customerId, "seller") : roles.grant(customerId, "seller"));
          return { body: ui.result({ toast: is ? "No longer a seller" : "Now a seller", refresh: true }) };
        }
        return {
          body: ui.view([
            ui.text(is ? `Sells on your store, and signs in at ${PORTAL}.` : "Not a seller."),
            ui.button(is ? "Stop selling" : "Make a seller", ui.route("seller", { body: { customerId } })),
          ]),
        };
      },
    },
  },
});
