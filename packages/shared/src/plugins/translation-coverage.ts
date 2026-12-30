// Which words an app's manifest shows people and whether each comes in a
// given language (`translations.<tag>`): `missing` lists every visible
// string the manifest can translate but doesn't, from the dashboard's
// (pages, settings, objects, custom fields, jobs) to the buyer's (checkout
// attributes, line inputs, purchase options), and every word of its
// storefront parts, templates and page presets, which carry their languages in
// place: one written in English alone is missing. First-party apps must ship
// every language the dashboard speaks (plugins/first-party-languages.test.ts).
// `errors` lists the sentences (`AppText`) of the manifest, and of the words
// an app names with `defineWords`, whose `{marks}` do not fit.
import { isRecord } from "../record";
import type { PluginManifestInput } from "./manifest";
import { isAppText, saysIn, textMarkProblems, type AppText, type AppWords } from "./reader-text";
import { STOREFRONT_WORD_KEYS } from "../storefront-theme/text";

export interface TranslationCoverage {
  /** Words without the language, by path. */
  missing: string[];
  /** Sentences whose marks do not fit: `words.points: bn: {n} is left out`. */
  errors: string[];
}

type Manifest = PluginManifestInput;

export function translationCoverage(manifest: Manifest, tag: string, words: Readonly<Record<string, AppText>> = {}): TranslationCoverage {
  const text = manifest.translations?.[tag];
  const missing: string[] = [];
  const need = (path: string, translated: unknown) => {
    if (typeof translated !== "string" || !translated.trim()) missing.push(path);
  };
  need("name", text?.name);
  need("description", text?.description);
  if (manifest.tagline) need("tagline", text?.tagline);
  for (const page of manifest.admin?.pages ?? []) {
    need(`admin.pages.${page.id}`, text?.pages?.[page.id]);
    for (const tab of page.tabs ?? []) need(`admin.pages.${page.id}.tabs.${tab.id}`, text?.tabs?.[page.id]?.[tab.id]);
  }
  for (const card of manifest.admin?.cards ?? []) need(`admin.cards.${card.id}`, text?.cards?.[card.id]);
  for (const action of manifest.admin?.actions ?? []) need(`admin.actions.${action.id}`, text?.actions?.[action.id]);
  for (const widget of manifest.admin?.widgets ?? []) need(`admin.widgets.${widget.id}`, text?.widgets?.[widget.id]);
  for (const screen of manifest.admin?.screens ?? []) need(`admin.screens.${screen.id}`, text?.screens?.[screen.id]);
  for (const column of manifest.admin?.listColumns ?? []) need(`admin.listColumns.${column.id}`, text?.listColumns?.[column.id]);
  for (const entry of manifest.admin?.timeline ?? []) need(`admin.timeline.${entry.kind}`, text?.timeline?.[entry.kind]);
  for (const channel of manifest.salesChannels ?? []) need(`salesChannels.${channel.id}`, text?.salesChannels?.[channel.id]);
  for (const group of manifest.admin?.settingsGroups ?? []) {
    need(`admin.settingsGroups.${group.id}.title`, text?.settingsGroups?.[group.id]?.title);
    if (group.description) need(`admin.settingsGroups.${group.id}.description`, text?.settingsGroups?.[group.id]?.description);
  }
  for (const setting of manifest.settings ?? []) {
    const own = text?.settings?.[setting.key];
    need(`settings.${setting.key}.label`, own?.label);
    if (setting.help) need(`settings.${setting.key}.help`, own?.help);
    for (const option of "options" in setting ? setting.options ?? [] : []) {
      need(`settings.${setting.key}.options.${option.value}`, own?.options?.[option.value]);
    }
  }
  for (const feature of manifest.features ?? []) {
    need(`features.${feature.id}.name`, text?.features?.[feature.id]?.name);
    if (feature.description) need(`features.${feature.id}.description`, text?.features?.[feature.id]?.description);
  }
  for (const [kind, declared] of Object.entries(manifest.providers ?? {})) {
    for (const provider of declared as ReadonlyArray<{ id: string; checkoutName?: string; checkoutDescription?: string; statusWords?: Readonly<Record<string, AppWords>> }>) {
      for (const [code, own] of Object.entries(provider.statusWords ?? {})) if (!saysIn(own, tag)) missing.push(`providers.${kind}.${provider.id}.statusWords.${code}`);
      const own = text?.providers?.[provider.id];
      need(`providers.${kind}.${provider.id}.name`, own?.name);
      if (provider.checkoutName) need(`providers.${kind}.${provider.id}.checkoutName`, own?.checkoutName);
      if (provider.checkoutDescription) need(`providers.${kind}.${provider.id}.checkoutDescription`, own?.checkoutDescription);
    }
  }
  for (const field of manifest.checkout?.attributes ?? []) {
    const own = text?.checkout?.attributes?.[field.key];
    need(`checkout.attributes.${field.key}.label`, own?.label);
    if (field.help) need(`checkout.attributes.${field.key}.help`, own?.help);
    for (const choice of field.choices ?? []) need(`checkout.attributes.${field.key}.choices.${choice.value}`, own?.choices?.[choice.value]);
  }
  for (const field of new Map((manifest.storefront?.extensions ?? []).flatMap((extension) => (extension.fields ?? []).map((field) => [field.key, field]))).values()) {
    const own = text?.storefront?.fields?.[field.key];
    need(`storefront.fields.${field.key}.label`, own?.label);
    if (field.help) need(`storefront.fields.${field.key}.help`, own?.help);
    for (const choice of field.choices ?? []) need(`storefront.fields.${field.key}.choices.${choice.value}`, own?.choices?.[choice.value]);
  }
  for (const input of manifest.checkout?.lineInputs ?? []) {
    const own = text?.checkout?.lineInputs?.[input.key];
    need(`checkout.lineInputs.${input.key}.label`, own?.label);
    if (input.help) need(`checkout.lineInputs.${input.key}.help`, own?.help);
    for (const option of input.options ?? []) need(`checkout.lineInputs.${input.key}.options.${option.value}`, own?.options?.[option.value]);
  }
  for (const option of manifest.checkout?.purchaseOptions ?? []) {
    const own = text?.checkout?.purchaseOptions?.[option.key];
    need(`checkout.purchaseOptions.${option.key}.title`, own?.title);
    if (option.description) need(`checkout.purchaseOptions.${option.key}.description`, own?.description);
  }
  for (const [type, declaration] of Object.entries(manifest.objects ?? {})) {
    const own = text?.objects?.[type];
    need(`objects.${type}.name`, own?.name);
    if (declaration.description) need(`objects.${type}.description`, own?.description);
    for (const field of declaration.fields) {
      need(`objects.${type}.fields.${field.key}.name`, own?.fields?.[field.key]?.name);
      if (field.description) need(`objects.${type}.fields.${field.key}.description`, own?.fields?.[field.key]?.description);
    }
  }
  for (const field of manifest.customFields ?? []) {
    const own = text?.customFields?.[field.ownerType]?.[field.key];
    need(`customFields.${field.ownerType}.${field.key}.name`, own?.name);
    if (field.description) need(`customFields.${field.ownerType}.${field.key}.description`, own?.description);
  }
  for (const right of manifest.rights ?? []) {
    need(`rights.${right.id}.name`, text?.rights?.[right.id]?.name);
    if (right.description) need(`rights.${right.id}.description`, text?.rights?.[right.id]?.description);
  }
  for (const job of manifest.jobs ?? []) need(`jobs.${job.name}`, text?.jobs?.[job.name]);
  missing.push(...storefrontWordsWithout(manifest.storefront ?? {}, tag));
  for (const [name, own] of Object.entries(words)) if (!saysIn(own, tag)) missing.push(`words.${name}`);
  return { missing, errors: [...markErrors("", manifest), ...markErrors("words", words)] };
}

