// App surfaces in the theme document: homepage sections and product-page
// blocks that installed apps draw (`storefront.sections` and
// `storefront.components` with a product slot), named `<plugin id>/<type>`.
// The document holds where they go and the merchant's values; the app's own
// manifest owns the settings schema, so the document only bounds the values
// and the API resolves them against the active app when it renders. An app
// that is gone, inactive or no longer declares the type renders nothing.

import { z } from "zod";
import { PLUGIN_SETTING_KEY, PLUGIN_SETTING_LIST_MAX } from "../plugins/settings-schema";
import { PLUGIN_PRODUCT_BLOCKS_MAX, PLUGIN_SURFACE_KEY_PATTERN } from "../plugins/storefront";
import { storefrontSettingBindingsSchema } from "./bindings";
import { STOREFRONT_COMPONENT_LIMITS } from "../plugins/storefront-protocol";
import { STOREFRONT_FACT_KINDS } from "./icons";
import { STOREFRONT_LAYOUTS_MAX } from "./layout-ids";

/** One `list` item's field value. */
/** The most values one app part stores, and fields one item of its list setting: read bounds, which only rise. */
export const STOREFRONT_APP_VALUES_MAX = 40;
export const STOREFRONT_APP_LIST_ITEM_FIELDS_MAX = 12;

const appSettingItemValue = z.union([z.string().max(5000), z.number().finite(), z.boolean(), z.null()]);

/** One setting value (`PluginSettingValue`), bounded. */
const appSettingValue = z.union([
  z.string().max(5000),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(64)).max(50),
  // A `list` setting's items.
  z.array(z.record(z.string().regex(PLUGIN_SETTING_KEY), appSettingItemValue)
    .refine((item) => Object.keys(item).length <= STOREFRONT_APP_LIST_ITEM_FIELDS_MAX, `At most ${STOREFRONT_APP_LIST_ITEM_FIELDS_MAX} fields per item.`))
    .max(PLUGIN_SETTING_LIST_MAX),
  z.null(),
]);

export const storefrontAppValuesSchema = z.record(z.string().regex(PLUGIN_SETTING_KEY), appSettingValue)
  .refine((values) => Object.keys(values).length <= STOREFRONT_APP_VALUES_MAX, `At most ${STOREFRONT_APP_VALUES_MAX} settings.`);

export const storefrontAppKeySchema = z.string().regex(PLUGIN_SURFACE_KEY_PATTERN, "Use <app id>/<type>.");

/**
 * A product-page block of an app; its placement (buy box or below) is the
 * app's. `values` and `bindings` are the shared value and binding schemas
 * (the API passes its named ones, so its contract states each once).
 */
export function storefrontProductAppBlockSchemaOf(
  values: typeof storefrontAppValuesSchema = storefrontAppValuesSchema,
  bindings: typeof storefrontSettingBindingsSchema = storefrontSettingBindingsSchema,
) {
  return z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
    app: storefrontAppKeySchema,
    values,
    bindings: bindings.optional(),
  }).strict();
}
export const storefrontProductAppBlockSchema = storefrontProductAppBlockSchemaOf();
export type StorefrontProductAppBlock = z.infer<typeof storefrontProductAppBlockSchema>;

/** The product page's app blocks, in the merchant's order: unique ids, at most `PLUGIN_PRODUCT_BLOCKS_MAX`. */
export function storefrontProductAppBlocksSchemaOf(
  values: typeof storefrontAppValuesSchema = storefrontAppValuesSchema,
  bindings: typeof storefrontSettingBindingsSchema = storefrontSettingBindingsSchema,
) {
  return z.array(storefrontProductAppBlockSchemaOf(values, bindings)).max(PLUGIN_PRODUCT_BLOCKS_MAX)
    .refine((blocks) => new Set(blocks.map((block) => block.id)).size === blocks.length, "Each block id appears once.");
}

/**
 * An app's skin of a core-owned unit (`storefront.skins` of its manifest):
 * the app's `<plugin id>/<skin id>` and the merchant's values for it. While
 * the app is inactive, no longer declares the skin for that unit, or draws
 * nothing, core draws the unit, so a page never lacks its header, footer,
 * card, product page, listing or section.
 */
export function storefrontSkinRefSchemaOf(
  values: typeof storefrontAppValuesSchema = storefrontAppValuesSchema,
  bindings: typeof storefrontSettingBindingsSchema = storefrontSettingBindingsSchema,
) {
  return z.object({
    app: storefrontAppKeySchema,
    values,
    bindings: bindings.optional(),
  }).strict();
}
export const storefrontSkinRefSchema = storefrontSkinRefSchemaOf();
export type StorefrontSkinRef = z.infer<typeof storefrontSkinRefSchema>;

/**
 * The document's `apps`: the units app skins draw, by skin target (a core
 * section's skin sits on its placement instead), and the app template the
 * look was applied from (a label, like `template`). `skin` is the skin
 * reference schema (the API passes its named one, so its contract states it once).
 */
