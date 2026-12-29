// Layouts (storefront-theme/layouts.ts): what a product page, a listing, a
// page or a post can look like. Listing them with the things that use them and
// giving one to many things at once change nothing in the theme; making,
// changing and removing one are edits of the shared draft, live on publish.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { ForbiddenError } from "@scalius/core/errors";
import {
  LAYOUT_ASSIGN_MAX,
  LAYOUT_USER_KINDS,
  assignThemeLayout,
  listThemeLayouts,
  removeThemeLayout,
  saveThemeLayout,
  type LayoutUser,
} from "@scalius/core/modules/settings";
import {
  STOREFRONT_LAYOUT_KINDS,
  STOREFRONT_LAYOUT_NAME_MAX,
  STOREFRONT_LAYOUT_SUITS,
  STOREFRONT_MAX_SECTIONS,
  storefrontLayoutChoiceSchema,
  storefrontLayoutIdSchema,
  storefrontLayoutSketchSchema,
} from "@scalius/shared/storefront-theme";
import { wordsIn } from "@scalius/shared/plugins/reader-text";
import { ok } from "../../../utils/api-response";
import { staffLanguage } from "../../../plugins/providers/runtime";
import { jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { storefrontLayoutPartsApiSchema, storefrontSectionListApiSchema } from "../../../schemas/storefront-theme";
import { requestActorId } from "../request-actor";
import { themeDraftReceipt, themeDraftReceiptSchema } from "./theme-contract";

const app = adminRouter();
const revisionSchema = z.number().int().nonnegative();
const draftRevisionFields = { expectedDraftRevision: revisionSchema, basePublishedRevision: revisionSchema };
const kindSchema = z.enum(STOREFRONT_LAYOUT_KINDS).openapi({ description: "`product`: product pages; `collection`: every listing (category, collection, brand, search); `page`: content pages; `post`: blog posts." });

/** Who may give a layout to each kind of thing: whoever edits it. */
const MAY_GIVE: Record<LayoutUser, string> = {
  products: PERMISSIONS.PRODUCTS_EDIT,
  productCategories: PERMISSIONS.CATEGORIES_EDIT,
  categories: PERMISSIONS.CATEGORIES_EDIT,
  collections: PERMISSIONS.COLLECTIONS_EDIT,
  brands: PERMISSIONS.CATEGORIES_EDIT,
  pages: PERMISSIONS.PAGES_EDIT,
  posts: PERMISSIONS.PAGES_EDIT,
};

const usesSchema = z.object(Object.fromEntries([...LAYOUT_USER_KINDS, "search"].map((user) => [user, z.number().int().positive().optional()])) as Record<LayoutUser | "search", z.ZodOptional<z.ZodNumber>>)
  .openapi({ description: "How many things name it, by kind; a kind with none is absent. `productCategories`: categories that give it to their products." });

const layoutSchema = z.object({
  id: z.string().openapi({ description: "What a thing's `layout` names; `default` is the theme's own." }),
  kind: kindSchema,
  name: z.string().openapi({ description: "In the staff member's language." }),
  for: z.string().nullable().openapi({ description: "Whom it is for, in a few words." }),
  source: z.enum(["default", "own", "ready"]).openapi({ description: "`own`: in the theme; `ready`: ready-made, the same in every theme." }),
  changed: z.boolean().openapi({ description: "A ready-made one the merchant changed; removing it brings the original back." }),
  theme: z.string().nullable().openapi({ description: "The app theme that brought it, while the merchant has not changed it." }),
  state: z.enum(["live", "draft", "gone"]).openapi({ description: "`draft`: buyers see it from the next publish on. `gone`: things name it and draw `use` instead." }),
  use: z.string().nullable().openapi({ description: "What the things of a gone one draw: a layout, `default`, or null, as if they had named none." }),
  sketch: z.union([storefrontLayoutSketchSchema, z.null()]).openapi({ description: "Its parts in a few words, for a small picture." }),
  suits: z.array(z.enum(STOREFRONT_LAYOUT_SUITS)).openapi({ description: "Kinds of thing that draw it by themselves until somebody chooses another." }),
  uses: usesSchema,
}).openapi("ThemeLayout");

app.openapi(createRoute({
  method: "get",
  path: "/theme/layouts",
  tags: ["Admin - Settings"],
  summary: "List the layouts a product, listing, page or post can use, and how many things use each",
  operationId: "dashboard.theme.layouts_list",
  // Every form that offers the choice reads it.
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_THEME_EDIT, PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.CATEGORIES_VIEW, PERMISSIONS.COLLECTIONS_VIEW, PERMISSIONS.PAGES_VIEW] },
  agent: { limits: { response: 65_536 } },
  when: "Use when choosing what a product page, a category or collection page, a content page or a blog post should look like, or asking which layouts exist and what uses them.",
  responses: { 200: jsonResponse("Layouts", successEnvelope(z.object({
    layouts: z.array(layoutSchema),
    /** For a preview of a live one (`preview_session_create`, `sourceRevision`), or of a draft's. */
    publishedRevision: revisionSchema,
    draftRevision: revisionSchema,
  }))) },
}), async (c) => {
  const language = staffLanguage(c.req.raw);
  const { layouts, ...revisions } = await listThemeLayouts(c.get("db"));
  return ok(c, { ...revisions, layouts: layouts.map((layout) => ({ ...layout, suits: [...layout.suits], name: wordsIn(layout.name, language), for: layout.for === null ? null : wordsIn(layout.for, language) })) });
});

