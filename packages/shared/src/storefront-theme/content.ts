// The merchant's own content inside a theme document, as opposed to its
// look: the brand (logo, its dark version, footer logo, tab icon, logo
// width), the colour scheme (scheme, dark colours, the buyers' switch), the
// announcement's words and link, the footer's words, each homepage section's
// words, pictures and picks (`STOREFRONT_SECTION_CONTENT_KEYS`), the landing
// pages and what `/` shows. Choosing another template keeps it
// (`storefrontThemeWithContent`, `carryStorefrontHome`), and "does this still
// match a template" compares looks only (`storefrontThemeLook`).
import { mapStorefrontThemeSections, storefrontThemeSectionLists } from "./section-lists";
import { parsePluginSurfaceKey } from "../plugins/storefront";
import { STOREFRONT_LAYOUTS_MAX } from "./layout-ids";
import { storefrontLayoutSkin, type StorefrontLayout } from "./layout-shape";
import { DEFAULT_STOREFRONT_THEME_BRAND, STOREFRONT_BRAND_IMAGE_KEYS } from "./brand";
import { storefrontVariantSpec } from "./blocks";
import { storefrontBlockIconMedia } from "./apps";
import { STOREFRONT_FACT_KINDS } from "./icons";
import { STOREFRONT_LIGHT_COLOR_SCHEME, storefrontThemeFieldBorder, storefrontTokensKeepingColorScheme } from "./tokens";
import { emptyStorefrontPageTemplates } from "./pages";
import { storefrontThemeWithReadableDarkColors, type StorefrontHomeMode, type StorefrontThemeDocument } from "./document";
import { STOREFRONT_MAX_SECTIONS, STOREFRONT_SECTION_REGISTRY, STOREFRONT_SECTION_WORDS, type StorefrontSection, type StorefrontSectionType } from "./sections";
import { storefrontSectionMedia, storefrontSectionWithoutMedia } from "./section-media";
import { STOREFRONT_THEME_TRANSLATION_LIMITS, type StorefrontThemeTranslation } from "./text";
import { storefrontTemplateTheme } from "./templates";

/** Block settings that are the merchant's words, by slot. */
export const STOREFRONT_BLOCK_CONTENT_KEYS = {
  topBar: ["text", "link", "icon"],
  footer: ["about"],
} as const;

/**
 * Section settings that are the merchant's content, by section type: what
 * moves to the new theme's section of the same type, and what a look leaves
 * out. Everything else (layout, style, columns, a skin) is the look's.
 */
const OWN_CONTENT_KEYS: Record<StorefrontSectionType, readonly string[]> = {
  hero: ["slides"],
  "usp_strip": ["source"],
  "category_tiles": ["categoryIds", "title", "photos"],
  collections: ["collectionIds", "title"],
  "product_rail": ["title", "source"],
  "product_grid": ["title", "source"],
  "deal_block": ["title", "source", "promotionId"],
  "product_tabs": ["title", "tabs"],
  "shop_by": ["title", "cards"],
  "banner_mosaic": ["tiles"],
  lookbook: ["title", "mediaId", "fit", "focalPoint", "source"],
  banner: ["heading", "text", "mediaId", "fit", "focalPoint", "cta", "link"],
  "brand_wall": ["title"],
  editorial: ["heading", "body", "mediaId", "fit", "focalPoint", "columns", "quotes"],
  specifications: ["heading", "objectField", "rows"],
  faq: ["heading", "items"],
  "utility_cards": ["cards"],
  "endless_grid": ["title"],
  video: ["title", "video", "mediaId", "fit", "focalPoint"],
  "seo_text": ["heading", "body"],
  "recently_viewed": ["title"],
  objects: ["heading", "typeId"],
  newsletter: ["heading", "text", "mediaId", "fit", "focalPoint", "email", "whatsapp", "buttonLabel"],
};

/** With the words around the heading, which every type names in one place (a hero's stand in its slides). */
export const STOREFRONT_SECTION_CONTENT_KEYS = Object.fromEntries(Object.entries(OWN_CONTENT_KEYS).map(([type, keys]) =>
  [type, [...new Set([...keys, ...(type === "hero" ? [] : (STOREFRONT_SECTION_WORDS as Partial<Record<string, readonly string[]>>)[type] ?? [])])]],
)) as unknown as Record<StorefrontSectionType, readonly string[]>;

