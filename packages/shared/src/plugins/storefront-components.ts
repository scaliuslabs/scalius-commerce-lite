// Storefront components (packages/plugin-sdk/docs/storefront.md): the presentation an
// app compiles once and the storefront runs at the edge. An app's storefront
// module draws its sections, its components (in slots and app pages), and skins of core-owned units
// (the header, the footer, the product card, the product page's main part,
// the listing, core sections), from the merchant's settings and the data the
// page already read. It is a pure function of its input: no network, no storage,
// no bindings. The storefront calls it once per page batch, in its own
// isolate (standard capacity, `LOADER`) or compiled in (built-in apps, every host),
// with the same input and the same output. Its client code runs only as
// declared islands, its CSS is one stylesheet, its files are immutable and
// served from the store's own origin.
//
// Part of the versioned plugin API: within `PLUGIN_API_VERSION` the data
// shapes only gain optional fields and the render protocol keeps its ABI.

import { z } from "zod";
import {
  STOREFRONT_COMPONENT_TARGETS,
  STOREFRONT_FLOAT_SLOTS,
  STOREFRONT_PRODUCT_SLOTS,
  type StorefrontComponentTarget,
  type StorefrontIcon,
  type StorefrontImage,
  type StorefrontSkinTarget,
  type StorefrontProductCard,
  type StorefrontResolvedSettings,
  type StorefrontResolvedValue,
} from "./storefront-protocol";
import { PLUGIN_FIELD_KEY_PATTERN, PLUGIN_FIELD_KEY_RULE, PLUGIN_HOST_PATTERN, PLUGIN_KEY_PATTERN, PLUGIN_KEY_RULE, PLUGIN_URL_NAME_PATTERN, pluginKeySchema, pluginUrlNameSchema } from "./manifest-patterns";
import {
  PLUGIN_PRODUCT_ID,
  PLUGIN_PRODUCT_SOURCE,
  pluginPictureKey,
  pluginSettingsSchemaSchema,
  readPluginPicture,
  resolvePluginSettingValues,
  storefrontSettingsSchemaSchema,
  withoutLaterSettingTypes,
  type PluginSettingItem,
  type PluginSettingsSchema,
} from "./settings-schema";
import { appWordsSchema } from "./reader-text-schema";
import { PAGE_RECORD_KEYS, pageRecordKeySchema } from "./record-keys";
import { isStorefrontIconName } from "../storefront-theme/icons";
import { storefrontIconView } from "../storefront-theme/icon-view";
import { STOREFRONT_SECTION_WORD_KEYS } from "../storefront-theme/sections";
import { isStorefrontSkinTarget } from "../storefront-theme/skins";
import { safeParseLeavingOutUnknownKeys } from "../unknown-keys";
import { STOREFRONT_THEME_DOCUMENT_VERSION } from "../storefront-theme/version";

/** The zod-free part (constants, data shapes, render messages): ./storefront-protocol.ts. */
export * from "./storefront-protocol";

// ── Manifest ──────────────────────────────────────────────────────────────

/** Skin, template and page preset ids: snake_case (the theme stores them as `<plugin id>/<id>`). */
const key = pluginKeySchema();
const title = appWordsSchema(80);
const description = appWordsSchema(500);

/** The most skins one app declares. */
export const STOREFRONT_SKINS_MAX = 30;

/**
 * A skin the app's storefront module draws (`storefront.skins`): app markup
 * for one core-owned unit (`header`, `footer`, `product_card`,
 * `product_main`, `listing_main`, or a core section `section:<type>`). It
 * gets the unit's public projection and the merchant's values for its
 * settings; core draws the unit whenever it is missing, fails or draws
 * nothing. A skin reads nothing of its own: its settings name no products,
 * and only a unit skin's top-level `image` settings (at most
 * `STOREFRONT_COMPONENT_LIMITS.skinImages`) name images, which resolve with
 * the layout read (a section skin ships its images in the app's public files).
 */
