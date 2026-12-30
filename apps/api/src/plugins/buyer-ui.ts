import { media } from "@scalius/database/schema";
import { and, inArray } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { resolveMediaUrl } from "@scalius/shared/media-url";
import { computedChoicesFit, type BuyerUiBlock } from "@scalius/shared/plugins/buyer-ui";
import { nodeTargets, pluginUiNodes } from "@scalius/shared/plugins/ui";
import { purchaseOptionId } from "@scalius/shared/plugins/ids";
import type { RegisteredPlugin } from "@scalius/core/modules/plugins";
import { filterEquals } from "@scalius/core/utils/in-json-array";
import { STOREFRONT_UI_SLOT_PAGES, type StorefrontUiSlotPage } from "@scalius/shared/plugins/storefront-protocol";

/** The page groups whose blocks may change the cart. */
const CART_SURFACES: ReadonlySet<StorefrontUiSlotPage> = new Set(["checkout", "cart_drawer", "cart"]);

/** Validate references against the app's approved declaration before exposing a tree. */
export async function prepareBuyerUiBlocks(db: Database, blocks: BuyerUiBlock[], registrations: readonly RegisteredPlugin[], mediaBase?: string, orderId?: string | null): Promise<BuyerUiBlock[]> {
  const installations = new Map(registrations.map((item) => [item.installation.pluginId, item.installation]));
  const ids = new Set<string>();
  /** Blocks with a button or a link for a route that asks for a proven order: the page then names the order it shows (`BuyerUiBlock.order`). */
  const onOrder = new Set<BuyerUiBlock>();
  const valid = blocks.filter((block) => {
    const installation = installations.get(block.appId);
    if (!installation) return false;
    const fields = new Set(block.attributes.map((field) => field.key));
    const { proxy } = installation.manifest.storefront;
    /** Whether this page may lead to that route of the app: one that asks for a proven order only where the page shows one. */
    const reaches = (name: string, method: string): boolean => {
      const route = proxy ? installation.manifest.routes.public.find((entry) => entry.name === name && (entry.methods as readonly string[]).includes(method)) : undefined;
      if (!route || (route.needs === "order" && !orderId)) return false;
      if (route.needs === "order") onOrder.add(block);
      return true;
    };
    for (const node of pluginUiNodes(block.ui)) {
      // Computed choices: over free text, over a date (valid days) or over a declared choice (its own values only).
      if (node.type === "field") {
        const attribute = (block.inputs ?? []).find((field) => field.key === node.attribute) ?? block.attributes.find((field) => field.key === node.attribute);
        if (!attribute || (node.choices && !computedChoicesFit(attribute, node.choices))) return false;
      }
      if (node.type === "button") {
        const action = node.action;
        if (action.kind === "cart" && action.op === "set_attribute" && !fields.has(action.key)) return false;
        // An app sets only its own declared line inputs, and only from a cart surface (the cart page, the payment step, the drawer, a line).
        if (action.kind === "cart" && action.op === "set_line_input"
          && (!CART_SURFACES.has(STOREFRONT_UI_SLOT_PAGES[block.target])
            || !(installation.manifest.checkout?.lineInputs ?? []).some((input) => input.key === action.key))) return false;
        // A line under a purchase option names one of the app's own declared options.
        if (action.kind === "cart" && action.op === "add_line" && action.purchaseOption
          && !(installation.manifest.checkout?.purchaseOptions ?? []).some((option) => purchaseOptionId(installation.pluginId, option.key) === action.purchaseOption)) return false;
        if (action.kind === "route" && !reaches(action.route, action.method ?? "POST")) return false;
      }
      // A link to one of its own pages.
      if (nodeTargets(node).some((to) => to.kind === "app-page" && !reaches(to.page, "GET"))) return false;
      if (node.type === "image" && typeof node.src === "object" && "media" in node.src) ids.add(node.src.media);
    }
    return true;
  });
  const urls: Record<string, string> = {};
  const allIds = [...ids];
  for (let offset = 0; offset < allIds.length; offset += 90) {
    const rows = await db.select({ id: media.id, objectKey: media.objectKey }).from(media)
      .where(and(inArray(media.id, allIds.slice(offset, offset + 90)), filterEquals(media.status, "ready"), filterEquals(media.kind, "image"))).all();
    for (const row of rows) {
      const url = resolveMediaUrl(row.objectKey, mediaBase);
      if (/^https?:\/\//.test(url)) urls[row.id] = url;
    }
  }
  return valid.map((block) => ({ ...block, ...(allIds.length ? { media: urls } : {}), ...(onOrder.has(block) ? { order: orderId! } : {}) }));
}
