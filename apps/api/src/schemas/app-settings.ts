// An app's setting field as the dashboard draws it: the app's own settings
// (Apps -> the app) and the settings of its storefront sections and product
// blocks (the theme editor). Read from the manifest; never a value.

import { z } from "@hono/zod-openapi";
import { PLUGIN_SETTING_TYPES, type PluginSettingField, type PluginSettingItemField } from "@scalius/shared/plugins";
import { buyerText } from "@scalius/shared/buyer-text";

const appSettingItemSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));
export const appSettingValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.array(appSettingItemSchema), z.null()]);

const frameSizeSchema = z.object({ width: z.number().int(), height: z.number().int() });
/** `image`: how large the app draws it, on a computer and on a phone. */
const pictureFrameSchema = z.object({ computer: frameSizeSchema, phone: frameSizeSchema.optional() }).openapi("AppPictureFrame", { description: "`image`: how large the picture is drawn, in px, on a window 1440 and 390 wide. With it the merchant also chooses how the picture lies there: the value `<key>__at` beside it, `whole`, or `fill` with the point to keep in view (`fill,30,20`)." });

/** One field of a `list` setting's items (no lists in lists). */
const appSettingItemFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  help: z.string().nullable(),
  type: z.enum(PLUGIN_SETTING_TYPES),
  required: z.boolean(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).nullable(),
  default: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  min: z.number().nullable(),
  max: z.number().nullable(),
  integer: z.boolean(),
  maxLength: z.number().int().nullable(),
  frame: pictureFrameSchema.optional(),
}).openapi("AppSettingItemField");

export const appSettingFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  help: z.string().nullable(),
  type: z.enum(PLUGIN_SETTING_TYPES),
  required: z.boolean(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).nullable(),
  default: appSettingValueSchema,
  min: z.number().nullable(),
  max: z.number().nullable(),
  integer: z.boolean(),
  maxLength: z.number().int().nullable(),
  frame: pictureFrameSchema.optional(),
  group: z.string().optional().openapi({ description: "The settings group or provider id the field shows with (absent: the app's general settings)." }),
  limit: z.number().int().optional().openapi({ description: "`products`: how many products the setting shows." }),
  fields: z.array(appSettingItemFieldSchema).optional().openapi({ description: "`list`: the fields of each item." }),
  itemLabel: z.string().optional().openapi({ description: "`list`: what one item is called (\"Slide\")." }),
  translatable: z.boolean().optional().openapi({ description: "Buyer-facing text entered per store language: the value is the store's default language, `settings.translations` holds the others." }),
  public: z.boolean().optional().openapi({ description: "Shown on the storefront: the app's storefront parts read it (anyone can see it)." }),
  store: z.boolean().optional().openapi({ description: "`url`: a page on this store (a path such as /pages/protection), not another site's address." }),
}).openapi("AppSettingField");

function appSettingItemField(field: PluginSettingItemField): z.infer<typeof appSettingItemFieldSchema> {
  const fallback = "default" in field && field.default !== undefined ? field.default : null;
  return {
    key: field.key,
    label: field.label,
    help: field.help ?? null,
    type: field.type,
    required: field.required,
    options: field.type === "select" ? field.options.map((option) => ({ value: option.value, label: option.label })) : null,
    default: fallback as string | number | boolean | null,
    min: field.type === "number" ? field.min ?? null : null,
    max: field.type === "number" ? field.max ?? null : null,
    integer: field.type === "number" ? field.integer : false,
    maxLength: field.type === "text" || field.type === "textarea" ? field.maxLength : null,
    ...(field.type === "image" && field.frame ? { frame: field.frame } : {}),
  };
}

export function appSettingField(field: PluginSettingField): z.infer<typeof appSettingFieldSchema> {
  const withOptions = field.type === "select" || field.type === "multiselect" ? field.options : null;
  const fallback = field.type !== "secret" && "default" in field && field.default !== undefined ? field.default : null;
  return {
    ...(field.type === "products" ? { limit: field.limit } : {}),
    ...(field.type === "list" ? { fields: field.fields.map(appSettingItemField), ...(field.itemLabel ? { itemLabel: field.itemLabel } : {}) } : {}),
    key: field.key,
    label: field.label,
    help: field.help ?? null,
    type: field.type,
    required: field.required,
    options: withOptions ? withOptions.map((option) => ({ value: option.value, label: option.label })) : null,
    default: fallback as z.infer<typeof appSettingValueSchema>,
    min: field.type === "number" || field.type === "list" ? field.min ?? null : null,
    max: field.type === "number" || field.type === "list" ? field.max ?? null : null,
    integer: field.type === "number" ? field.integer : false,
    maxLength: field.type === "text" || field.type === "textarea" ? field.maxLength : null,
    ...(field.type === "image" && field.frame ? { frame: field.frame } : {}),
    ...(field.group ? { group: field.group } : {}),
    ...((field.type === "text" || field.type === "textarea") && field.translatable ? { translatable: true } : {}),
    ...(field.public ? { public: true } : {}),
    ...(field.type === "url" && field.store ? { store: true } : {}),
  };
}

/** The provider's last connection test with its current settings: "Ready" needs `passed` when it offers one. */
export const providerConnectionSchema = z.object({
  status: z.enum(["none", "untested", "passed", "failed"]).openapi({ description: "none: it offers no test; untested: not tested with its current settings." }),
  testedAt: z.string().nullable(),
  message: buyerText(z.string().nullable().openapi({ description: "The provider's answer when the last test failed." })),
  timedOut: z.boolean().optional().openapi({ description: "True when the last test failed because the provider gave no answer in time." }),
}).openapi("AppProviderConnection");