/** "No link here" is the merchant's word too, unlike a link he never wrote; a banner without a button simply has none. */
const wantsNoLink = (type: StorefrontSectionType, key: string, value: unknown) => key === "cta" && value === null && type !== "banner";

type ContentSlot = keyof typeof STOREFRONT_BLOCK_CONTENT_KEYS;

/** Writes one setting; an optional one that is not there leaves no key behind. */
function putSetting(settings: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) delete settings[key];
  else settings[key] = value;
}

function withBlockContent<Block extends { variant: string; settings: Record<string, unknown> }>(
  slot: ContentSlot,
  target: Block,
  source: { settings: Record<string, unknown> } | null,
): Block {
  const spec = storefrontVariantSpec(slot, target.variant);
  let settings = { ...target.settings };
  for (const key of STOREFRONT_BLOCK_CONTENT_KEYS[slot]) {
    const value = source ? source.settings[key] : spec.defaults[key];
    const candidate = { ...settings };
    putSetting(candidate, key, structuredClone(value));
    if (spec.settings.safeParse(candidate).success) settings = candidate;
  }
  return { ...target, settings };
}

/**
 * `blocks` with those an app template brings: the merchant's announcement and
 * footer words stay in the template's own bar and footer; the template's
 * stand only where the merchant wrote none.
 */
export function storefrontBlocksWithTemplate(
  blocks: StorefrontThemeDocument["blocks"],
  template: Partial<StorefrontThemeDocument["blocks"]> = {},
): StorefrontThemeDocument["blocks"] {
  const next = { ...blocks, ...template };
  const filled = (slot: ContentSlot) => {
    const settings: Record<string, unknown> = blocks[slot].settings;
    return STOREFRONT_BLOCK_CONTENT_KEYS[slot].some((key) => hasContent(settings[key]));
  };
  if (template.topBar && filled("topBar")) next.topBar = withBlockContent("topBar", template.topBar, blocks.topBar);
  if (template.footer && filled("footer")) next.footer = withBlockContent("footer", template.footer, blocks.footer);
  return next;
}

type Blocks = StorefrontThemeDocument["blocks"];
const settingsOf = (blocks: Partial<Blocks> | undefined, slot: ContentSlot): Record<string, unknown> => blocks?.[slot]?.settings ?? {};

/** The words that go together: an announcement with its link, each of the footer's alone. */
const WORD_GROUPS: ReadonlyArray<{ slot: ContentSlot; keys: readonly string[] }> = [
  { slot: "topBar", keys: ["text", "link", "icon"] },
  ...STOREFRONT_BLOCK_CONTENT_KEYS.footer.map((key) => ({ slot: "footer" as const, keys: [key] })),
];

/** The announcement and footer words in `blocks` that are still exactly the ones an app template (`template`, its blocks) brought. */
function templateWords(blocks: Blocks, template: Partial<Blocks> | undefined) {
  return WORD_GROUPS.filter(({ slot, keys }) => {
    const [own, now] = [settingsOf(template, slot), settingsOf(blocks, slot)];
    return keys.some((key) => hasContent(own[key])) && keys.every((key) => sameValue(now[key], own[key]));
  });
}

/** The document without the words its app template brought: they are the theme's, not the merchant's, and do not follow them to another. */
export function storefrontThemeWithoutTemplateWords(theme: StorefrontThemeDocument, template: Partial<Blocks> | undefined): StorefrontThemeDocument {
  const blocks = structuredClone(theme.blocks);
  for (const { slot, keys } of templateWords(blocks, template)) {
    const { defaults } = storefrontVariantSpec(slot, blocks[slot].variant);
    for (const key of keys) putSetting(settingsOf(blocks, slot), key, structuredClone(defaults[key]));
  }
  return { ...theme, blocks };
}

/** Whether a value holds something: not absent, null, empty text or an empty list or object. */
function hasContent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/**
 * `target` with the merchant's content from `source`: each content key the
 * merchant filled (one that differs from the type's empty value) moves on its
 * own; one the merchant left empty stays the target's. Content the target's
 * layout has no place for (a photo beside words, where the new theme has
 * words alone) brings the merchant's own layout with it: a switch restyles
 * their content, it never drops it. An app section takes the filled values of the same app section.
 * `moved` says whether any content moved.
 */
