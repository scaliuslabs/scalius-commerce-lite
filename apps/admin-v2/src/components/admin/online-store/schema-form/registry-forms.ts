/**
 * The settings forms the theme registry defines: the store-wide look, the style
 * every section takes, one per section type and one per block variant that has settings, each with its label
 * scope.
 */
import {
  STOREFRONT_BLOCK_SLOTS,
  STOREFRONT_SECTION_REGISTRY,
  STOREFRONT_SECTION_TYPES,
  storefrontSectionStyleSchema,
  storefrontThemeTokensSchema,
  storefrontBlockVariants,
  storefrontPageBlockSchema,
  storefrontPostBlockSchema,
  storefrontVariantSpec,
  type StorefrontBlockSlot,
  type StorefrontSectionType,
} from "@scalius/shared/storefront-theme";
import { describeSetting, type ObjectSpec, type SettingSpec } from "./introspect";
import { blockLabelScope, sectionLabelScope, type LabelScope } from "./label-keys";

const cache = new Map<string, SettingSpec>();

function described(id: string, schema: unknown): SettingSpec {
  let spec = cache.get(id);
  if (!spec) {
    spec = describeSetting(schema);
    cache.set(id, spec);
  }
  return spec;
}

/** Settings that say how a section is laid out, though they hold more than one choice. */
const LAYOUT_GROUPS: ReadonlySet<string> = new Set(["look"]);
/** What a section holds (its words, pictures, products, links) before how it is laid out (choices, numbers, switches). */
function contentFirst(spec: SettingSpec): SettingSpec {
  if (spec.kind === "variants") return { ...spec, options: spec.options.map((option) => ({ ...option, spec: contentFirst(option.spec) as ObjectSpec })) };
  if (spec.kind !== "object") return spec;
  const layout = (field: ObjectSpec["fields"][number]) => ["choice", "number", "boolean"].includes(field.spec.kind) || LAYOUT_GROUPS.has(field.key);
  return { ...spec, fields: [...spec.fields.filter((field) => !layout(field)), ...spec.fields.filter(layout)] };
}

/** A section type's settings spec (an object, or variants for the editorial section), its content first. */
export function sectionSettingSpec(type: StorefrontSectionType): SettingSpec {
  const id = `section:${type}`;
  if (!cache.has(id)) cache.set(id, contentFirst(described(`${id}:schema`, STOREFRONT_SECTION_REGISTRY[type].settings)));
  return cache.get(id)!;
}

/** A block variant's settings spec (always an object; empty when the variant has none). */
export function blockSettingSpec(slot: StorefrontBlockSlot, variant: string): ObjectSpec {
  const settings = storefrontVariantSpec(slot, variant).settings;
  // Whether the header wears its colour is one choice with the colour itself (theme-color-edits.ts `setHeaderTone`).
  return described(`block:${slot}:${variant}`, slot === "header" ? (settings as unknown as { omit(keys: object): unknown }).omit({ rowTone: true }) : settings) as ObjectSpec;
}

/** The store-wide look beyond colours and type: every token here gets its control in Theme settings, Style (the header's colour stands with the header). */
const STYLE_TOKENS = { grid: true, cardSize: true, imageRatio: true, radius: true } as const;
export const STYLE_LABEL_SCOPE: LabelScope = ["t"];
export function styleTokensSpec(): SettingSpec {
  return described("tokens:style", storefrontThemeTokensSchema.pick(STYLE_TOKENS));
}

/** The style every section takes, a platform's and an app's alike. */
export const SECTION_STYLE_LABEL_SCOPE: LabelScope = ["y"];
export function sectionStyleSpec(): SettingSpec {
  return described("section-style", storefrontSectionStyleSchema);
}

/** How a content page (`blocks.page`) or a post (`blocks.post`) sets its words. */
export const READING_LABEL_SCOPE: LabelScope = ["b.page"];
export function readingSettingSpec(kind: "page" | "post"): SettingSpec {
  return described(`reading:${kind}`, kind === "page" ? storefrontPageBlockSchema : storefrontPostBlockSchema);
}

/** True when a spec has something to edit. */
export function hasSettings(spec: SettingSpec): boolean {
  return spec.kind !== "object" || spec.fields.length > 0;
}

export interface RegistryForm {
  id: string;
  scope: LabelScope;
  spec: SettingSpec;
}

/** Every settings form in the registry (for coverage tests). */
export function registryForms(): RegistryForm[] {
  return [
    { id: "tokens:style", scope: STYLE_LABEL_SCOPE, spec: styleTokensSpec() },
    { id: "section-style", scope: SECTION_STYLE_LABEL_SCOPE, spec: sectionStyleSpec() },
    ...(["page", "post"] as const).map((kind) => ({ id: `reading:${kind}`, scope: READING_LABEL_SCOPE, spec: readingSettingSpec(kind) })),
    ...STOREFRONT_SECTION_TYPES.map((type) => ({ id: `section:${type}`, scope: sectionLabelScope(type), spec: sectionSettingSpec(type) })),
    ...STOREFRONT_BLOCK_SLOTS.flatMap((slot) => storefrontBlockVariants(slot)
      .map((variant) => ({ id: `block:${slot}:${variant}`, scope: blockLabelScope(slot, variant), spec: blockSettingSpec(slot, variant) }))
      .filter((form) => hasSettings(form.spec))),
  ];
}