export const storefrontSkinDeclarationSchema = z.object({
  /** Unique per app: the theme names it `<plugin id>/<id>`. */
  id: key,
  target: z.string().max(64).refine(isStorefrontSkinTarget, "Use header, footer, product_card, product_main, listing_main or section:<core section type>."),
  name: title,
  description: description.optional(),
  settings: storefrontSettingsSchemaSchema.default([]),
  /**
   * A header or footer skin that also draws on the buyer's own pages (the
   * account, the receipt, order tracking, warranty claims, the gift-card
   * balance, the newsletter pages; never the cart, checkout, buy now or
   * payment recovery), so they look like the rest of the store. There its
   * markup is rebuilt inert (no island, form or field; links to the store's
   * pages and to URLs it was handed) and drawn inside a shadow root with the
   * app's stylesheet (packages/plugin-sdk/docs/private-pages.md). A Super
   * Admin approves it (`storefrontBuyerPages`). Absent: the store's own
   * header and footer draw there.
   */
  // Only a header or footer skin draws there: install-time policy (manifest-policy.ts), never a stored read's.
  buyerPages: z.literal(true).optional(),
  /**
   * Written by the build, never by hand: which of the store's own words
   * around a section's heading this design draws, found by rendering it
   * (scripts/plugin-words.mjs). The theme editor offers a merchant no word
   * his design does not draw. Absent on a release from before those words
   * existed, which draws none.
   */
  draws: z.array(z.enum(STOREFRONT_SECTION_WORD_KEYS)).max(STOREFRONT_SECTION_WORD_KEYS.length).optional(),
}).strict();
export type StorefrontSkinDeclaration = z.infer<typeof storefrontSkinDeclarationSchema> & { target: StorefrontSkinTarget };

/**
 * The theme document version a template's `theme` or a preset's `sections`
 * were written for: required, so a declaration never reads as an older
 * version than its author wrote (the store upgrades it from there).
 */
const themeVersion = (what: string) => z.number({
  error: (issue) => issue.input === undefined
    ? `State the theme document version ${what} written for (themeVersion): the version you wrote it against, never a newer one (this release writes ${STOREFRONT_THEME_DOCUMENT_VERSION}).`
    : undefined,
}).int().positive();

/**
 * A ready-made look (`storefront.templates`): theme values the template
 * library applies like a built-in template, keeping the merchant's content.
 * `theme` holds any of the document's `tokens`, `blocks` and `apps` and the
 * homepage `sections`, as theme document version `themeVersion` has them.
 * The API upgrades it to the store's version when it lists the template; one
 * that still does not fit is left out of the library and reported on the
 * app's page. A word in it is written as elsewhere in the manifest, in one
 * language or several (`{ en, bn }`); applying it writes the store's language
 * into the theme and its other languages into the theme's translations.
 */
/** The most a template's theme or a page preset's sections hold, as JSON characters. */
export const STOREFRONT_APP_TEMPLATE_MAX_BYTES = 64 * 1024;

export const storefrontTemplateDeclarationSchema = z.object({
  id: key,
  name: title,
  description: description.optional(),
  /**
   * What a shop on this template sells, in the merchant's words ("Furniture, home, light"): each is one more answer to
   * the question that picks a theme, beside the built-in themes' own (storefront-theme/starts.ts).
   */
  sells: z.array(title).min(1).max(6).optional(),
  /**
   * Which of the app's `screenshots` shows a home page on this template, as a computer (4:3, 1200 x 900 is enough) and as
   * a phone shows it (390 x 780). The theme page shows them as they are; without them it draws the template's colours.
   */
  pictures: z.object({ computer: z.string().max(128), phone: z.string().max(128).optional() }).strict().optional(),
  /** The theme document version `theme` was written for (`STOREFRONT_THEME_DOCUMENT_VERSION` for this release). */
  themeVersion: themeVersion("the template's theme is"),
  theme: z.record(z.string(), z.unknown()).refine((value) => JSON.stringify(value).length <= STOREFRONT_APP_TEMPLATE_MAX_BYTES, "A template's theme is at most 64 KiB."),
}).strict();
export type StorefrontTemplateDeclaration = z.infer<typeof storefrontTemplateDeclarationSchema>;

/**
 * A ready-made landing page (`storefront.pagePresets`): sections the editor
 * offers when the merchant makes a new landing page (`/pages/<slug>`), for
 * a campaign, a launch or one product's single-page order. Its `product`
 * settings take the product the merchant picks in the same step. The API
 * upgrades `sections` from `themeVersion` when it lists the preset; one that
 * still does not fit is left out and reported on the app's page.
 */
