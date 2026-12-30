// What a layout is (layouts.ts): its kinds and limits, its schema, a whole one
// and one as a theme states it. On its own, so what only applies a theme (the
// theme library, an app's template) carries neither the ready-made layouts nor
// the way one is looked up.

import { z } from "zod";
import { appWordsSchema } from "../plugins/reader-text-schema";
import type { AppWords } from "../plugins/reader-text";
import type { StorefrontSkinRef, storefrontSkinRefSchema } from "./apps";
import type { StorefrontThemeBlocks, storefrontThemeBlocksSchema } from "./blocks";
import type { StorefrontThemeDocument } from "./document";
import { STOREFRONT_LAYOUTS_MAX, storefrontLayoutChoiceSchema, storefrontLayoutIdSchema } from "./layout-ids";
import { STOREFRONT_PAGE_TEMPLATES, type StorefrontPageTemplate } from "./pages";
import { STOREFRONT_MAX_SECTIONS, type StorefrontSection, type storefrontSectionListSchema } from "./sections";

/** The kinds of page that have layouts; `collection` is every listing (category, collection, brand, search). */
export const STOREFRONT_LAYOUT_KINDS = STOREFRONT_PAGE_TEMPLATES;
export type StorefrontLayoutKind = StorefrontPageTemplate;

/** The most layouts a merchant makes, and the most a document reads (a theme's own included; it only rises). */
export const STOREFRONT_OWN_LAYOUTS_MAX = 30;
/** The most layouts of one kind an app's theme brings. */
export const STOREFRONT_THEME_LAYOUTS_PER_KIND = 4;
/** The most removed layouts remembered for the things that still name them; the oldest is forgotten first. */
export const STOREFRONT_REMOVED_LAYOUTS_MAX = 60;
export const STOREFRONT_LAYOUT_NAME_MAX = 40;
export const STOREFRONT_LAYOUT_PURPOSE_MAX = 120;

type Shape = typeof storefrontThemeBlocksSchema.shape;

/** The schemas of `layouts` and `removedLayouts`; the API passes its named parts, so its contract states each once. */
export function storefrontLayoutsSchemasOf(parts: {
  product: Shape["product"];
  listing: Shape["listing"];
  page: z.ZodType<StorefrontThemeBlocks["page"]>;
  post: z.ZodType<StorefrontThemeBlocks["post"]>;
  skin: typeof storefrontSkinRefSchema;
  sections: typeof storefrontSectionListSchema;
}) {
  const shared = {
    /** What the merchant calls it; an app's theme may name it by language. Never shown to buyers. */
    name: appWordsSchema(STOREFRONT_LAYOUT_NAME_MAX),
    /** Whom it is for, in a few words. */
    for: appWordsSchema(STOREFRONT_LAYOUT_PURPOSE_MAX).optional(),
    /** The app theme that brought it (`<app id>/<template id>`), while the merchant has not changed it. */
    from: z.string().max(120).optional(),
    sections: parts.sections,
    /** How many of the sections come before the fixed part. */
    main: z.number().int().min(0).max(STOREFRONT_MAX_SECTIONS),
  };
  /** The app design of the fixed part: absent, the theme's own; `null`, none (the store draws it). */
  const skin = z.union([parts.skin, z.null()]).optional();
  const layout = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("product"), ...shared, product: parts.product, skin }).strict(),
    z.object({ kind: z.literal("collection"), ...shared, listing: parts.listing, skin }).strict(),
    z.object({ kind: z.literal("page"), ...shared, page: parts.page }).strict(),
    z.object({ kind: z.literal("post"), ...shared, post: parts.post }).strict(),
  ]).refine((value) => value.main <= value.sections.length, { path: ["main"], message: "The fixed part sits between the layout's sections." });
  const layouts = z.record(storefrontLayoutIdSchema, layout)
    .refine((all) => Object.keys(all).length <= STOREFRONT_LAYOUTS_MAX, `Keep at most ${STOREFRONT_LAYOUTS_MAX} layouts.`);
  const removed = z.record(storefrontLayoutIdSchema, z.object({
    kind: z.enum(STOREFRONT_LAYOUT_KINDS),
    name: appWordsSchema(STOREFRONT_LAYOUT_NAME_MAX),
    /** What its things use instead: a layout, `default`, or `null`, as if they had named none. */
    use: storefrontLayoutChoiceSchema.nullable(),
  }).strict()).refine((all) => Object.keys(all).length <= STOREFRONT_REMOVED_LAYOUTS_MAX, `Keep at most ${STOREFRONT_REMOVED_LAYOUTS_MAX} removed layouts.`);
  return { layouts, removed };
}