export function storefrontThemeAppsSchemaOf(skin: typeof storefrontSkinRefSchema) {
  return z.object({
    skins: z.object({
      header: skin.optional(),
      footer: skin.optional(),
      "product_card": skin.optional(),
      "product_main": skin.optional(),
      "listing_main": skin.optional(),
    }).strict().optional(),
    template: storefrontAppKeySchema.optional(),
    /**
     * The release of that template this look stands on (a fingerprint of its
     * declaration): what the app's next release is merged against. Part of the
     * document, so an undone, discarded or restored draft stands on its own.
     */
    templateRelease: z.string().regex(/^[a-z0-9]{1,32}$/).optional(),
    /**
     * The skins the applied app template brought, as each unit's app skin
     * key: a later template applied over them tells them from the
     * merchant's own (`applyStorefrontAppTemplateCarry`).
     */
    templateSkins: z.object({
      header: storefrontAppKeySchema.optional(),
      footer: storefrontAppKeySchema.optional(),
      "product_card": storefrontAppKeySchema.optional(),
      "product_main": storefrontAppKeySchema.optional(),
      "listing_main": storefrontAppKeySchema.optional(),
    }).strict().optional(),
  }).strict();
}

export const storefrontThemeAppsSchema = storefrontThemeAppsSchemaOf(storefrontSkinRefSchema);
export type StorefrontThemeApps = z.infer<typeof storefrontThemeAppsSchema>;
export type StorefrontThemeSkins = NonNullable<StorefrontThemeApps["skins"]>;
export type StorefrontThemeSkinUnit = keyof StorefrontThemeSkins;

/** The units a document's `apps.skins` may give an app skin. */
export const STOREFRONT_THEME_SKIN_UNITS = ["header", "footer", "product_card", "product_main", "listing_main"] as const satisfies readonly StorefrontThemeSkinUnit[];

/**
 * The images all designs' settings may name together (`image` settings of
 * `apps.skins.*` and of the named layouts' own designs,
 * `STOREFRONT_COMPONENT_LIMITS.skinImages` each), resolved in the layout read
 * the page already makes: which layout the page draws is known only after it.
 */
export const STOREFRONT_SKIN_IMAGES_MAX = (STOREFRONT_THEME_SKIN_UNITS.length + STOREFRONT_LAYOUTS_MAX) * STOREFRONT_COMPONENT_LIMITS.skinImages;

/** The merchant's own pictures among the icons of the blocks: the announcement's, a tab's, a delivery fact's. Reads stored blocks leniently. */
export function storefrontBlockIconMedia(blocks: unknown): Array<{ path: string; mediaId: string }> {
  const at = (value: unknown, key: string): unknown => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined);
  const tabs = at(at(at(blocks, "mobileNav"), "settings"), "tabs");
  const icons: Array<[path: string, icon: unknown]> = [
    ["topBar.settings.icon", at(at(at(blocks, "topBar"), "settings"), "icon")],
    ...(Array.isArray(tabs) ? tabs.map((tab, index): [string, unknown] => [`mobileNav.settings.tabs.${index}.icon`, at(tab, "icon")]) : []),
    ...STOREFRONT_FACT_KINDS.map((kind): [string, unknown] => [`facts.${kind}`, at(at(blocks, "facts"), kind)]),
  ];
  return icons.flatMap(([path, icon]) => {
    const image = at(icon, "source") === "image" ? at(icon, "image") : undefined;
    return typeof image === "string" && image ? [{ path: `blocks.${path}.image`, mediaId: image }] : [];
  });
}

/** A media id's shape (`media_…`): other values (texts, choices) are never looked up. */
const MEDIA_ID_SHAPE = /^[a-z]+_[A-Za-z0-9_-]{3,80}$/;

/**
 * What the layout read looks up beside the brand's images: the merchant's own
 * pictures among the blocks' icons, then the
 * values of a document's app designs that could name an image (their
 * top-level settings' id-shaped strings: the units', then the named layouts',
 * in key order): what the layout read looks up, so it needs no app schema.
 * Each app's schema later says which of them are images. Reads a stored
 * document leniently.
 */
export function storefrontThemeSkinMediaCandidates(theme: unknown): string[] {
  const of = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});
  const skins = of(of(of(theme).apps).skins);
  const ids = new Set(storefrontBlockIconMedia(of(theme).blocks).map(({ mediaId }) => mediaId));
  for (const skin of [...STOREFRONT_THEME_SKIN_UNITS.map((unit) => skins[unit]), ...Object.values(of(of(theme).layouts)).map((layout) => of(layout).skin)]) {
    const { values } = of(skin);
    if (!values || typeof values !== "object" || Array.isArray(values)) continue;
    for (const value of Object.values(values)) {
      if (typeof value === "string" && MEDIA_ID_SHAPE.test(value)) ids.add(value);
      if (ids.size >= STOREFRONT_SKIN_IMAGES_MAX) return [...ids];
    }
  }
  return [...ids];
}