export const storefrontPagePresetDeclarationSchema = z.object({
  id: key,
  name: title,
  description: description.optional(),
  /** The theme document version `sections` were written for (`STOREFRONT_THEME_DOCUMENT_VERSION` for this release). */
  themeVersion: themeVersion("the preset's sections are"),
  sections: z.array(z.record(z.string(), z.unknown())).min(1).max(24)
    .refine((value) => JSON.stringify(value).length <= STOREFRONT_APP_TEMPLATE_MAX_BYTES, "A page preset's sections are at most 64 KiB."),
}).strict();
export type StorefrontPagePresetDeclaration = z.infer<typeof storefrontPagePresetDeclarationSchema>;

/** A client module the app's markup mounts (`storefront.islands`, built from `src/islands/<name>.ts`). */
export const storefrontIslandDeclarationSchema = z.object({
  /** Its file (`islands/<name>.js`, a URL path segment): snake_case or kebab-case. */
  name: pluginUrlNameSchema(),
  description: description.optional(),
}).strict();

/** The most components one app declares. */
export const STOREFRONT_COMPONENTS_MAX = 16;

/** The most public object reads one section or component declares, and the most records each returns. */
export const STOREFRONT_OBJECT_READS_MAX = 4;
export const STOREFRONT_OBJECT_READ_LIMIT_MAX = 24;

/**
 * A public object read a section or a product-slot component declares: the
 * published records of a storefront-visible type (an own type by its name,
 * or a public type by its full handle), filtered by up to four indexed
 * fields, each a literal, one of its settings (`{ setting }`) or a key of the
 * page (`{ key: "product" }`, record-keys.ts). A page the key names nothing on
 * (the homepage, a product without a brand) gives the read no records, never
 * every record. The records arrive as `objects` in its props.
 */
export const storefrontObjectReadSchema = z.object({
  object: z.string().min(2).max(150).regex(/^[a-z][a-z0-9_.-]*$/),
  where: z.record(z.string().regex(PLUGIN_FIELD_KEY_PATTERN, PLUGIN_FIELD_KEY_RULE), z.union([
    z.string().max(128), z.number().finite(), z.boolean(), z.null(),
    z.object({ setting: z.string().regex(PLUGIN_KEY_PATTERN, PLUGIN_KEY_RULE) }).strict(),
    z.object({ key: pageRecordKeySchema }).strict(),
  ], { error: `Use a value, { setting } or a key of the page: ${PAGE_RECORD_KEYS.join(", ")}. Every buyer sees the same public page, so it knows no customer and no order: read those in a buyer slot.` })).refine((value) => Object.keys(value).length <= 4, "At most four indexed filters.").optional(),
  limit: z.number().int().min(1).max(STOREFRONT_OBJECT_READ_LIMIT_MAX).default(STOREFRONT_OBJECT_READ_LIMIT_MAX),
}).strict();
export type StorefrontObjectRead = z.infer<typeof storefrontObjectReadSchema>;
export type StorefrontObjectReadFilter = NonNullable<StorefrontObjectRead["where"]>[string];

const PRODUCT_SLOTS = new Set<string>(STOREFRONT_PRODUCT_SLOTS);
const FLOAT_SLOTS = new Set<string>(STOREFRONT_FLOAT_SLOTS);

/**
 * A component the app's storefront module draws (`storefront.components`):
 * app markup at each of its `targets`, a component slot (storefront-protocol.ts)
 * or `page` (an app page its proxy route answers with `{ page: { component } }`).
 * In a product slot it renders where the merchant places it (the product
 * page's app components, with their values) and gets the product page; in the
 * other slots it renders for every page with its default values. At most one
 * product slot. Like a skin, it reads nothing: its settings name no images
 * or products.
 */
