// Which words an app's manifest shows people and whether each comes in a
// given language (`translations.<tag>`): `missing` lists every visible
// string the manifest can translate but doesn't, from the dashboard's
// (pages, settings, objects, custom fields, jobs) to the buyer's (checkout
// attributes, line inputs, purchase options). First-party apps must ship
// every language the dashboard speaks (plugins/first-party-languages.test.ts).
// `errors` lists the sentences (`AppText`) of the manifest, and of the words
// an app names with `defineWords`, whose `{marks}` do not fit.
import { isRecord } from "../record";
import type { PluginManifestInput } from "./manifest";
import { isAppText, saysIn, textMarkProblems, type AppText } from "./reader-text";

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
    for (const provider of declared as ReadonlyArray<{ id: string; checkoutName?: string; checkoutDescription?: string }>) {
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
  for (const job of manifest.jobs ?? []) need(`jobs.${job.name}`, text?.jobs?.[job.name]);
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
