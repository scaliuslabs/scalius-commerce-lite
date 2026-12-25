// An app's manifest words in one language (`translations.<tag>`, keyed by
// BCP 47 tag; English is the manifest itself). Apart from ./manifest-text,
// which reads a buyer's chain of languages, so a reader of one language (the
// dashboard's navigation) loads nothing else.
import type { PluginManifest, PluginTranslation } from "./manifest";

export type PluginTranslations = Readonly<Record<string, PluginTranslation>> | null | undefined;

/** The translation of one language: its exact tag (`pt-BR`), else its language (`pt`). None for English or a language the app lacks. */
export function pluginTranslationFor(translations: PluginTranslations, language: string | null | undefined): PluginTranslation | null {
  if (!translations || !language) return null;
  const wanted = language.toLowerCase();
  const tags = Object.keys(translations);
  const exact = tags.find((tag) => tag.toLowerCase() === wanted);
  if (exact) return translations[exact] ?? null;
  const base = wanted.split("-")[0]!;
  const tag = tags.find((each) => each.toLowerCase() === base);
  return tag ? translations[tag] ?? null : null;
}

/**
 * A manifest as a staff member reads it in one language: the app's own words for its name, its providers, its settings'
 * labels and their sections, wherever the API names them in a sentence or a list. What the app does not translate stays.
 */
export function localizedPluginManifest(manifest: PluginManifest, language: string | null | undefined): PluginManifest {
  const text = pluginTranslationFor(manifest.translations, language);
  if (!text) return manifest;
  return {
    ...manifest,
    name: text.name ?? manifest.name,
    providers: manifest.providers.map((provider) => ({ ...provider, name: text.providers?.[provider.id]?.name ?? provider.name })),
    settings: manifest.settings.map((field) => ({ ...field, label: text.settings?.[field.key]?.label ?? field.label })),
    admin: {
      ...manifest.admin,
      settingsGroups: manifest.admin.settingsGroups.map((group) => ({ ...group, title: text.settingsGroups?.[group.id]?.title ?? group.title })),
    },
  };
}