function withMerchantContent(target: StorefrontSection, source: StorefrontSection): { section: StorefrontSection; moved: boolean } {
  if (target.type === "app") {
    if (source.type !== "app" || source.settings.app !== target.settings.app) return { section: target, moved: false };
    const filled = Object.fromEntries(Object.entries(source.settings.values).filter(([, value]) => hasContent(value)));
    if (Object.keys(filled).length === 0) return { section: target, moved: false };
    return { section: { ...target, settings: { ...target.settings, values: { ...target.settings.values, ...structuredClone(filled) } } }, moved: true };
  }
  const entry = STOREFRONT_SECTION_REGISTRY[target.type];
  const defaults = entry.defaults as Record<string, unknown>;
  const from = source.settings as Record<string, unknown>;
  let next: StorefrontSection = target;
  let moved = false;
  for (const key of STOREFRONT_SECTION_CONTENT_KEYS[target.type]) {
    if (!(key in from) || (!hasContent(from[key]) && !wantsNoLink(target.type, key, from[key])) || sameValue(from[key], defaults[key])) continue;
    const candidate = { ...next, settings: { ...(next.settings as Record<string, unknown>), [key]: structuredClone(from[key]) } } as StorefrontSection;
    if (!entry.schema.safeParse(candidate).success) return { section: { ...target, settings: structuredClone(source.settings) } as StorefrontSection, moved: true };
    next = candidate;
    moved = true;
  }
  return { section: next, moved };
}

/** `target` with its type's empty content: what a look compares. */
function withoutContent(target: StorefrontSection): StorefrontSection {
  if (target.type === "app") return target;
  const entry = STOREFRONT_SECTION_REGISTRY[target.type];
  const defaults = entry.defaults as Record<string, unknown>;
  let next: StorefrontSection = target;
  for (const key of STOREFRONT_SECTION_CONTENT_KEYS[target.type]) {
    const settings = { ...(next.settings as Record<string, unknown>) };
    if (key in defaults) settings[key] = structuredClone(defaults[key]);
    else delete settings[key];
    const candidate = { ...next, settings } as StorefrontSection;
    if (entry.schema.safeParse(candidate).success) next = candidate;
  }
  return next;
}

/** The template a document is on: the app template its look came from, else its built-in template. */
export function storefrontThemeTemplateKey(theme: Pick<StorefrontThemeDocument, "template" | "apps">): string {
  return theme.apps?.template ?? theme.template;
}

/** The homepage the document's built-in look starts with, in its style; null on an app's template. */
export function storefrontTemplateHome(theme: Pick<StorefrontThemeDocument, "template" | "start" | "apps">): readonly StorefrontSection[] | null {
  return storefrontThemeTemplateKey(theme) === theme.template ? storefrontTemplateTheme(theme.template, theme.start).pages.home : null;
}

/** A section a theme switch kept from another theme, still hidden (`keptFrom`). */
export function storefrontSectionKeptHidden(section: StorefrontSection): boolean {
  return section.hidden === true && section.keptFrom !== undefined;
}

/** What pairs two sections across themes: the type, an editorial's shape, an app section's app part. */
function sectionKind(section: StorefrontSection): string {
  if (section.type === "app") return `app:${section.settings.app}`;
  if (section.type !== "editorial") return section.type;
  const { layout } = section.settings;
  return layout === "testimonial" || layout === "multicolumn" ? `editorial:${layout}` : "editorial:text";
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, each]) => [key, canonical(each)]));
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

/** A section's content alone: an app section's values, else the keys of its type's content. */
function sectionContent(section: StorefrontSection): unknown {
  if (section.type === "app") return section.settings.values;
  const settings = section.settings as Record<string, unknown>;
  return STOREFRONT_SECTION_CONTENT_KEYS[section.type].map((key) => wantsNoLink(section.type, key, settings[key]) ? "none" : settings[key] ?? null);
}

/**
 * Whether the merchant made this homepage: a section of his own on it, or
 * words, pictures or picks of his in one of the theme's (`fromHome`; null: not
 * known, so all are his). One kept hidden by an earlier switch says nothing.
 */
export function storefrontHomeIsOwn(home: readonly StorefrontSection[], fromHome: readonly StorefrontSection[] | null): boolean {
  return home.some((section) => {
    if (storefrontSectionKeptHidden(section)) return false;
    const own = fromHome?.find((each) => each.id === section.id && sectionKind(each) === sectionKind(section));
    return !own || !sameValue(sectionContent(own), sectionContent(section));
  });
}

