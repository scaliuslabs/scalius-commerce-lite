// Plugin settings (packages/plugin-sdk/docs/apps.md): the merchant-facing settings a
// plugin declares in its manifest. The dashboard renders the form from this
// schema (no plugin JavaScript), the API validates every write with it, and
// `secret` values are encrypted at rest and decrypted only inside the plugin
// bridge. Part of the versioned plugin API.

import { z } from "zod";
import { wordsIn } from "./reader-text";
import { appDefaultWordsSchema, appWordsSchema } from "./reader-text-schema";
import { isStorePagePath, STORE_PAGE_RULE, URL_SETTING_MAX } from "./store-page-path";
import { PLUGIN_KEY_PATTERN, PLUGIN_KEY_RULE, PLUGIN_URL_NAME_PATTERN, PLUGIN_URL_NAME_RULE } from "./manifest-patterns";
import { isStorefrontThemeLinkPath } from "../storefront-theme/links";
import { STOREFRONT_ICON_NAMES, isStorefrontIconName } from "../storefront-theme/icons";

export const PLUGIN_SETTING_TYPES = [
  "text",
  "textarea",
  "number",
  "boolean",
  "select",
  "multiselect",
  "secret",
  "url",
  "email",
  "color",
  // Storefront component settings only (sections, blocks and skins an app's storefront
  // module draws): the storefront resolves them before the component renders.
  "image",
  "products",
  "product",
  "link",
  "list",
  "icon",
] as const;
export type PluginSettingType = (typeof PLUGIN_SETTING_TYPES)[number];

/**
 * Types only a storefront component's settings may use (`storefront.sections`
 * drawn by the storefront module, `storefront.components` and `storefront.skins`;
 * skins and components name no images or products). A component gets
 * them resolved: an image as its URLs and size, a product source as its
 * products' cards, a link as a safe href, a list as its items, an icon ready to draw.
 */
export const PLUGIN_STOREFRONT_SETTING_TYPES = ["image", "products", "product", "link", "list", "icon"] as const satisfies readonly PluginSettingType[];
export type PluginStorefrontSettingType = (typeof PLUGIN_STOREFRONT_SETTING_TYPES)[number];

/** The most items one `list` setting holds. */
export const PLUGIN_SETTING_LIST_MAX = 24;
/** The most products one `products` setting shows. */
export const PLUGIN_SETTING_PRODUCTS_MAX = 36;