interface LayoutBase {
  name: AppWords;
  for?: AppWords | undefined;
  from?: string | undefined;
  sections: StorefrontSection[];
  main: number;
}
/** A whole layout, as `layouts` holds it. */
export type StorefrontLayout = LayoutBase & (
  | { kind: "product"; product: StorefrontThemeBlocks["product"]; skin?: StorefrontSkinRef | null | undefined }
  | { kind: "collection"; listing: StorefrontThemeBlocks["listing"]; skin?: StorefrontSkinRef | null | undefined }
  | { kind: "page"; page: StorefrontThemeBlocks["page"] }
  | { kind: "post"; post: StorefrontThemeBlocks["post"] }
);

/** Kinds of thing a ready-made layout suits by itself, until somebody chooses another. */
export const STOREFRONT_LAYOUT_SUITS = ["gift_card", "digital", "parent_category"] as const;
export type StorefrontLayoutSuit = (typeof STOREFRONT_LAYOUT_SUITS)[number];

/**
 * A layout as a theme states it (core's ready-made ones and an app
 * template's `layouts`): only what differs from the theme's own default, each
 * part of the fixed part whole.
 */
export type StorefrontLayoutDeclaration = {
  readonly name: AppWords;
  readonly for?: AppWords;
  readonly sections?: readonly StorefrontSection[];
  readonly main?: number;
} & (
  | { readonly kind: "product"; readonly product?: Partial<StorefrontThemeBlocks["product"]>; readonly skin?: StorefrontSkinRef | null }
  | { readonly kind: "collection"; readonly listing?: Partial<StorefrontThemeBlocks["listing"]>; readonly skin?: StorefrontSkinRef | null }
  | { readonly kind: "page"; readonly page?: Partial<StorefrontThemeBlocks["page"]> }
  | { readonly kind: "post"; readonly post?: Partial<StorefrontThemeBlocks["post"]> }
);
export type StorefrontReadyLayout = StorefrontLayoutDeclaration & {
  readonly id: string;
  readonly name: { readonly en: string; readonly bn: string };
  readonly for: { readonly en: string; readonly bn: string };
  readonly suits?: readonly StorefrontLayoutSuit[];
};

/** The app skin unit that draws a kind's fixed part, for the kinds that have one. */
export const STOREFRONT_LAYOUT_SKIN_UNIT = { product: "product_main", collection: "listing_main", page: null, post: null } as const satisfies Record<StorefrontLayoutKind, string | null>;

/** The block a kind's fixed part is. */
export const STOREFRONT_LAYOUT_BLOCK = { product: "product", collection: "listing", page: "page", post: "post" } as const satisfies Record<StorefrontLayoutKind, keyof StorefrontThemeBlocks>;

/** A layout's own app design of its fixed part: undefined, the theme's; null, none. */
export const storefrontLayoutSkin = (layout: StorefrontLayout): StorefrontSkinRef | null | undefined => ("skin" in layout ? layout.skin : undefined);

/** A declaration made whole: a choice it leaves out is the theme's default, sections it leaves out are none. */
export function completeStorefrontLayout(theme: Pick<StorefrontThemeDocument, "blocks">, declared: StorefrontLayoutDeclaration): StorefrontLayout {
  const block = STOREFRONT_LAYOUT_BLOCK[declared.kind];
  const own = (declared as unknown as Record<string, object | undefined>)[block];
  const skin = "skin" in declared ? declared.skin : undefined;
  return {
    kind: declared.kind,
    name: declared.name,
    ...(declared.for === undefined ? {} : { for: declared.for }),
    sections: [...declared.sections ?? []],
    main: declared.main ?? 0,
    // A choice declared as undefined takes the default's away: the key goes, as in the stored document.
    [block]: Object.fromEntries(Object.entries({ ...theme.blocks[block], ...own }).filter(([, value]) => value !== undefined)),
    ...(skin === undefined ? {} : { skin }),
  } as unknown as StorefrontLayout;
}