const idsSchema = z.array(z.string().min(1).max(180)).min(1).max(LAYOUT_ASSIGN_MAX).optional();

app.openapi(createRoute({
  method: "post",
  path: "/theme/layouts/assign",
  tags: ["Admin - Settings"],
  summary: "Give a layout to products, categories, collections, brands, pages or posts at once",
  description: `Up to ${LAYOUT_ASSIGN_MAX} things together. \`productCategories\` gives it to every product in those categories and below them, unless a product or a nearer category names its own. Buyers see the change at once; the theme does not change. Each kind of thing needs the right to edit it.`,
  operationId: "dashboard.theme.layout_assign",
  permission: { anyOf: [PERMISSIONS.PRODUCTS_EDIT, PERMISSIONS.CATEGORIES_EDIT, PERMISSIONS.COLLECTIONS_EDIT, PERMISSIONS.PAGES_EDIT] },
  agent: { limits: { request: 32_768, response: 4096 } },
  when: "Use when several products, a whole category's products, categories, collections, brands, pages or posts should get another page layout.",
  request: {
    body: jsonBody(z.object({
      kind: kindSchema,
      layout: storefrontLayoutChoiceSchema.nullable().openapi({ description: "A layout's id, `default` for the theme's own, or null to follow (a product its category, everything else the theme)." }),
      products: idsSchema,
      productCategories: idsSchema,
      categories: idsSchema,
      collections: idsSchema,
      brands: idsSchema,
      pages: idsSchema,
      posts: idsSchema,
    }).strict()),
  },
  responses: { 200: jsonResponse("Layout given", successEnvelope(z.object({ changed: z.number().int().nonnegative().openapi({ description: "Things that had another layout before." }) }))) },
  errors: [404],
}), async (c) => {
  const { kind, layout, ...things } = c.req.valid("json");
  const held = c.get("adminPermissions");
  const barred = LAYOUT_USER_KINDS.find((user) => things[user] && !held.has(MAY_GIVE[user]));
  if (barred) throw new ForbiddenError(`You need the right to edit ${barred === "productCategories" ? "categories" : barred} to give them a layout.`);
  return ok(c, await assignThemeLayout(c.get("db"), { kind, layout, things }));
});

