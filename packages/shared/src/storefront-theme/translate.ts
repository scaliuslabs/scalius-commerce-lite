// Theme text in the page's language (../storefront-theme.md, "Compatibility",
// translatable text). A presence read gets its translation context from a
// statement it already runs and resolves the document's own `translations`
// with the one fallback chain (`translationChain`, @scalius/shared/translations);
// `translateStorefrontTheme` then replaces the words in place, so every
// renderer and skin reads translated text from the document it already has.

import type { StorefrontSkinRef } from "./apps";
import { mapStorefrontThemeSections } from "./section-lists";
import { resolveTranslatedField, translationChain, type TranslationContext } from "../translations";
import { translatePluginSettingValues, type PluginSettingsSchema } from "../plugins/settings-schema";
import { storefrontThemeDocumentSchema, type StorefrontThemeDocument } from "./document";
import { isStorefrontAppSection, type StorefrontSection } from "./sections";
import { STOREFRONT_BLOCK_TEXT, STOREFRONT_LANDING_TEXT, STOREFRONT_SECTION_TEXT, type StorefrontThemeTranslation } from "./text";

/** The page's words for one source text: its translation, or the source itself. */
export type StorefrontThemeText = (source: string) => string;

/** The settings schema of an active app surface by its `<plugin id>/<id>` key; null when there is none. */
export type StorefrontThemeAppSchemas = (kind: "section" | "skin" | "component", key: string) => PluginSettingsSchema | null;

function textOf(chain: readonly StorefrontThemeTranslation[]): StorefrontThemeText | null {
  if (chain.length === 0) return null;
  return (source) => {
    const resolved = resolveTranslatedField(chain, source, source);
    return typeof resolved === "string" ? resolved : source;
  };
}

/**
 * The document's words in a page's language and market: its translation rows
 * through `translationChain` (the page locale in its market, the page locale,
 * the default locale in the market, the default locale). Null when nothing
 * applies, so a store without translations reads as it is.
 */
export function storefrontThemeTextOf(
  document: Pick<StorefrontThemeDocument, "translations">,
  context: TranslationContext | null,
): StorefrontThemeText | null {
  if (!context || !document.translations?.length) return null;
  return textOf(translationChain(document.translations, context));
}

/** The value with the words at `path` (dotted; `*` is every list item) translated; the same value when none changes. */
function translateAt(value: unknown, path: readonly string[], text: StorefrontThemeText): unknown {
  if (path.length === 0) return typeof value === "string" && value.trim() !== "" ? text(value) : value;
  const [head, ...rest] = path;
  if (head === "*") {
    if (!Array.isArray(value)) return value;
    const items = value.map((item) => translateAt(item, rest, text));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, head!)) return value;
  const current = (value as Record<string, unknown>)[head!];
  const next = translateAt(current, rest, text);
  return next === current ? value : { ...value, [head!]: next };
}

function translatePaths(value: unknown, paths: readonly string[], text: StorefrontThemeText): unknown {
  return paths.reduce((current, path) => translateAt(current, path.split("."), text), value);
}

function translateValues(kind: "section" | "skin" | "component", key: string, values: unknown, text: StorefrontThemeText, apps: StorefrontThemeAppSchemas | null): unknown {
  const schema = apps?.(kind, key) ?? null;
  return schema ? translatePluginSettingValues(schema, values, text) : values;
}

function translateSection(section: StorefrontSection, text: StorefrontThemeText, apps: StorefrontThemeAppSchemas | null): StorefrontSection {
  if (isStorefrontAppSection(section)) {
    const values = translateValues("section", section.settings.app, section.settings.values, text, apps);
    return values === section.settings.values ? section : { ...section, settings: { ...section.settings, values: values as typeof section.settings.values } };
  }
  const settings = translatePaths(section.settings, STOREFRONT_SECTION_TEXT[section.type], text);
  const skin = section.skin;
  const skinValues = skin ? translateValues("skin", skin.app, skin.values, text, apps) : undefined;
  if (settings === section.settings && skinValues === skin?.values) return section;
  return {
    ...section,
    settings,
    ...(skin ? { skin: { ...skin, values: skinValues as typeof skin.values } } : {}),
  } as StorefrontSection;
}

function translateSections(sections: StorefrontSection[], text: StorefrontThemeText, apps: StorefrontThemeAppSchemas | null): StorefrontSection[] {
  const next = sections.map((section) => translateSection(section, text, apps));
  return next.some((section, index) => section !== sections[index]) ? next : sections;
}

function mapRecord<Value>(record: Record<string, Value>, map: (value: Value) => Value): Record<string, Value> {
  let next: Record<string, Value> | null = null;
  for (const [key, value] of Object.entries(record)) {
    const mapped = map(value);
    if (mapped !== value) (next ??= { ...record })[key] = mapped;
  }
  return next ?? record;
}