/** A media library id (an `image` setting's value). */
export const PLUGIN_MEDIA_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A product id (a `product` setting's value). */
export const PLUGIN_PRODUCT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * A product source (a `products` setting's value), as the theme names one:
 * `newest`, `on-sale`, `popular`, `collection:<id>` or `category:<id>`.
 */
export const PLUGIN_PRODUCT_SOURCE = /^(?:newest|on-sale|popular|(?:collection|category):[A-Za-z0-9_-]{1,64})$/;
/** A same-store path (`/collections/new`) or an https URL (a `link` setting's value): its shape (`isPluginLinkValue` is the whole rule). */
export const PLUGIN_LINK = /^(?:\/(?!\/)[^\s]*|https:\/\/[^\s]+)$/;

/**
 * A `link` setting's value: an https URL, or a page a buyer can open on this
 * store by the theme's link rule (`isStorefrontThemeLinkPath`: a store page or
 * an app's page, never the API, `/_x` files or `_`/`~` assets, no backslash).
 * Refused at save. A stored one reads as no link (`resolvePluginSettingValues`:
 * the field's default, or a list item's link null or the item left out), and a
 * stored manifest default as none (`upgradeStoredPluginManifest`).
 */
export function isPluginLinkValue(value: string): boolean {
  return PLUGIN_LINK.test(value) && (!value.startsWith("/") || isStorefrontThemeLinkPath(value.split(/[?#]/)[0]!));
}
const LINK_RULE = "Use a page of this store (/…) or an https:// link: never /api or /_ paths.";

/** A setting key: snake_case (the manifest's key rule), unique per plugin. */
export const PLUGIN_SETTING_KEY = PLUGIN_KEY_PATTERN;

/**
 * A settings group (snake_case) or a provider id (snake_case or
 * kebab-case: it is a URL path segment): `manifest.admin.settingsGroups[].id`,
 * `manifest.providers.*[].id`.
 */
export const PLUGIN_SETTING_GROUP = PLUGIN_URL_NAME_PATTERN;

const frameSize = z.object({ width: z.number().int().min(16).max(2560), height: z.number().int().min(16).max(2560) }).strict();
const pictureFrame = z.object({ computer: frameSize, phone: frameSize.optional() }).strict();

/** An `icon` setting's value: an icon of the store by name, or the id of a picture of the merchant's own. Null: no icon; never set: the field's default. */
export const isPluginIconValue = (value: string): boolean => isStorefrontIconName(value) || (value.startsWith("media_") && PLUGIN_MEDIA_ID.test(value));

/**
 * How the merchant laid an `image` setting's picture in its frame: a value of
 * its own beside the picture's id, so a store that does not know it still shows
 * the picture. `whole`, or `fill` with the point to keep in view (`fill,30,20`).
 */
export const PLUGIN_PICTURE_SUFFIX = "__at";
export const pluginPictureKey = (key: string): string => `${key}${PLUGIN_PICTURE_SUFFIX}`;
const PICTURE_VALUE = /^(fill|whole)(?:,(100|[1-9]?\d),(100|[1-9]?\d))?$/;
export interface PluginPicture { fit: "fill" | "whole"; focalPoint?: { x: number; y: number } }
export function readPluginPicture(value: unknown): PluginPicture | null {
  const [, fit, x, y] = (typeof value === "string" && PICTURE_VALUE.exec(value)) || [];
  return fit ? { fit: fit as PluginPicture["fit"], ...(x ? { focalPoint: { x: Number(x), y: Number(y) } } : {}) } : null;
}
export const pluginPictureValue = ({ fit, focalPoint }: PluginPicture): string => (focalPoint ? `${fit},${Math.round(focalPoint.x)},${Math.round(focalPoint.y)}` : fit);
/** The key of the setting whose picture a value lays, when the schema has it. */
const picturedBy = (fields: ReadonlyArray<{ key: string; type: string; frame?: unknown }>, key: string) =>
  (key.endsWith(PLUGIN_PICTURE_SUFFIX) ? fields.find((field) => field.type === "image" && field.frame && pluginPictureKey(field.key) === key) : undefined);

const HTTPS_RULE = "Use an https:// address.";
function urlValue(store: boolean): z.ZodType<string> {
  if (store) return z.string().refine(isStorePagePath, STORE_PAGE_RULE);
  return z.string().max(URL_SETTING_MAX, HTTPS_RULE).url(HTTPS_RULE).refine((value) => value.startsWith("https://"), HTTPS_RULE);
}

/**
 * The setting fields, by how their words are written: one string each (an
 * app's own settings, whose other languages stand in `translations`), or by
 * language in place (a storefront part's). `said` is a word that must be
 * there, `words` a default a buyer may read.
 */
function settingFields<Said extends z.ZodType, Words extends z.ZodType>(said: (max: number) => Said, words: (max: number) => Words) {
  const label = said(80);
  const help = said(280).optional();
  const choice = z.object({ value: z.string().min(1).max(64), label }).strict();
  const base = {
    key: z.string().regex(PLUGIN_SETTING_KEY, PLUGIN_KEY_RULE),
    label,
    help,
    required: z.boolean().default(false),
    /**
     * An app setting the app's storefront components may read
     * (`context.app.settings`, in the page's language): a price to show, a
     * policy link. App settings only (`manifest.settings`), never a secret or a
     * storefront-only type. The value is public: anyone can read the page.
     */
    public: z.boolean().optional(),
    /**
     * Where the dashboard shows the field: one of the manifest's
     * `settingsGroups` (an app-wide section), or one of its provider ids (the
     * field is that provider's, shown with it where the merchant sets the
     * provider up). Left out: the app's general settings, or the provider whose
     * `settings` names it. Presentation only; storage and validation ignore it.
     */
    group: z.string().regex(PLUGIN_SETTING_GROUP, PLUGIN_URL_NAME_RULE).optional(),
  };

  /**
   * Buyer-facing text the merchant enters per store language (an app setting
   * only): the settings form shows one field per language, and buyers read it
   * in theirs (`localizePluginSettingValues`).
   */
  const translatable = z.boolean().optional();
  const textField = z.object({ ...base, type: z.literal("text"), default: words(500).optional(), maxLength: z.number().int().min(1).max(500).default(200), translatable }).strict();
  const textareaField = z.object({ ...base, type: z.literal("textarea"), default: words(5000).optional(), maxLength: z.number().int().min(1).max(5000).default(2000), translatable }).strict();
  const numberField = z.object({
    ...base,
    type: z.literal("number"),
    default: z.number().finite().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    integer: z.boolean().default(false),
  }).strict();
  const booleanField = z.object({ ...base, type: z.literal("boolean"), default: z.boolean().default(false) }).strict();
  const selectField = z.object({ ...base, type: z.literal("select"), options: z.array(choice).min(1).max(50), default: z.string().optional() }).strict();
  /**
   * An address: an https link, or with `store: true` a page on this store (a
   * path such as `/pages/protection`, the only link buyer UI draws). A value of
   * the other kind is refused on save with a message that says which is wanted,
   * and one stored before is reported as invalid (`pluginSettingIssues`) rather than dropped.
   */
  const urlField = z.object({ ...base, type: z.literal("url"), store: z.boolean().optional(), default: z.string().max(2048).optional() }).strict()
    .superRefine((field, ctx) => {
      if (field.default !== undefined && !urlValue(field.store === true).safeParse(field.default).success) {
        ctx.addIssue({ code: "custom", path: ["default"], message: field.store ? STORE_PAGE_RULE : HTTPS_RULE });
      }
    });
  const colorField = z.object({ ...base, type: z.literal("color"), default: z.string().regex(/^#[0-9a-f]{6}$/).optional() }).strict();
  /**
   * A media library image; the component gets its URLs, size and alt text.
   * With `frame` (how large it is drawn, in px, on a computer 1440 wide and on
   * a phone 390 wide) the editor shows the merchant his picture in that frame
   * and the size that suits it, and lets him fill it or show it whole and move
   * it to what matters: `fit` and `focalPoint` of the image, which the SDK's
   * `Image` follows.
   */
  const imageField = z.object({ ...base, type: z.literal("image"), frame: pictureFrame.optional() }).strict();
  /** An icon beside words: one of the store's, the merchant's own picture, or none. The component gets it ready for the SDK's `Icon`. */
  const iconField = z.object({ ...base, type: z.literal("icon"), default: z.enum(STOREFRONT_ICON_NAMES).optional() }).strict();
  /** One product the merchant picks; the component gets its card (null once it is gone or not public). */
  const productField = z.object({ ...base, type: z.literal("product") }).strict();
  /** A same-store path or an https link. */
  const linkField = z.object({ ...base, type: z.literal("link"), default: z.string().max(2048).regex(PLUGIN_LINK, LINK_RULE).refine(isPluginLinkValue, LINK_RULE).optional() }).strict();
  /** Where products come from; the component gets up to `limit` product cards. */
  const productsField = z.object({
    ...base,
    type: z.literal("products"),
    default: z.string().regex(PLUGIN_PRODUCT_SOURCE).optional(),
    limit: z.number().int().min(1).max(PLUGIN_SETTING_PRODUCTS_MAX).default(8),
  }).strict();

  /** The fields one item of a `list` setting has (no lists in lists, no products). */
  const itemField = z.discriminatedUnion("type", [
    textField,
    textareaField,
    numberField,
    booleanField,
    selectField,
    urlField,
    colorField,
    imageField,
    linkField,
    iconField,
  ]);

  /** Repeatable items (slides, quotes, questions), each with the same fields. */
  const listField = z.object({
    ...base,
    type: z.literal("list"),
    fields: z.array(itemField).min(1).max(12),
    /** What one item is called in the editor ("Slide"). */
    itemLabel: label.optional(),
    min: z.number().int().min(0).max(PLUGIN_SETTING_LIST_MAX).default(0),
    max: z.number().int().min(1).max(PLUGIN_SETTING_LIST_MAX).default(12),
  }).strict().superRefine((field, context) => {
    const seen = new Set<string>();
    field.fields.forEach((item, index) => {
      if (seen.has(item.key)) context.addIssue({ code: "custom", path: ["fields", index, "key"], message: `Duplicate item field ${item.key}.` });
      seen.add(item.key);
    });
    if (field.min > field.max) context.addIssue({ code: "custom", path: ["min"], message: "min must not exceed max." });
  });

  const field = z.discriminatedUnion("type", [
    textField,
    textareaField,
    numberField,
    booleanField,
    selectField,
    z.object({ ...base, type: z.literal("multiselect"), options: z.array(choice).min(1).max(50), default: z.array(z.string()).optional() }).strict(),
    // Never echoed back: reads report only whether a value is set.
    z.object({ ...base, type: z.literal("secret") }).strict(),
    urlField,
    z.object({ ...base, type: z.literal("email"), default: z.string().email().optional() }).strict(),
    colorField,
    imageField,
    productsField,
    productField,
    linkField,
    listField,
    iconField,
  ]);
  return { itemField, field };
}

const plainFields = settingFields((max) => z.string().trim().min(1).max(max), (max) => z.string().max(max));
/** The fields one item of a `list` setting has (no lists in lists, no products). */
export const pluginSettingItemFieldSchema = plainFields.itemField;
export type PluginSettingItemField = z.infer<typeof pluginSettingItemFieldSchema>;
export const pluginSettingFieldSchema = plainFields.field;
export type PluginSettingField = z.infer<typeof pluginSettingFieldSchema>;

const storefrontFields = settingFields(appWordsSchema, appDefaultWordsSchema);
/** A setting of a storefront section, component or skin, as the manifest declares it. */
export type StorefrontSettingField = z.infer<typeof storefrontFields.field>;
type StorefrontSettingItemField = z.infer<typeof storefrontFields.itemField>;

const ITEM_FIELD_TYPES: ReadonlySet<string> = new Set(pluginSettingItemFieldSchema.options.map((option) => option.shape.type.value));
const isLaterType = (field: unknown, known: ReadonlySet<string>) =>
  typeof field === "object" && field !== null && typeof (field as { type?: unknown }).type === "string" && !known.has((field as { type: string }).type);

/**
 * A settings schema another build of the platform sent (the API's layout
 * read), without the fields of a type this build does not know (a later
 * release's field type): this build cannot read such a field's value, and
 * the surface draws without it, as with an unset optional value. A list item
 * field of such a type is left out of its list, and a list left without
 * fields with it. Everything else is the schema's to check.
 */
export function withoutLaterSettingTypes(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const known: ReadonlySet<string> = new Set(PLUGIN_SETTING_TYPES);
  return value.flatMap((field) => {
    if (isLaterType(field, known)) return [];
    const record = field as { type?: unknown; fields?: unknown };
    if (record?.type !== "list" || !Array.isArray(record.fields) || !record.fields.some((item) => isLaterType(item, ITEM_FIELD_TYPES))) return [field];
    const fields = record.fields.filter((item) => !isLaterType(item, ITEM_FIELD_TYPES));
    return fields.length > 0 ? [{ ...record, fields }] : [];
  });
}

/** The most fields one storefront section, block or skin declares. */
export const PLUGIN_SURFACE_SETTINGS_MAX = 40;
/**
 * The most fields of an app's own settings: a pack with many features (each
 * service with its own keys) declares more than one section does.
 */
export const PLUGIN_APP_SETTINGS_MAX = 80;

const settingsArray = <Field extends typeof pluginSettingFieldSchema | typeof storefrontFields.field>(schema: Field, max: number) => z
  .array(schema)
  .max(max)
  .superRefine((fields, context) => {
    const seen = new Set<string>();
    fields.forEach((field, index) => {
      if (seen.has(field.key)) context.addIssue({ code: "custom", path: [index, "key"], message: `Duplicate setting key ${field.key}.` });
      seen.add(field.key);
      if (field.key.endsWith(PLUGIN_PICTURE_SUFFIX)) context.addIssue({ code: "custom", path: [index, "key"], message: `A key may not end in ${PLUGIN_PICTURE_SUFFIX}: the store keeps how a picture lies there.` });
      if (field.type === "image" && field.frame && !PLUGIN_KEY_PATTERN.test(pluginPictureKey(field.key))) context.addIssue({ code: "custom", path: [index, "key"], message: "An image with a frame has a key of at most 44 characters." });
      if ((field.type === "select" || field.type === "multiselect") && field.default !== undefined) {
        const values = new Set(field.options.map((option) => option.value));
        const defaults = Array.isArray(field.default) ? field.default : [field.default];
        if (!defaults.every((value) => values.has(value))) {
          context.addIssue({ code: "custom", path: [index, "default"], message: "The default must be one of the options." });
        }
      }
      if (field.type === "number" && field.min !== undefined && field.max !== undefined && field.min > field.max) {
        context.addIssue({ code: "custom", path: [index, "min"], message: "min must not exceed max." });
      }
    });
  });
export const pluginSettingsSchemaSchema = settingsArray(pluginSettingFieldSchema, PLUGIN_SURFACE_SETTINGS_MAX);
/** An app's own settings (`manifest.settings`). */
export const pluginAppSettingsSchemaSchema = settingsArray(pluginSettingFieldSchema, PLUGIN_APP_SETTINGS_MAX);
export type PluginSettingsSchema = z.infer<typeof pluginSettingsSchemaSchema>;
/** A storefront part's settings as its manifest declares them, words in one or more languages. */
export const storefrontSettingsSchemaSchema = settingsArray(storefrontFields.field, PLUGIN_SURFACE_SETTINGS_MAX);
export type StorefrontSettingsSchema = z.infer<typeof storefrontSettingsSchemaSchema>;

/**
 * A storefront part's settings as one reader sees them: text defaults in the
 * first of `languages` they have (the page's, then the store's), and what the
 * theme editor says about each setting in the staff member's (`reader`).
 * `languages` null: a read that serves pages without knowing their language
 * leaves the text defaults out, and the storefront fills them in.
 */
export function storefrontSettingsIn(schema: StorefrontSettingsSchema, languages: ReadonlyArray<string | null | undefined> | null, reader?: string | null): PluginSettingsSchema {
  const one = (field: StorefrontSettingField | StorefrontSettingItemField): Record<string, unknown> => ({
    ...field,
    label: wordsIn(field.label, reader),
    ...(field.help === undefined ? {} : { help: wordsIn(field.help, reader) }),
    ...("options" in field ? { options: field.options.map((option) => ({ ...option, label: wordsIn(option.label, reader) })) } : {}),
    ...((field.type === "text" || field.type === "textarea") && field.default !== undefined ? { default: languages ? wordsIn(field.default, ...languages) : undefined } : {}),
    ...(field.type === "list" ? { fields: field.fields.map(one), ...(field.itemLabel === undefined ? {} : { itemLabel: wordsIn(field.itemLabel, reader) }) } : {}),
  });
  return schema.map(one) as PluginSettingsSchema;
}

/** One item of a `list` setting: its fields' values by key. */
export type PluginSettingItem = Record<string, string | number | boolean | null>;
export type PluginSettingValue = string | number | boolean | string[] | PluginSettingItem[] | null;
export type PluginSettingValues = Record<string, PluginSettingValue>;

/** One `list` item: each declared field's value (an unset optional field is null or absent). */
function itemSchema(fields: readonly PluginSettingItemField[]): z.ZodType<PluginSettingItem> {
  const shape: Record<string, z.ZodType> = {};
  for (const field of fields) {
    const value = valueSchema(field) as z.ZodType;
    shape[field.key] = field.required ? value : z.union([value, z.null(), z.literal("")]).optional();
    if (field.type === "image" && field.frame) shape[pluginPictureKey(field.key)] = z.union([z.string().regex(PICTURE_VALUE), z.null()]).optional();
  }
  return z.object(shape).strict() as unknown as z.ZodType<PluginSettingItem>;
}

/** The zod schema of one field's value (null clears an optional field). */
function valueSchema(field: PluginSettingField | PluginSettingItemField): z.ZodType<PluginSettingValue> {
  switch (field.type) {
    case "text":
    case "textarea":
      return z.string().max(field.maxLength);
    case "secret":
      return z.string().min(1).max(4096);
    case "number": {
      let number = z.number().finite();
      if (field.integer) number = number.int();
      if (field.min !== undefined) number = number.min(field.min);
      if (field.max !== undefined) number = number.max(field.max);
      return number;
    }
    case "boolean":
      return z.boolean();
    case "select":
      return z.enum(field.options.map((option) => option.value) as [string, ...string[]]);
    case "multiselect":
      return z.array(z.enum(field.options.map((option) => option.value) as [string, ...string[]])).max(field.options.length);
    case "url":
      return urlValue("store" in field && field.store === true);
    case "email":
      return z.string().email().max(254);
    case "color":
      return z.string().regex(/^#[0-9a-f]{6}$/);
    case "image":
      return z.string().regex(PLUGIN_MEDIA_ID);
    case "icon":
      return z.string().refine(isPluginIconValue, "Use one of the store's icons or a picture from Files.");
    case "products":
      return z.union([z.string().regex(PLUGIN_PRODUCT_SOURCE), z.array(z.string().regex(PLUGIN_PRODUCT_ID)).max(PLUGIN_SETTING_PRODUCTS_MAX)]);
    case "product":
      return z.string().regex(PLUGIN_PRODUCT_ID);
    case "link":
      return z.string().max(2048).regex(PLUGIN_LINK, LINK_RULE).refine(isPluginLinkValue, { message: LINK_RULE, params: { reason: "invalid_link" } });
    case "list":
      return z.array(itemSchema(field.fields)).min(field.min).max(field.max);
  }
}

/**
 * Validates a settings write against the schema: unknown keys are rejected,
 * required fields must end up set (an omitted secret keeps its stored value,
 * which `secretsSet` reports), and `null` clears an optional field.
 */
export function validatePluginSettingValues(
  schema: PluginSettingsSchema,
  values: Record<string, unknown>,
  secretsSet: ReadonlySet<string> = new Set(),
): { ok: true; values: PluginSettingValues } | { ok: false; errors: Array<{ key: string; message: string }> } {
  const errors: Array<{ key: string; message: string }> = [];
  const byKey = new Map(schema.map((field) => [field.key, field]));
  for (const key of Object.keys(values)) {
    if (!byKey.has(key) && !picturedBy(schema, key)) errors.push({ key, message: "Unknown setting." });
  }
  const result: PluginSettingValues = {};
  for (const [key, value] of Object.entries(values)) {
    if (!picturedBy(schema, key) || value === null || value === undefined) continue;
    if (readPluginPicture(value)) result[key] = value as string;
    else errors.push({ key, message: "How a picture lies in its frame is `whole`, or `fill` with the point to keep in view (`fill,30,20`)." });
  }
  for (const field of schema) {
    const raw = values[field.key];
    if (raw === undefined || raw === null || raw === "") {
      const keptSecret = field.type === "secret" && raw === undefined && secretsSet.has(field.key);
      if (field.required && !keptSecret) errors.push({ key: field.key, message: "Required." });
      if (raw === null || raw === "") result[field.key] = null;
      continue;
    }
    const parsed = valueSchema(field).safeParse(raw);
    if (parsed.success) result[field.key] = parsed.data;
    else errors.push({ key: field.key, message: parsed.error.issues[0]?.message ?? "Invalid value." });
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, values: result };
}

/**
 * Why a stored value is no longer taken, for a client to word in its own
 * language: `store_page` (a store-page url given another site's address or
 * anything but a path of this store), `https` (an https url that is not
 * one), `invalid` (anything else: the message says).
 */
export type PluginSettingIssueReason = "store_page" | "https" | "invalid";
export interface PluginSettingIssue {
  reason: PluginSettingIssueReason;
  /** The English message a save gives. */
  message: string;
}

/**
 * The stored values the schema no longer takes (a setting whose kind changed,
 * an https address where a store page is wanted), by key, with a reason code
 * and the message a save would give: the settings screen shows them as invalid instead of
 * dropping them. Secrets and empty values are never reported.
 */
export function pluginSettingIssues(schema: PluginSettingsSchema, stored: unknown): Record<string, PluginSettingIssue> {
  const values = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  const issues: Record<string, PluginSettingIssue> = {};
  for (const field of schema) {
    const raw = values[field.key];
    if (field.type === "secret" || raw === undefined || raw === null || raw === "") continue;
    const parsed = valueSchema(field).safeParse(raw);
    if (parsed.success) continue;
    const message = parsed.error.issues[0]?.message ?? "Invalid value.";
    issues[field.key] = { reason: message === STORE_PAGE_RULE ? "store_page" : message === HTTPS_RULE ? "https" : "invalid", message };
  }
  return issues;
}

/**
 * Stored values read against the schema as it is now (the app may have been
 * updated since they were saved): every valid value is kept, a list without
 * the entries that are not (`readableEntries`), an unknown key is dropped, a
 * value never set or no longer valid falls back to the field's default, `null`
 * stays cleared (absent) and an empty text stays empty.
 * Never fails; secrets are never resolved.
 */
export function resolvePluginSettingValues(schema: PluginSettingsSchema, stored: unknown): PluginSettingValues {
  const values = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  const result: PluginSettingValues = {};
  for (const field of schema) {
    if (field.type === "secret") continue;
    const fallback = "default" in field && field.default !== undefined ? field.default : undefined;
    if (!Object.prototype.hasOwnProperty.call(values, field.key) || values[field.key] === undefined) {
      if (fallback !== undefined) result[field.key] = fallback;
      continue;
    }
    const raw = values[field.key];
    if (raw === null) continue;
    if (raw === "" && (field.type === "text" || field.type === "textarea")) {
      result[field.key] = "";
      continue;
    }
    const parsed = valueSchema(field).safeParse(Array.isArray(raw) ? readableEntries(field, raw) : raw);
    if (parsed.success) result[field.key] = parsed.data;
    else if (fallback !== undefined) result[field.key] = fallback;
    keepPicture(field, values, result);
  }
  return result;
}

/**
 * The entries of a stored list, choice of several or products that still
 * parse, so one that no longer does never drops the rest. One with more than
 * the field takes is not cut: which to leave out is the merchant's to say. In
 * a list's item, an optional field that does not parse reads as unset, one the
 * field no longer has is left out, and an item without a required one goes. A
 * choice or products of which nothing parses read as the field's default. A
 * save still refuses them all.
 */
function readableEntries(field: PluginSettingField, raw: readonly unknown[]): unknown {
  const entries = parsedEntries(field, raw);
  return entries.length === 0 && raw.length > 0 && field.type !== "list" ? undefined : entries;
}

/** How a framed picture lies stays beside it. */
function keepPicture(field: { key: string; type: string; frame?: unknown }, from: Readonly<Record<string, unknown>>, to: Record<string, unknown>): void {
  const key = pluginPictureKey(field.key);
  if (field.type === "image" && field.frame && readPluginPicture(from[key])) to[key] = from[key];
}

function parsedEntries(field: PluginSettingField, raw: readonly unknown[]): unknown[] {
  if (field.type === "multiselect") {
    const options = new Set<unknown>(field.options.map((option) => option.value));
    return raw.filter((entry) => options.has(entry));
  }
  if (field.type === "products") return raw.filter((entry) => typeof entry === "string" && PLUGIN_PRODUCT_ID.test(entry));
  if (field.type !== "list") return [...raw];
  return raw.flatMap((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
    const read: Record<string, unknown> = {};
    for (const itemField of field.fields) {
      const value = (item as Record<string, unknown>)[itemField.key];
      if (value === undefined || ((value === null || value === "") && !itemField.required)) {
        if (value !== undefined) read[itemField.key] = value;
        else if (itemField.required) return [];
        continue;
      }
      keepPicture(itemField, item as Record<string, unknown>, read);
      if (valueSchema(itemField).safeParse(value).success) read[itemField.key] = value;
      else if (itemField.required) return [];
      else read[itemField.key] = null;
    }
    return [read];
  });
}

/**
 * Stored storefront values with their buyer words translated: each `text` and
 * `textarea` setting, and those fields of `list` items, through `text`, kept
 * only within the field's `maxLength`. Everything else stays as stored; the
 * same object comes back when nothing changes.
 */
export function translatePluginSettingValues(schema: PluginSettingsSchema, stored: unknown, text: (source: string) => string): unknown {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return stored;
  const values = stored as Record<string, unknown>;
  const words = (field: { type: string; maxLength?: number }, value: unknown): unknown => {
    if ((field.type !== "text" && field.type !== "textarea") || typeof value !== "string" || value === "") return value;
    const translated = text(value);
    return translated.length <= (field.maxLength ?? Number.POSITIVE_INFINITY) ? translated : value;
  };
  let next: Record<string, unknown> | null = null;
  for (const field of schema) {
    const value = values[field.key];
    let translated: unknown = value;
    if (field.type === "list" && Array.isArray(value)) {
      const items = value.map((item) => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
        let changed: Record<string, unknown> | null = null;
        for (const itemField of field.fields) {
          const entry = (item as Record<string, unknown>)[itemField.key];
          const result = words(itemField, entry);
          if (result !== entry) (changed ??= { ...item })[itemField.key] = result;
        }
        return changed ?? item;
      });
      if (items.some((item, index) => item !== value[index])) translated = items;
    } else {
      translated = words(field, value);
    }
    if (translated !== value) (next ??= { ...values })[field.key] = translated;
  }
  return next ?? stored;
}

/** Defaults for a fresh installation (secrets have none). */
export function pluginSettingDefaults(schema: PluginSettingsSchema): PluginSettingValues {
  const values: PluginSettingValues = {};
  for (const field of schema) {
    if (field.type !== "secret" && "default" in field && field.default !== undefined) values[field.key] = field.default;
  }
  return values;
}

// ── Translatable settings ────────────────────────────────────────────────

/**
 * Where a translatable setting's other languages are kept in the stored
 * settings document: `{ "$translations": { "<locale>": { "<key>": text } } }`.
 * No setting key can be named so (keys start with a letter), and every reader
 * of values drops it (`resolvePluginSettingValues` reads declared keys only).
 * The setting's own value is its text in the store's default language.
 */
export const PLUGIN_SETTING_TRANSLATIONS_KEY = "$translations";
/** A store language code (`store_languages`): two lower-case letters. */
const SETTING_LOCALE = /^[a-z]{2}$/;
/** The most languages one app's settings are kept in (the store's language limit). */
export const PLUGIN_SETTING_TRANSLATION_LOCALES_MAX = 20;
/** Text by store language, then setting key. */
export type PluginSettingTranslations = Record<string, Record<string, string>>;

type TranslatableField = Extract<PluginSettingField, { type: "text" | "textarea" }>;
function translatableFields(schema: readonly PluginSettingField[]): Map<string, TranslatableField> {
  return new Map(schema.filter((field): field is TranslatableField => (field.type === "text" || field.type === "textarea") && field.translatable === true).map((field) => [field.key, field]));
}

/**
 * Checks a merchant's translations against the schema: only translatable
 * settings, store language codes, each text within its field's `maxLength`;
 * an empty or null text is dropped (that language falls back). The result is
 * what is stored.
 */
export function validatePluginSettingTranslations(
  schema: readonly PluginSettingField[],
  input: unknown,
): { ok: true; translations: PluginSettingTranslations } | { ok: false; errors: Array<{ key: string; message: string }> } {
  const fields = translatableFields(schema);
  const errors: Array<{ key: string; message: string }> = [];
  const translations: PluginSettingTranslations = {};
  if (input === undefined || input === null) return { ok: true, translations };
  if (typeof input !== "object" || Array.isArray(input)) return { ok: false, errors: [{ key: PLUGIN_SETTING_TRANSLATIONS_KEY, message: "Translations are text by language, then setting." }] };
  const locales = Object.entries(input as Record<string, unknown>);
  if (locales.length > PLUGIN_SETTING_TRANSLATION_LOCALES_MAX) errors.push({ key: PLUGIN_SETTING_TRANSLATIONS_KEY, message: `At most ${PLUGIN_SETTING_TRANSLATION_LOCALES_MAX} languages.` });
  for (const [locale, texts] of locales.slice(0, PLUGIN_SETTING_TRANSLATION_LOCALES_MAX)) {
    if (!SETTING_LOCALE.test(locale)) { errors.push({ key: locale, message: "Use a store language code such as bn." }); continue; }
    if (typeof texts !== "object" || texts === null || Array.isArray(texts)) { errors.push({ key: locale, message: "Text by setting key." }); continue; }
    for (const [key, text] of Object.entries(texts as Record<string, unknown>)) {
      const field = fields.get(key);
      if (!field) { errors.push({ key, message: "This setting is not translatable." }); continue; }
      if (text === null || text === undefined || text === "") continue;
      if (typeof text !== "string") { errors.push({ key, message: "Text only." }); continue; }
      if (text.length > field.maxLength) { errors.push({ key, message: `At most ${field.maxLength} characters.` }); continue; }
      (translations[locale] ??= {})[key] = text;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, translations };
}

/**
 * The stored translations read against the schema as it is now: a setting
 * no longer translatable, a text past its field's limit or a malformed entry
 * is left out. Never fails.
 */
export function storedPluginSettingTranslations(schema: readonly PluginSettingField[], stored: unknown): PluginSettingTranslations {
  const raw = typeof stored === "object" && stored !== null && !Array.isArray(stored)
    ? (stored as Record<string, unknown>)[PLUGIN_SETTING_TRANSLATIONS_KEY]
    : undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const fields = translatableFields(schema);
  const translations: PluginSettingTranslations = {};
  for (const [locale, texts] of Object.entries(raw as Record<string, unknown>).slice(0, PLUGIN_SETTING_TRANSLATION_LOCALES_MAX)) {
    if (!SETTING_LOCALE.test(locale) || typeof texts !== "object" || texts === null || Array.isArray(texts)) continue;
    for (const [key, text] of Object.entries(texts as Record<string, unknown>)) {
      const field = fields.get(key);
      if (field && typeof text === "string" && text.trim() !== "" && text.length <= field.maxLength) (translations[locale] ??= {})[key] = text;
    }
  }
  return translations;
}

/** Where a reader reads translatable settings: the page's (or staff member's) language and the store's default. */
export interface PluginSettingLanguage {
  locale: string;
  defaultLocale: string;
}

/**
 * Values with each translatable setting in the reader's language, through
 * the store's one fallback chain (`translationChain()`'s order): the
 * reader's language, then the store's default, then the setting's own value
 * (the text the merchant entered for the default language). An empty
 * translation falls through, so a partial translation never shows a blank.
 * Every other value is unchanged; without translatable settings the same
 * object comes back.
 */
export function localizePluginSettingValues(
  schema: readonly PluginSettingField[],
  values: PluginSettingValues,
  stored: unknown,
  language: PluginSettingLanguage | null,
): PluginSettingValues {
  if (!language) return values;
  const fields = translatableFields(schema);
  if (fields.size === 0) return values;
  const translations = storedPluginSettingTranslations(schema, stored);
  const chain = [...new Set([language.locale, language.defaultLocale].map((locale) => locale.trim().toLowerCase().split("-")[0]!))];
  let next: PluginSettingValues | null = null;
  for (const key of fields.keys()) {
    const text = chain.map((locale) => translations[locale]?.[key]).find((entry) => entry !== undefined);
    if (text !== undefined && text !== values[key]) (next ??= { ...values })[key] = text;
  }
  return next ?? values;
}

/**
 * The settings an app's storefront components read (`context.app.settings`):
 * its `public` settings, defaults filled, in the page's language. Never a
 * secret (the manifest refuses a public one) and never a storefront-only type.
 */
export function pluginPublicSettingValues(
  schema: readonly PluginSettingField[],
  stored: unknown,
  language: PluginSettingLanguage | null,
): Record<string, string | number | boolean | string[] | null> {
  const fields = schema.filter((field) => field.public === true && field.type !== "secret");
  if (fields.length === 0) return {};
  const values = localizePluginSettingValues(schema, resolvePluginSettingValues(fields as PluginSettingsSchema, stored), stored, language);
  const result: Record<string, string | number | boolean | string[] | null> = {};
  for (const field of fields) {
    const value = values[field.key];
    result[field.key] = typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      || (Array.isArray(value) && value.every((item) => typeof item === "string")) ? value as string | number | boolean | string[] : null;
  }
  return result;
}
