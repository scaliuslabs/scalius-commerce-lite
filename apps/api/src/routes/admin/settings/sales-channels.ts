// Settings → Sales channels (docs/MARKETS-DESIGN.md D6), mounted at
// /admin/settings/sales-channels: the built-in channels (online store, Google,
// Meta, AI agents) and every channel an app declares. A channel can be
// switched off (not the online store; an app's follows the app) and sells the
// on-hand of the locations linked to it. Linking or unlinking a location
// advances every cache dependency (trigger) and queues a catalogue projection
// rebuild: the online store's stored availability bands read the links.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import type { Context } from "hono";
import {
  CHANNEL_PRODUCTS_PAGE_MAX,
  getSalesChannel,
  listChannelProducts,
  listSalesChannels,
  updateSalesChannel,
} from "@scalius/core/modules/sales-channels";
import { ok } from "../../../utils/api-response";
import { rebuildCatalogProjectionsAfterWrite } from "../../../background/catalog";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { presentSalesChannel, salesChannelRecordSchema, updateSalesChannelSchema } from "../../../schemas/sales-channels";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const TAG = "Admin - Sales channels";
const channelParam = z.object({ id: z.string().min(1).max(160) });
const channelEnvelope = successEnvelope(z.object({ channel: salesChannelRecordSchema }));

function noStore(c: Context) {
  c.header("Cache-Control", "private, no-store");
}

app.openapi(createRoute({
  operationId: "dashboard.sales_channels.list",
  // Settings → Sales channels (MARKETS-DESIGN D6). Product staff read the list
  // (the product page's Publishing card) and an app's channel products.
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
  when: "Use when asked where products are sold: online store, Google, Meta, AI agents, app channels.",
  method: "get",
  path: "/",
  tags: [TAG],
  summary: "Sales channels: where products are published",
  description: "The online store first, then Google, Meta, AI agents and each app's channels, with their status, the locations they sell from and how many products are published to each.",
  responses: { 200: jsonResponse("Sales channels", successEnvelope(z.object({ items: z.array(salesChannelRecordSchema) }))), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, { items: (await listSalesChannels(c.get("db"))).map(presentSalesChannel) });
});

app.openapi(createRoute({
  operationId: "dashboard.sales_channels.get",
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
  when: "Use when reading one sales channel.",
  method: "get",
  path: "/{id}",
  tags: [TAG],
  summary: "One sales channel",
  request: { params: channelParam },
  responses: { 200: jsonResponse("The channel", channelEnvelope), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, { channel: presentSalesChannel(await getSalesChannel(c.get("db"), c.req.valid("param").id)) });
});

app.openapi(createRoute({
  operationId: "dashboard.sales_channels.update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { moneyFields: { fields: {}, buyable: [{ input: "/body/status", equals: ["active"] }] } },
  when: "Use when switching a sales channel on or off or choosing its stock locations.",
  method: "patch",
  path: "/{id}",
  tags: [TAG],
  summary: "Switch a channel on or off, or choose the locations it sells from",
  description: "A channel sells the on-hand of its linked locations, less every reservation. Every channel sells every location until you unlink one. The online store is always on; an app's channel follows the app.",
  request: { params: channelParam, body: jsonBody(updateSalesChannelSchema) },
  responses: { 200: jsonResponse("The saved channel", channelEnvelope), ...errorResponses, 409: conflictResponse },
}), async (c) => {
  noStore(c);
  const { channel, locationsChanged } = await updateSalesChannel(c.get("db"), c.req.valid("param").id, c.req.valid("json"));
  if (locationsChanged) {
    // The online store's stored availability bands read the channel's locations.
    await rebuildCatalogProjectionsAfterWrite(c, c.get("db"), "sales-channels");
  }
  return ok(c, { channel: presentSalesChannel(channel) });
});

app.openapi(createRoute({
  operationId: "dashboard.sales_channels.products",
  permission: PERMISSIONS.PRODUCTS_VIEW,
  when: "Use when listing the products published to one sales channel.",
  method: "get",
  path: "/{id}/products",
  tags: [TAG],
  summary: "The products published to a channel, by id",
  description: "Keyset pages of product ids (trashed products left out): a sales-channel app syncs its listings from this and follows the `product.publication_changed` event.",
  request: {
    params: channelParam,
    query: z.object({
      cursor: z.string().min(1).max(64).optional().openapi({ description: "The `nextCursor` of the page before; leave it out for the first page." }),
      limit: z.coerce.number().int().min(1).max(CHANNEL_PRODUCTS_PAGE_MAX).optional(),
    }),
  },
  responses: {
    200: jsonResponse("A page of product ids", successEnvelope(z.object({ productIds: z.array(z.string()), nextCursor: z.string().nullable().openapi({ description: "Pass it as `cursor` for the next page; null on the last page." }) }))),
    ...errorResponses,
  },
}), async (c) => {
  noStore(c);
  const { cursor, limit } = c.req.valid("query");
  const page = await listChannelProducts(c.get("db"), c.req.valid("param").id, { after: cursor, limit });
  return ok(c, { productIds: page.productIds, nextCursor: page.nextAfter });
});

export { app as salesChannelsSettingsRoutes };