export const storefrontComponentDeclarationSchema = z.object({
  /** Unique per app: the theme names it `<plugin id>/<type>`. */
  type: key,
  name: title,
  description: description.optional(),
  targets: z.array(z.enum(STOREFRONT_COMPONENT_TARGETS)).min(1).max(STOREFRONT_COMPONENT_TARGETS.length)
    .refine((targets) => new Set(targets).size === targets.length, "Each target appears once.")
    .refine((targets) => targets.filter((target) => PRODUCT_SLOTS.has(target)).length <= 1, "A component has at most one product slot.")
    .refine((targets) => targets.filter((target) => FLOAT_SLOTS.has(target)).length <= 1, "A component floats in one way: name one of float.button, float.bar and float.dialog."),
  settings: storefrontSettingsSchemaSchema.default([]),
  /**
   * Public object reads, for a component whose one target is a product
   * slot: its records for the product shown (`{ key: "product" }`)
   * arrive as `objects`, read with the page's template part.
   */
  reads: z.array(storefrontObjectReadSchema).max(STOREFRONT_OBJECT_READS_MAX).default([]),
}).strict().superRefine((component, context) => {
  if (component.reads.length === 0) return;
  if (!component.targets.every((target) => PRODUCT_SLOTS.has(target))) {
    context.addIssue({ code: "custom", path: ["reads"], message: "Only a component whose one target is a product slot reads objects: it reads once for the product page, never for every card or page." });
  }
  component.reads.forEach((read, index) => {
    for (const [field, value] of Object.entries(read.where ?? {})) {
      if (value && typeof value === "object" && "key" in value && !value.key.startsWith("product")) {
        context.addIssue({ code: "custom", path: ["reads", index, "where", field], message: "A product slot's page shows a product: match product, product.brandId or product.categoryId." });
      }
    }
  });
});
export type StorefrontComponentDeclaration = z.infer<typeof storefrontComponentDeclarationSchema>;

export const storefrontComponentsManifestSchema = {
  components: z.array(storefrontComponentDeclarationSchema).max(STOREFRONT_COMPONENTS_MAX).default([]),
  skins: z.array(storefrontSkinDeclarationSchema).max(STOREFRONT_SKINS_MAX).default([]),
  templates: z.array(storefrontTemplateDeclarationSchema).max(5).default([]),
  pagePresets: z.array(storefrontPagePresetDeclarationSchema).max(8).default([]),
  islands: z.array(storefrontIslandDeclarationSchema).max(10).default([]),
  /** The package ships `storefront/styles.css`; pages that show the app's components link it. */
  stylesheet: z.boolean().default(false),
  /**
   * Hosts the app's islands may reach from the buyer's browser (CSP
   * `connect-src`, `img-src`). Shown to the Super Admin who activates it.
   */
  connect: z.array(z.string().regex(PLUGIN_HOST_PATTERN)).max(10).default([]),
};

// ── Resolving settings ────────────────────────────────────────────────────

/** The list key of one picked product (a `product` setting): `product:<id>`. */
export function storefrontProductKey(productId: string): string {
  return `product:${productId}`;
}

export function storefrontProductsKey(productIds: readonly string[]): string {
  return `products:${productIds.join(",")}`;
}

/** What a component's settings need read before it renders: images by media id, product lists by source. */
export interface StorefrontSettingNeeds {
  mediaIds: string[];
  products: Array<{ source: string; limit: number }>;
}

/**
 * The reads a placement's stored values need (`image` and `products`
 * settings, and images inside `list` items), after resolving them against
 * the schema as it is now. A product source appears once, with its largest limit.
 */
export function storefrontSettingNeeds(schema: PluginSettingsSchema, stored: unknown): StorefrontSettingNeeds {
  const values = resolvePluginSettingValues(schema, stored);
  const mediaIds = new Set<string>();
  const products = new Map<string, number>();
  for (const field of schema) {
    const value = values[field.key];
    if ((field.type === "image" || field.type === "icon") && typeof value === "string" && !isStorefrontIconName(value)) mediaIds.add(value);
    else if (field.type === "products" && typeof value === "string" && PLUGIN_PRODUCT_SOURCE.test(value)) {
      products.set(value, Math.max(products.get(value) ?? 0, field.limit));
    } else if (field.type === "products" && Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && PLUGIN_PRODUCT_ID.test(id))) {
      const source = storefrontProductsKey(value as string[]);
      products.set(source, Math.max(products.get(source) ?? 0, field.limit));
    } else if (field.type === "product" && typeof value === "string" && PLUGIN_PRODUCT_ID.test(value)) {
      products.set(storefrontProductKey(value), 1);
    } else if (field.type === "list" && Array.isArray(value)) {
      const pictures = field.fields.filter((item) => item.type === "image" || item.type === "icon");
      for (const item of value as PluginSettingItem[]) {
        for (const { key } of pictures) {
          const id = item[key];
          if (typeof id === "string" && id !== "" && !isStorefrontIconName(id)) mediaIds.add(id);
        }
      }
    }
  }
  return { mediaIds: [...mediaIds], products: [...products].map(([source, limit]) => ({ source, limit })) };
}

