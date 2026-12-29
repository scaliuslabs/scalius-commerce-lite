/**
 * Setting labels come from i18n keys derived from the registry: a section's
 * `title` reads `s.<type>.title`, then the shared `f.title`; a block
 * variant's `tone` reads `b.footer.compact.tone`, then `b.footer.tone`, then
 * `f.tone`. Choices add the value (`s.hero.layout.strip`), lists their item name (`.item`, "Slide {number}"),
 * optional choices their unset option (`.unset`), and any key may carry
 * help (`.help`). `labelRequirements` lists what a schema needs, so a test
 * proves every registry setting is named in English and Bangla.
 */
import { themeSettingMessages } from "~/i18n/theme-settings";
import type { SettingSpec } from "./introspect";
import { labelKeyIn, type LabelScope } from "./label-keys";
import { messageKeys } from "~/i18n";

export type SettingMessageKey = keyof (typeof themeSettingMessages)["en"];

const KEYS = new Set<string>(messageKeys(themeSettingMessages));

/** The most specific message key for a setting path (`slides.alt`), plus an optional suffix (`help`, a choice value). */
export function settingLabelKey(scope: LabelScope, path: string, suffix?: string): SettingMessageKey | null {
  return labelKeyIn(KEYS, scope, path, suffix) as SettingMessageKey | null;
}

/** The help under a setting, or under one of its choices: the scope's own, else the one beside the label it reads. */
export function settingHelpKey(scope: LabelScope, path: string, value?: string): SettingMessageKey | null {
  const tail = value === undefined ? path : `${path}.${value}`;
  return [...scope.map((prefix) => `${prefix}.${tail}.help`), `${settingLabelKey(scope, path, value)}.help`]
    .find((key): key is SettingMessageKey => KEYS.has(key)) ?? null;
}

/** A label the form shows: a setting (`label`), a choice value, a list's item name, an optional choice's unset option. */
export interface LabelRequirement {
  path: string;
  suffix?: string;
}

const join = (prefix: string, key: string) => (prefix ? `${prefix}.${key}` : key);

/** Every label a settings spec needs. */
export function labelRequirements(spec: SettingSpec, path = ""): LabelRequirement[] {
  switch (spec.kind) {
    case "object":
      return spec.fields.flatMap((field) => [
        { path: join(path, field.key) },
        ...labelRequirements(field.spec, join(path, field.key)),
      ]);
    case "choice":
      // Numbers show as numbers; a single-value optional choice needs the
      // name of leaving it unset.
      return [
        ...(spec.values.length > 1 || spec.optional
          ? spec.values.filter((value) => typeof value === "string").map((value) => ({ path, suffix: String(value) }))
          : []),
        ...(spec.optional && spec.values.length === 1 ? [{ path, suffix: "unset" }] : []),
      ];
    case "list":
      return [
        ...(spec.item.kind === "object" || spec.item.kind === "variants" ? [{ path, suffix: "item" }] : []),
        ...labelRequirements(spec.item, path),
      ];
    case "variants": {
      // Nested variants (a product source) are named by their own field;
      // the root ones (the editorial layout) by their discriminator.
      const key = join(path, spec.key);
      return [
        ...(path ? [] : [{ path: key }]),
        ...spec.options.map((option) => ({ path: key, suffix: option.value })),
        ...spec.options.flatMap((option) => labelRequirements(
          { ...option.spec, fields: option.spec.fields.filter((field) => field.key !== spec.key) },
          path,
        )),
      ];
    }
    default:
      return [];
  }
}