app.openapi(createRoute({
  method: "post",
  path: "/theme/layouts",
  tags: ["Admin - Settings"],
  summary: "Make a layout in the theme draft, or change one",
  description: "Without `id` it makes a new one, a copy of `from` (the kind's default without it), and names it `name`. With `id` it changes that one; a ready-made one is then kept as the merchant's under the same id. Send only the parts that change, each whole, as `document_get` shows them. Buyers see it when the draft is published; give it to things with `layout_assign`.",
  operationId: "dashboard.theme.layout_save",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { request: 262_144, response: 4096 } },
  when: "Use when some products, categories, pages or posts need a page of their own look (phones, gift cards, a campaign) beside the theme's.",
  request: {
    body: jsonBody(z.object({
      ...draftRevisionFields,
      kind: kindSchema,
      id: storefrontLayoutIdSchema.optional(),
      from: storefrontLayoutChoiceSchema.optional(),
      name: z.string().trim().min(1).max(STOREFRONT_LAYOUT_NAME_MAX).optional(),
      product: storefrontLayoutPartsApiSchema.product.optional(),
      listing: storefrontLayoutPartsApiSchema.listing.optional(),
      page: storefrontLayoutPartsApiSchema.page.optional(),
      post: storefrontLayoutPartsApiSchema.post.optional(),
      skin: z.union([storefrontLayoutPartsApiSchema.skin, z.null()]).optional().openapi({ description: "An app's design of the product page or listing with its settings; null: the store draws it." }),
      sections: storefrontSectionListApiSchema.optional(),
      main: z.number().int().min(0).max(STOREFRONT_MAX_SECTIONS).optional().openapi({ description: "How many of the sections come before the product, listing or words." }),
    }).strict().superRefine((body, context) => {
      for (const [kind, part] of [["product", "product"], ["collection", "listing"], ["page", "page"], ["post", "post"]] as const) {
        if (body[part] !== undefined && body.kind !== kind) context.addIssue({ code: "custom", path: [part], message: `A ${body.kind} layout has no ${part} part.` });
      }
    })),
  },
  responses: { 200: jsonResponse("Layout saved in the draft", successEnvelope(themeDraftReceiptSchema.extend({ id: z.string() }))) },
  errors: [404, 409],
}), async (c) => {
  const { kind, id, from, name, expectedDraftRevision, basePublishedRevision, product, listing, page, post, skin, sections, main } = c.req.valid("json");
  const saved = await saveThemeLayout(
    c.get("db"),
    { kind, id, from, changes: { name, block: product ?? listing ?? page ?? post, skin, sections, main } },
    expectedDraftRevision, basePublishedRevision, requestActorId(c),
  );
  return ok(c, { ...themeDraftReceipt(saved), id: saved.id });
});

app.openapi(createRoute({
  method: "post",
  path: "/theme/layouts/remove",
  tags: ["Admin - Settings"],
  summary: "Remove a layout from the theme draft and say what its things use instead",
  description: "The things that name it are not changed: from the publish on they draw `use`. A changed ready-made layout becomes the original again.",
  operationId: "dashboard.theme.layout_remove",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { response: 4096 } },
  when: "Use when a page layout is no longer needed.",
  request: {
    body: jsonBody(z.object({
      ...draftRevisionFields,
      id: storefrontLayoutIdSchema,
      use: storefrontLayoutChoiceSchema.nullable().openapi({ description: "Another layout of the same kind, `default` for the theme's own, or null, as if its things had named none." }),
    }).strict()),
  },
  responses: { 200: jsonResponse("Layout removed from the draft", successEnvelope(themeDraftReceiptSchema)) },
  errors: [404, 409],
}), async (c) => {
  const { id, use, expectedDraftRevision, basePublishedRevision } = c.req.valid("json");
  return ok(c, themeDraftReceipt(await removeThemeLayout(c.get("db"), { id, use }, expectedDraftRevision, basePublishedRevision, requestActorId(c))));
});

export { app as themeLayoutRoutes };