/** An `icon` setting's value, ready to draw: one of the store's outlines, his picture, or null for none. A picture that is gone, or a name the store does not have, is the setting's own icon. */
const iconOf = (value: unknown, own: string | undefined, image: StorefrontSettingData["image"]): StorefrontIcon | null => {
  if (typeof value !== "string" || value === "") return null;
  if (isStorefrontIconName(value)) return storefrontIconView({ source: "store", name: value }, image);
  return storefrontIconView({ source: "image", image: value }, image) ?? (isStorefrontIconName(own) ? storefrontIconView({ source: "store", name: own }, image) : null);
};
/** An `image` setting's picture. In a `frame`: with how the merchant laid it there, and until he does the photo's own point to keep in view. */
const pictureOf = ({ key, frame }: { key: string; frame?: unknown }, values: Readonly<Record<string, unknown>>, image: StorefrontSettingData["image"]): StorefrontImage | null => {
  const id = values[key];
  const found = typeof id === "string" && id !== "" ? image(id) : null;
  if (!found || frame) return found && { ...found, ...readPluginPicture(values[pluginPictureKey(key)]) };
  const { focalPoint: _own, ...plain } = found;
  return plain;
};

/** Reads a resolution draws on: the images and product lists `storefrontSettingNeeds` named. */
export interface StorefrontSettingData {
  image(mediaId: string): StorefrontImage | null;
  products(source: string): readonly StorefrontProductCard[];
}

/**
 * A placement's settings as its component gets them: stored values resolved
 * against the schema (defaults, dropped stale values), each image id as its
 * image (null when gone), each product source as up to `limit` cards (none
 * unset), each list item's images resolved. Never fails.
 */
export function resolveStorefrontSettings(schema: PluginSettingsSchema, stored: unknown, data: StorefrontSettingData): StorefrontResolvedSettings {
  const values = resolvePluginSettingValues(schema, stored);
  const settings: StorefrontResolvedSettings = {};
  for (const field of schema) {
    if (field.type === "secret") continue;
    const value = values[field.key];
    switch (field.type) {
      case "image":
        settings[field.key] = pictureOf(field, values, data.image);
        break;
      case "icon":
        settings[field.key] = iconOf(value, field.default, data.image);
        break;
      case "products":
        settings[field.key] = typeof value === "string" ? data.products(value).slice(0, field.limit)
          : Array.isArray(value) ? data.products(storefrontProductsKey(value as string[])).slice(0, field.limit) : [];
        break;
      case "product":
        settings[field.key] = typeof value === "string" ? data.products(storefrontProductKey(value))[0] ?? null : null;
        break;
      case "list": {
        const items = Array.isArray(value) ? value as PluginSettingItem[] : [];
        settings[field.key] = items.map((item) => {
          const resolved: Record<string, string | number | boolean | StorefrontImage | StorefrontIcon | null> = {};
          for (const itemField of field.fields) {
            const entry = item[itemField.key];
            if (itemField.type === "image") resolved[itemField.key] = pictureOf(itemField, item, data.image);
            else if (itemField.type === "icon") resolved[itemField.key] = iconOf(entry === undefined ? itemField.default : entry, itemField.default, data.image);
            else resolved[itemField.key] = entry === undefined || entry === "" && itemField.type !== "text" && itemField.type !== "textarea" ? null : entry;
          }
          return resolved;
        });
        break;
      }
      default:
        settings[field.key] = value === undefined ? null : value as StorefrontResolvedValue;
    }
  }
  return settings;
}

// ── The layout payload's extensions ───────────────────────────────────────

/**
 * One active app with storefront components, as the layout read lists it:
 * enough for the storefront to load its module, resolve skin and component
 * settings and name its files, with no further read.
 */