/** Every `AppText` by language below `value` whose marks do not fit, with its path. */
function markErrors(path: string, value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((entry, index) => markErrors(`${path}.${index}`, entry));
  if (!isRecord(value)) return [];
  if (isAppText(value)) return textMarkProblems(value).map((problem) => `${path}: ${problem}`);
  return Object.entries(value).flatMap(([key, entry]) => markErrors(path ? `${path}.${key}` : key, entry));
}

type Storefront = NonNullable<Manifest["storefront"]>;
interface Field { key: string; type: string; label: AppWords; help?: AppWords; options?: ReadonlyArray<{ value: string; label: AppWords }>; default?: unknown; itemLabel?: AppWords; fields?: readonly Field[] }

/** Where a storefront word lacks the language. A text without a letter ("✦") is the same in every one; a private page's labels are its theme's own. */
function storefrontWordsWithout(storefront: Storefront, tag: string): string[] {
  const missing: string[] = [];
  const said = (path: string, text: unknown) => {
    if (isAppText(text) && !saysIn(text, tag) && !(typeof text === "string" && !/\p{L}/u.test(text))) missing.push(`storefront.${path}`);
  };
  const texts = new Map<string, ReadonlySet<string>>();
  const fields = (path: string, list: readonly Field[]): string[] => list.flatMap((field) => {
    const at = `${path}.${field.key}`;
    said(`${at}.label`, field.label);
    said(`${at}.help`, field.help);
    said(`${at}.itemLabel`, field.itemLabel);
    for (const option of field.options ?? []) said(`${at}.options.${option.value}`, option.label);
    const text = field.type === "text" || field.type === "textarea";
    if (text) said(`${at}.default`, field.default);
    return [...(text ? [field.key] : []), ...fields(at, field.fields ?? [])];
  });
  const part = (path: string, id: string, each: { name: AppWords; description?: AppWords; settings?: unknown }) => {
    said(`${path}.name`, each.name);
    said(`${path}.description`, each.description);
    texts.set(id, new Set(fields(`${path}.settings`, (each.settings ?? []) as readonly Field[])));
  };
  for (const section of storefront.sections ?? []) part(`sections.${section.type}`, section.type, section);
  for (const component of storefront.components ?? []) part(`components.${component.type}`, component.type, component);
  for (const skin of storefront.skins ?? []) part(`skins.${skin.id}`, skin.id, skin);

  /** The words of theme values: a section's or a bar's by their keys, an app part's by its own text settings. */
  const values = (path: string, node: unknown, own: ReadonlySet<string> | null): void => {
    if (Array.isArray(node)) return node.forEach((item, index) => values(`${path}.${index}`, item, own));
    if (!isRecord(node)) return;
    for (const [key, child] of Object.entries(node)) {
      const at = `${path}.${key}`;
      if ((own ?? STOREFRONT_WORD_KEYS).has(key) && isAppText(child)) said(at, child);
      else if (key !== "privatePages") values(at, child, key === "values" && typeof node.app === "string" ? texts.get(node.app.split("/")[1]!) ?? new Set() : own);
    }
  };
  for (const template of storefront.templates ?? []) {
    said(`templates.${template.id}.name`, template.name);
    said(`templates.${template.id}.description`, template.description);
    template.sells?.forEach((goods, index) => said(`templates.${template.id}.sells.${index}`, goods));
    values(`templates.${template.id}`, template.theme, null);
  }
  for (const preset of storefront.pagePresets ?? []) {
    said(`pagePresets.${preset.id}.name`, preset.name);
    said(`pagePresets.${preset.id}.description`, preset.description);
    values(`pagePresets.${preset.id}`, preset.sections, null);
  }
  return missing;
}