/** Every declared word of the document translated (no validation; the same document when nothing changes). */
function translatedDocument(document: StorefrontThemeDocument, text: StorefrontThemeText, apps: StorefrontThemeAppSchemas | null): StorefrontThemeDocument {
  const source = mapStorefrontThemeSections(document, (sections) => translateSections(sections, text, apps));
  const { pages, blocks } = source;
  const landing = mapRecord(pages.landing, (page) => translatePaths(page, STOREFRONT_LANDING_TEXT, text) as typeof page);
  const topBar = translatePaths(blocks.topBar, STOREFRONT_BLOCK_TEXT.topBar.map((key) => `settings.${key}`), text) as typeof blocks.topBar;
  const footer = translatePaths(blocks.footer, STOREFRONT_BLOCK_TEXT.footer.map((key) => `settings.${key}`), text) as typeof blocks.footer;
  const mobileNav = translatePaths(blocks.mobileNav, STOREFRONT_BLOCK_TEXT.mobileNav.map((key) => `settings.${key}`), text) as typeof blocks.mobileNav;
  const translateProduct = (product: typeof blocks.product): typeof blocks.product => {
    const appBlocks = product.apps?.map((block) => {
      const values = translateValues("component", block.app, block.values, text, apps);
      return values === block.values ? block : { ...block, values: values as typeof block.values };
    });
    return appBlocks?.some((block, index) => block !== product.apps![index]) ? { ...product, apps: appBlocks } : product;
  };
  const translateSkin = (skin: StorefrontSkinRef): StorefrontSkinRef => {
    const values = translateValues("skin", skin.app, skin.values, text, apps);
    return values === skin.values ? skin : { ...skin, values: values as typeof skin.values };
  };
  const product = translateProduct(blocks.product);
  const layouts = source.layouts && mapRecord(source.layouts, (layout) => {
    const skin = "skin" in layout && layout.skin ? translateSkin(layout.skin) : undefined;
    const translated = skin && skin !== (layout as { skin?: unknown }).skin ? { ...layout, skin } as typeof layout : layout;
    if (translated.kind !== "product") return translated;
    const own = translateProduct(translated.product);
    return own === translated.product ? translated : { ...translated, product: own };
  });
  const skins = source.apps?.skins;
  const translatedSkins = skins ? mapRecord(skins as Record<string, StorefrontSkinRef>, translateSkin) : skins;
  const pagesChanged = landing !== pages.landing;
  const blocksChanged = topBar !== blocks.topBar || footer !== blocks.footer || mobileNav !== blocks.mobileNav || product !== blocks.product;
  if (!pagesChanged && !blocksChanged && translatedSkins === skins && layouts === source.layouts) return source;
  return {
    ...source,
    ...(blocksChanged ? { blocks: { ...blocks, topBar, footer, mobileNav, product } } : {}),
    ...(translatedSkins !== skins ? { apps: { ...source.apps, skins: translatedSkins } } : {}),
    ...(layouts !== source.layouts ? { layouts } : {}),
    ...(pagesChanged ? { pages: { ...pages, landing } } : {}),
  };
}

/** The parts of a document with words of their own beside its sections: a block slot, or a landing page. */
export type StorefrontWordPlace = { section: StorefrontSection } | { block: keyof typeof STOREFRONT_BLOCK_TEXT } | { landing: string };

/** The buyer words a part of the document holds, in its own language, each once: what a translator is asked for. */
export function storefrontThemeWords(document: StorefrontThemeDocument, place: StorefrontWordPlace): string[] {
  const words = new Set<string>();
  const collect: StorefrontThemeText = (source) => {
    words.add(source);
    return source;
  };
  if ("section" in place) translateSection(place.section, collect, null);
  else if ("block" in place) translatePaths(document.blocks[place.block]?.settings, STOREFRONT_BLOCK_TEXT[place.block], collect);
  else translatePaths(document.pages.landing[place.landing], STOREFRONT_LANDING_TEXT, collect);
  return [...words];
}

/** The document with one text's translation set for every market of a language; an empty one goes back to the source words. */
export function withStorefrontThemeTranslation(document: StorefrontThemeDocument, locale: string, source: string, translation: string): StorefrontThemeDocument {
  const rows = document.translations ?? [];
  const row = rows.find((each) => each.locale === locale && each.marketId === null);
  const { [source]: _before, ...rest } = row?.fields ?? {};
  const fields = translation.trim() === "" ? rest : { ...rest, [source]: translation };
  const others = rows.filter((each) => each !== row);
  const next = Object.keys(fields).length > 0 ? [...others, { locale, marketId: null, fields }] : others;
  const { translations: _translations, ...untranslated } = document;
  return next.length > 0 ? { ...untranslated, translations: next } : untranslated;
}

/** The document as buyers get it: without its translations. */
function withoutTranslations(document: StorefrontThemeDocument): StorefrontThemeDocument {
  if (document.translations === undefined) return document;
  const { translations: _translations, ...rest } = document;
  return rest;
}

/**
 * The document in the page's words: every declared text replaced through
 * `text` (core section text paths, the announcement and footer words,
 * landing page titles and descriptions, and the `text`/`textarea` values of
 * the app surfaces `apps` knows), served without `translations`. A
 * translation that would break the document leaves it in its source words.
 */
export function translateStorefrontTheme(
  document: StorefrontThemeDocument,
  text: StorefrontThemeText | null,
  apps: StorefrontThemeAppSchemas | null = null,
): StorefrontThemeDocument {
  const source = withoutTranslations(document);
  if (!text) return source;
  const translated = translatedDocument(source, text, apps);
  if (translated === source) return source;
  const parsed = storefrontThemeDocumentSchema.safeParse(translated);
  return parsed.success ? parsed.data : source;
}

/**
 * Translations that do not fit where their words are (a translation longer
 * than a place allows): each with its row's path and the first problem. A
 * save refuses them, so a read never falls back to the source words.
 */
export function storefrontThemeTranslationProblems(document: StorefrontThemeDocument): Array<{ path: string; message: string }> {
  const source = withoutTranslations(document);
  const problems: Array<{ path: string; message: string }> = [];
  (document.translations ?? []).forEach((row, index) => {
    const text = textOf([row]);
    if (!text) return;
    const translated = translatedDocument(source, text, null);
    if (translated === source) return;
    const issue = storefrontThemeDocumentSchema.safeParse(translated).error?.issues[0];
    if (issue) problems.push({ path: `translations.${index}.fields`, message: `A ${row.locale} translation does not fit at ${issue.path.join(".")}: ${issue.message}` });
  });
  return problems;
}