export interface StorefrontExtension {
  pluginId: string;
  version: string;
  /** `bundled` apps are compiled into the storefront; others load in an isolate. */
  source: "bundled" | "registry" | "upload";
  /** The release's bundle SHA-256: names its files and its isolate. */
  release: string;
  /** Section types the storefront module draws. */
  sections: string[];
  /** Each component section's settings schema, by type (the storefront resolves the values). */
  sectionSettings: Record<string, PluginSettingsSchema>;
  /** Section types whose object reads name the page's resource (`{ key }`): their template part is read per resource. */
  resourceSections?: string[];
  /** `buyerPages`: a header or footer skin that declares it and whose grant covers it (`storefrontBuyerPages`). */
  skins: Array<{ id: string; target: StorefrontSkinTarget; settings: PluginSettingsSchema; buyerPages?: true }>;
  /**
   * Components (`storefront.components`), drawn at the edge at their targets;
   * `reads`: it declares object reads, which the product template's part answers.
   */
  components: Array<{ type: string; targets: StorefrontComponentTarget[]; settings: PluginSettingsSchema; reads?: true }>;
  islands: string[];
  stylesheet: boolean;
  connect: string[];
  /**
   * The app's own settings it declares `public`, in the page's language
   * (`pluginPublicSettingValues`): what its components read as
   * `context.app.settings`. Absent: none.
   */
  settings?: StorefrontAppSettings;
}

/** An app's public settings as its storefront components read them (never a secret). */
export type StorefrontAppSettings = Record<string, string | number | boolean | string[] | null>;
/** The most public settings one app hands its components (`PLUGIN_APP_SETTINGS_MAX`). */
const APP_SETTINGS_MAX = 80;

function readAppSettings(value: unknown): StorefrontAppSettings | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const settings: StorefrontAppSettings = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, APP_SETTINGS_MAX)) {
    if (!PLUGIN_KEY_PATTERN.test(key)) continue;
    if (entry === null || typeof entry === "string" || typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry))) settings[key] = entry;
    else if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) settings[key] = [...entry];
  }
  return settings;
}

/**
 * The settings schema of each active app surface (a component section, a
 * skin, a component) by its `<plugin id>/<id>` theme key: what the theme's
 * translated text reads to know which values are words (`text`, `textarea`).
 */
export function storefrontExtensionSettingSchemas(extensions: readonly StorefrontExtension[]): (kind: "section" | "skin" | "component", key: string) => PluginSettingsSchema | null {
  const schemas = new Map<string, PluginSettingsSchema>();
  for (const extension of extensions) {
    for (const [type, schema] of Object.entries(extension.sectionSettings)) schemas.set(`section:${extension.pluginId}/${type}`, schema);
    for (const skin of extension.skins) schemas.set(`skin:${extension.pluginId}/${skin.id}`, skin.settings);
    for (const component of extension.components) schemas.set(`component:${extension.pluginId}/${component.type}`, component.settings);
  }
  return (kind, key) => schemas.get(`${kind}:${key}`) ?? null;
}

const RELEASE = /^[0-9a-f]{64}$/;
const HOST = PLUGIN_HOST_PATTERN;

/**
 * Checked lists by the layout value they came from, and by its text: a page
 * reads the list several times (middleware, layout, components), and every
 * render of an isolate gets a fresh layout object holding the same few apps.
 * The check is a pure function of the value, so each distinct value is
 * checked once and its list is shared, frozen, by every reader.
 */
const extensionsByValue = new WeakMap<object, readonly StorefrontExtension[]>();
const extensionsByText = new Map<string, readonly StorefrontExtension[]>();
/** Distinct layout values an isolate keeps lists for (a store has one; an app change adds one). */
const EXTENSION_LISTS_KEPT = 8;
/** A larger value is checked every time rather than kept. */
const EXTENSION_TEXT_KEPT_MAX = 256 * 1024;

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * The layout payload's `appExtensions`, shape-checked; anything malformed is
 * left out, and a key or a field type a later release added to a settings
 * schema is left out of it (the API may be a release ahead), the surface
 * drawn without that field. The list is frozen and shared.
 */