/** A section id free on the page: the id, then -2, -3… */
function freeSectionId(id: string, taken: ReadonlySet<string>): string {
  if (!taken.has(id)) return id;
  for (let number = 2; ; number += 1) {
    const candidate = `${id.slice(0, 36)}-${number}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The homepage a theme switch makes, and what happened to each of the merchant's sections. */
export interface StorefrontHomeCarry {
  home: StorefrontSection[];
  /** The merchant's sections whose filled-in content a section of the new homepage took (`from` theirs, `to` the new one). */
  moved: Array<{ from: string; to: string }>;
  /** The merchant's sections kept on the new homepage after its own, by their id there. */
  kept: string[];
  /** The merchant's sections the new homepage leaves out: they stay in the theme they were in. */
  left: string[];
}

/**
 * The new theme's homepage (`target`) with the merchant's (`source`). Each
 * new section pairs with the merchant's section of the same kind (same id
 * first, then in page order) and takes the content the merchant filled in
 * there, so the hero's slides, an editorial's words and quotes and a
 * newsletter's words follow their type whatever the ids; what the merchant
 * left empty stays the template's. Content that is still the old theme's own
 * (a sample quote, its hero's words) is not the merchant's and gives nothing,
 * also where they restyled or hid the section. A merchant section no new section takes stays after the new ones,
 * hidden and marked with the theme it came from (`keptFrom`), when the
 * themes differ; restyling the same theme keeps it as it was. Left out (it
 * stays in the look it was in, also another one of the same theme): a section of that look's own homepage the
 * merchant never changed (`fromHome`), one
 * already kept hidden from an earlier switch, and any past the section limit.
 */
export function carryStorefrontHome(
  target: readonly StorefrontSection[],
  source: readonly StorefrontSection[],
  options: { from: string; to: string; fromHome: readonly StorefrontSection[] | null },
): StorefrontHomeCarry {
  const sameTheme = options.from === options.to;
  const { fromHome } = options;
  /** The section of the old look's own homepage this one is. */
  const ownOf = (section: StorefrontSection) => fromHome?.find((own) => own.id === section.id && sectionKind(own) === sectionKind(section));
  const untouched = (section: StorefrontSection) => sameValue(ownOf(section), section);
  const pairs = new Map<number, number>();
  const used = new Set<number>();
  const pair = (match: (section: StorefrontSection, candidate: StorefrontSection) => boolean, untouchedToo = false) => {
    target.forEach((section, index) => {
      if (pairs.has(index)) return;
      const found = source.findIndex((candidate, at) => !used.has(at) && (untouchedToo || !untouched(candidate)) && match(section, candidate));
      if (found < 0) return;
      pairs.set(index, found);
      used.add(found);
    });
  };
  // In a look of the same theme a section of its own is itself again, so one he added beside it stays one of its own.
  pair((section, candidate) => candidate.id === section.id && sectionKind(candidate) === sectionKind(section), sameTheme);
  pair((section, candidate) => sectionKind(candidate) === sectionKind(section));
  const moved: StorefrontHomeCarry["moved"] = [];
  const home = target.map((section, index) => {
    const at = pairs.get(index);
    if (at === undefined) return structuredClone(section);
    const own = ownOf(source[at]!);
    const carried = own && sameValue(sectionContent(own), sectionContent(source[at]!))
      ? { section: structuredClone(section), moved: false }
      : withMerchantContent(structuredClone(section), source[at]!);
    // The merchant's section style is named by role (soft, dark, narrow), so it takes the new theme's colours.
    if (!carried.section.style && source[at]!.style) carried.section = { ...carried.section, style: structuredClone(source[at]!.style) };
    if (carried.moved) moved.push({ from: source[at]!.id, to: section.id });
    return carried.section;
  });
  const taken = new Set(home.map((section) => section.id));
  const kept: string[] = [];
  const left: string[] = [];
  source.forEach((section, index) => {
    if (used.has(index)) return;
    if (untouched(section) || (!sameTheme && storefrontSectionKeptHidden(section)) || home.length >= STOREFRONT_MAX_SECTIONS) {
      left.push(section.id);
      return;
    }
    const id = freeSectionId(section.id, taken);
    taken.add(id);
    kept.push(id);
    home.push(sameTheme ? { ...structuredClone(section), id } : { ...structuredClone(section), id, hidden: true, keptFrom: options.from } as StorefrontSection);
  });
  return { home, moved, kept, left };
}

/** Translations of both documents, row by row (language and market); `preferred`'s words win and fill first. */
function mergedTranslations(
  preferred: readonly StorefrontThemeTranslation[] | undefined,
  other: readonly StorefrontThemeTranslation[] | undefined,
): StorefrontThemeTranslation[] | undefined {
  if (!other?.length) return preferred ? structuredClone([...preferred]) : undefined;
  if (!preferred?.length) return structuredClone([...other]);
  const rows = structuredClone([...preferred]);
  for (const row of other) {
    const same = rows.find((each) => each.locale === row.locale && each.marketId === row.marketId);
    if (!same) {
      if (rows.length < STOREFRONT_THEME_TRANSLATION_LIMITS.rows) rows.push(structuredClone(row));
      continue;
    }
    for (const [words, translation] of Object.entries(row.fields)) {
      if (Object.keys(same.fields).length >= STOREFRONT_THEME_TRANSLATION_LIMITS.fields) break;
      if (!(words in same.fields)) same.fields[words] = translation;
    }
  }
  return rows;
}

/**
 * What `/` shows after a switch from `source` to another look, whose own start is `start`: a product the
 * merchant named is content and stays; a mode that names none came with the look he leaves.
 */
export function storefrontHomeModeAfterSwitch(source: StorefrontThemeDocument, to: string, start: StorefrontHomeMode): StorefrontHomeMode {
  const { homeMode } = source.pages;
  const own = storefrontThemeTemplateKey(source) === to || (homeMode.kind === "product" && homeMode.productId !== null);
  return structuredClone(own ? homeMode : start);
}

/**
 * The layouts after the store goes to another theme. The merchant's own stay,
 * less an app design of the theme it leaves (they are then drawn as the new
 * theme draws that page); those the old theme brought go, those the new one
 * brings come in, except under an id the merchant's own layout has.
 */
export function storefrontLayoutsAfterTheme(
  source: Pick<StorefrontThemeDocument, "layouts">,
  theme: { from: string; to: string; brings: Readonly<Record<string, StorefrontLayout>> },
): Record<string, StorefrontLayout> | undefined {
  const app = (key: string) => parsePluginSurfaceKey(key)?.pluginId ?? null;
  const left = app(theme.from) === app(theme.to) ? null : app(theme.from);
  const own = Object.entries(source.layouts ?? {}).filter(([, layout]) => layout.from === undefined).map(([id, layout]) => {
    const skin = storefrontLayoutSkin(layout as StorefrontLayout);
    if (!left || !skin || app(skin.app) !== left) return [id, layout as StorefrontLayout] as const;
    const { skin: _skin, ...rest } = layout as StorefrontLayout & { skin?: unknown };
    return [id, rest as StorefrontLayout] as const;
  });
  const ids = new Set(own.map(([id]) => id));
  const brought = Object.entries(theme.brings).filter(([id]) => !ids.has(id)).slice(0, Math.max(0, STOREFRONT_LAYOUTS_MAX - own.length))
    .map(([id, layout]) => [id, { ...layout, from: theme.to }] as const);
  const all = Object.fromEntries([...own, ...brought]);
  return Object.keys(all).length > 0 ? all : undefined;
}

/**
 * `target`'s look with `source`'s store content and `home` as the homepage:
 * the brand and home mode, the colour scheme, the announcement and footer
 * words (where the target's variants carry them), the landing pages, the
 * sections around the fixed parts, the merchant's own layouts and the
 * translations (a remembered design's own fill in behind the store's).
 */
function lookWithContent(target: StorefrontThemeDocument, source: StorefrontThemeDocument, home: StorefrontSection[]): StorefrontThemeDocument {
  const { translations: own, layouts: designed, removedLayouts: _removed, ...look } = target;
  const translations = mergedTranslations(source.translations, own);
  const layouts = storefrontLayoutsAfterTheme(source, {
    from: storefrontThemeTemplateKey(source),
    to: storefrontThemeTemplateKey(target),
    brings: Object.fromEntries(Object.entries(designed ?? {}).filter(([, layout]) => layout.from !== undefined)),
  });
  const { searchLayout: _search, ...pages } = target.pages;
  return storefrontThemeWithReadableDarkColors({
    ...look,
    // The colour scheme is the merchant's (a look that shows its own dark colours brings them).
    tokens: storefrontTokensKeepingColorScheme(target.tokens, source.tokens),
    // The merchant's translations are content: keyed by their words, they follow them into the new look.
    ...(translations ? { translations } : {}),
    ...(layouts ? { layouts: structuredClone(layouts) } : {}),
    ...(source.removedLayouts ? { removedLayouts: structuredClone(source.removedLayouts) } : {}),
    brand: structuredClone(source.brand),
    blocks: {
      ...target.blocks,
      // The icons of what the store says of itself are chosen by the merchant, for every look.
      ...(source.blocks.facts ? { facts: structuredClone(source.blocks.facts) } : {}),
      topBar: withBlockContent("topBar", target.blocks.topBar, source.blocks.topBar),
      footer: withBlockContent("footer", target.blocks.footer, source.blocks.footer),
    } as StorefrontThemeDocument["blocks"],
    pages: {
      ...pages,
      ...(source.pages.searchLayout ? { searchLayout: source.pages.searchLayout } : {}),
      home,
      homeMode: storefrontHomeModeAfterSwitch(source, storefrontThemeTemplateKey(target), target.pages.homeMode),
      landing: structuredClone(source.pages.landing),
      // The merchant's sections around the fixed parts are content too.
      templates: structuredClone(source.pages.templates),
    },
  });
}

/**
 * A design the store had on another theme (`design`, a whole document) back,
 * with the store's content now (`current`): the design's look, homepage and
 * app parts, the current brand, words, landing pages and colour scheme. The
 * words the design's own app template brought (`template`, its blocks) come
 * back with it where the merchant has written none.
 */
export function storefrontThemeWithDesign(design: StorefrontThemeDocument, current: StorefrontThemeDocument, template?: Partial<Blocks>): StorefrontThemeDocument {
  const theme = lookWithContent(design, current, structuredClone(design.pages.home));
  const blocks = structuredClone(theme.blocks);
  for (const { slot, keys } of templateWords(design.blocks, template)) {
    if (keys.some((key) => hasContent(settingsOf(current.blocks, slot)[key]))) continue;
    for (const key of keys) putSetting(settingsOf(blocks, slot), key, settingsOf(design.blocks, slot)[key]);
  }
  // A layout drawn by this theme's app design lost it when the store left (`storefrontLayoutsAfterTheme`).
  const layouts = theme.layouts && Object.fromEntries(Object.entries(theme.layouts).map(([id, layout]) => {
    const before = design.layouts?.[id];
    return [id, "skin" in layout || !before || !("skin" in before) || before.kind !== layout.kind ? layout : { ...layout, skin: structuredClone(before.skin) } as typeof layout];
  }));
  return { ...theme, blocks, ...(layouts ? { layouts } : {}) };
}

/** `storefrontThemeWithContent` with what happened to the merchant's homepage sections. */
export function storefrontThemeWithContentCarry(
  target: StorefrontThemeDocument,
  source: StorefrontThemeDocument,
  fromHome: readonly StorefrontSection[] | null = storefrontTemplateHome(source),
): { theme: StorefrontThemeDocument; carry: StorefrontHomeCarry } {
  const carry = carryStorefrontHome(target.pages.home, source.pages.home, {
    from: storefrontThemeTemplateKey(source),
    to: storefrontThemeTemplateKey(target),
    fromHome,
  });
  return { theme: lookWithContent(target, source, carry.home), carry };
}

/**
 * `target` (a built-in template's document) with `source`'s content: its
 * store content (`lookWithContent`) and its homepage carried into the
 * target's (`carryStorefrontHome`). Pass null to clear the content: every
 * section's content becomes its type's empty content, as a look compares it.
 */
export function storefrontThemeWithContent(
  target: StorefrontThemeDocument,
  source: StorefrontThemeDocument | null,
): StorefrontThemeDocument {
  if (source) return storefrontThemeWithContentCarry(target, source).theme;
  const { translations: _look, layouts: _layouts, removedLayouts: _removed, ...look } = target;
  const { searchLayout: _search, ...pages } = target.pages;
  const { facts: _facts, ...blocks } = target.blocks;
  return storefrontThemeWithReadableDarkColors({
    ...look,
    tokens: { ...target.tokens, ...STOREFRONT_LIGHT_COLOR_SCHEME },
    brand: { ...DEFAULT_STOREFRONT_THEME_BRAND },
    blocks: {
      ...blocks,
      topBar: withBlockContent("topBar", target.blocks.topBar, null),
      footer: withBlockContent("footer", target.blocks.footer, null),
    } as StorefrontThemeDocument["blocks"],
    pages: {
      ...pages,
      home: target.pages.home.map(withoutContent),
      homeMode: { kind: "sections" },
      landing: {},
      templates: emptyStorefrontPageTemplates(),
    },
  });
}

/**
 * The document's look: everything but its content (content reset to empty),
 * without the sections a theme switch kept hidden from another theme. The
 * field border reads as the palettes give it now, so a store saved from a
 * template before it was made to show (3:1) still matches it.
 */
export function storefrontThemeLook(theme: StorefrontThemeDocument): StorefrontThemeDocument {
  const own = { ...theme, pages: { ...theme.pages, home: theme.pages.home.filter((section) => !storefrontSectionKeptHidden(section)) } };
  const look = storefrontThemeWithContent(own, null);
  const { colors } = look.tokens;
  const input = storefrontThemeFieldBorder(colors);
  return { ...look, tokens: { ...look.tokens, colors: { ...colors, input } } };
}

/** One image a document names: where (a document path) and which media id. */
export interface StorefrontThemeMediaReference {
  path: string;
  mediaId: string;
}

const sectionMediaReferences = (section: StorefrontSection, at: string): StorefrontThemeMediaReference[] =>
  storefrontSectionMedia(section).map(({ path, mediaId }) => ({ path: `${at}.${path}`, mediaId }));

/** The blocks without the icons that are pictures in `missing`: a tab shows the store's link icon, the others the place's own. */
function withoutBlockIcons(blocks: StorefrontThemeDocument["blocks"], missing: ReadonlySet<string>): StorefrontThemeDocument["blocks"] {
  if (!storefrontBlockIconMedia(blocks).some(({ mediaId }) => missing.has(mediaId))) return blocks;
  const gone = (icon: unknown) => { const image = (icon as { image?: unknown } | undefined)?.image; return typeof image === "string" && missing.has(image); };
  const next = structuredClone(blocks);
  if (gone(next.topBar.settings.icon)) delete next.topBar.settings.icon;
  if (next.mobileNav.variant === "bottom-tabs") {
    for (const tab of next.mobileNav.settings.tabs) if (tab.kind === "link" && gone(tab.icon)) tab.icon = { source: "store", name: "link" };
  }
  for (const kind of STOREFRONT_FACT_KINDS) if (next.facts && gone(next.facts[kind])) delete next.facts[kind];
  return next;
}

/**
 * Every image the document names, with its path (`brand.logo`,
 * `pages.home.2.settings.slides.0.image`, ...): what a save checks exists
 * and what the dashboard previews. Not capped (the homepage read is).
 */
export function storefrontThemeMediaReferences(theme: StorefrontThemeDocument): StorefrontThemeMediaReference[] {
  const brand = STOREFRONT_BRAND_IMAGE_KEYS.flatMap((key) =>
    theme.brand[key] ? [{ path: `brand.${key}`, mediaId: theme.brand[key]! }] : []);
  return [
    ...brand,
    ...storefrontBlockIconMedia(theme.blocks),
    ...storefrontThemeSectionLists(theme).flatMap(({ path, sections }) =>
      sections.flatMap((section, index) => sectionMediaReferences(section, `${path}.${index}`))),
  ];
}

/**
 * The document without the images in `missing` (deleted from Files since
 * it was published): brand images and a section's single image become
 * empty, a slide, side banner, card or mosaic tile showing one is left
 * out, and a slide's phone image falls back to the slide's own. Restoring
 * a version "without missing images" saves this.
 */
export function storefrontThemeWithoutMedia(theme: StorefrontThemeDocument, missing: ReadonlySet<string>): StorefrontThemeDocument {
  if (missing.size === 0) return theme;
  const brand = { ...theme.brand };
  for (const key of STOREFRONT_BRAND_IMAGE_KEYS) {
    if (brand[key] && missing.has(brand[key]!)) brand[key] = null;
  }
  return { ...mapStorefrontThemeSections(theme, (sections) => sections.map((section) => storefrontSectionWithoutMedia(section, missing))), brand, blocks: withoutBlockIcons(theme.blocks, missing) };
}

/** Every media id the document names, each once, in document order. */
export function storefrontThemeMediaIds(theme: StorefrontThemeDocument): string[] {
  return [...new Set(storefrontThemeMediaReferences(theme).map((reference) => reference.mediaId))];
}