export function readStorefrontExtensions(value: unknown): readonly StorefrontExtension[] {
  if (!Array.isArray(value)) return [];
  const known = extensionsByValue.get(value);
  if (known) return known;
  let text: string | null;
  try {
    text = JSON.stringify(value);
  } catch {
    text = null;
  }
  const kept = text !== null && text.length <= EXTENSION_TEXT_KEPT_MAX ? text : null;
  let list = kept === null ? undefined : extensionsByText.get(kept);
  // Most recently used last, so the oldest is the one dropped.
  if (list) extensionsByText.delete(kept!);
  else list = deepFreeze(parseStorefrontExtensions(value));
  if (kept !== null) {
    extensionsByText.set(kept, list);
    if (extensionsByText.size > EXTENSION_LISTS_KEPT) extensionsByText.delete(extensionsByText.keys().next().value!);
  }
  extensionsByValue.set(value, list);
  return list;
}

/** A surface's settings schema as the API sent it: a later release's field type or key on a field left out. */
function readSentSettings(value: unknown) {
  return safeParseLeavingOutUnknownKeys(pluginSettingsSchemaSchema, withoutLaterSettingTypes(value));
}

function parseStorefrontExtensions(value: readonly unknown[]): StorefrontExtension[] {
  const out: StorefrontExtension[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.pluginId !== "string" || typeof item.version !== "string" || typeof item.release !== "string" || !RELEASE.test(item.release)) continue;
    if (item.source !== "bundled" && item.source !== "registry" && item.source !== "upload") continue;
    const names = (list: unknown, pattern: RegExp) => Array.isArray(list) ? list.filter((name): name is string => typeof name === "string" && pattern.test(name)) : [];
    const skins = Array.isArray(item.skins) ? item.skins.flatMap((skin) => {
      if (typeof skin !== "object" || skin === null) return [];
      const record = skin as Record<string, unknown>;
      if (typeof record.id !== "string" || !PLUGIN_KEY_PATTERN.test(record.id) || !isStorefrontSkinTarget(record.target)) return [];
      const settings = readSentSettings(record.settings ?? []);
      const buyerPages = record.buyerPages === true && (record.target === "header" || record.target === "footer");
      return settings.success ? [{ id: record.id, target: record.target, settings: settings.data, ...(buyerPages ? { buyerPages: true as const } : {}) }] : [];
    }) : [];
    const components = Array.isArray(item.components) ? item.components.flatMap((component) => {
      if (typeof component !== "object" || component === null) return [];
      const record = component as Record<string, unknown>;
      if (typeof record.type !== "string" || !PLUGIN_KEY_PATTERN.test(record.type) || !Array.isArray(record.targets)) return [];
      const targets = record.targets.filter((target): target is StorefrontComponentTarget => (STOREFRONT_COMPONENT_TARGETS as readonly unknown[]).includes(target));
      const settings = readSentSettings(record.settings ?? []);
      return settings.success && targets.length > 0 ? [{ type: record.type, targets, settings: settings.data, ...(record.reads === true ? { reads: true as const } : {}) }] : [];
    }) : [];
    const sectionSettings: Record<string, PluginSettingsSchema> = {};
    if (typeof item.sectionSettings === "object" && item.sectionSettings !== null) {
      for (const [type, schema] of Object.entries(item.sectionSettings as Record<string, unknown>)) {
        if (!PLUGIN_KEY_PATTERN.test(type)) continue;
        const parsed = readSentSettings(schema);
        if (parsed.success) sectionSettings[type] = parsed.data;
      }
    }
    out.push({
      pluginId: item.pluginId,
      version: item.version,
      source: item.source,
      release: item.release,
      sections: names(item.sections, PLUGIN_KEY_PATTERN),
      sectionSettings,
      ...(Array.isArray(item.resourceSections) ? { resourceSections: names(item.resourceSections, PLUGIN_KEY_PATTERN) } : {}),
      skins,
      components,
      islands: names(item.islands, PLUGIN_URL_NAME_PATTERN),
      stylesheet: item.stylesheet === true,
      connect: Array.isArray(item.connect) ? item.connect.filter((host): host is string => typeof host === "string" && HOST.test(host)) : [],
      ...((settings) => settings && Object.keys(settings).length > 0 ? { settings } : {})(readAppSettings(item.settings)),
    });
  }
  return out;
}

