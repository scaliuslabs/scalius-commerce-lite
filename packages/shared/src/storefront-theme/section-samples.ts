// What a new section and a new block start with, so nothing a merchant adds
// arrives empty: the store's own newest pictures and categories, and plain
// starter words in the store's language that say what to write. A sample
// never invents a fact about the store: a review, an answer or a delivery
// promise is a prompt, not a claim. The section library previews the same
// sample the editor adds.
// What a sample still asks for is never drawn for buyers
// (`storefrontThemeWithoutSamples`), and the publish window names it.
import { mapStorefrontThemeSections, storefrontThemeSections } from "./section-lists";
import type { StorefrontThemeDocument } from "./document";
import { STOREFRONT_COLLECTIONS_LIMIT, STOREFRONT_DEFAULT_FOCAL_POINT, STOREFRONT_SECTION_RENDERERS, storefrontSectionBlockLists, storefrontSectionDefault, storefrontSectionNeedsContent, storefrontSettingAt, storefrontSettingWith, storefrontVisibleSection, type StorefrontSection, type StorefrontSectionOf, type StorefrontSectionType } from "./sections";

export interface StorefrontSampleRecords {
  /** The store's language (`bn`, `en`...); another language starts in English. */
  language: string;
  /** Media ids of ready images, best first. */
  images: readonly string[];
  categoryIds: readonly string[];
  collectionIds: readonly string[];
}

/** Every product, on any store. */
const SHOP_LINK = "/search";

interface SampleWords {
  shop: string;
  banner: readonly [string, string];
  story: readonly [string, string];
  columns: ReadonlyArray<readonly [string, string]>;
  quote: readonly [string, string];
  cards: readonly string[];
  faq: ReadonlyArray<readonly [string, string]>;
  row: readonly [string, string];
  point: readonly [string, string];
  links: ReadonlyArray<readonly [title: string, text: string, href: string]>;
  seo: readonly [string, string];
}

const WORDS: Record<"en" | "bn", SampleWords> = {
  en: {
    shop: "Shop now",
    banner: ["New in store", "Say in one line what is new or on offer."],
    story: ["Our story", "Tell shoppers who you are, what you sell and why they can trust you."],
    columns: [["Quality", "Say how you choose or make your products."], ["Delivery", "Say where you deliver and how long it takes."], ["Help", "Say how shoppers can reach you."]],
    quote: ["Paste a customer's own words here.", "Customer name"],
    cards: ["New arrivals", "On sale", "Best sellers", "Gifts"],
    faq: [["How do I order?", "Write how ordering works in your store."], ["How long does delivery take?", "Write your delivery times and areas."], ["Can I return a product?", "Write your return rules."]],
    row: ["Material", "Cotton"],
    point: ["Why shop here", "Say it in a few words"],
    links: [["Track your order", "See where your parcel is", "/track-order"], ["All products", "Browse everything in the store", SHOP_LINK]],
    seo: ["About our store", "Write about what you sell, the brands you carry and the areas you deliver to. Search engines read this too."],
  },
  bn: {
    shop: "এখনই কিনুন",
    banner: ["নতুন এসেছে", "কী নতুন বা কোন অফার চলছে, এক লাইনে লিখুন।"],
    story: ["আমাদের কথা", "আপনি কে, কী বিক্রি করেন আর কাস্টমার কেন ভরসা করবেন, তা লিখুন।"],
    columns: [["মান", "কীভাবে পণ্য বাছেন বা বানান, লিখুন।"], ["ডেলিভারি", "কোথায় ও কত দিনে ডেলিভারি দেন, লিখুন।"], ["সাহায্য", "কাস্টমার কীভাবে যোগাযোগ করবেন, লিখুন।"]],
    quote: ["এখানে একজন কাস্টমারের নিজের কথা বসান।", "কাস্টমারের নাম"],
    cards: ["নতুন পণ্য", "ছাড়ে", "বেস্ট সেলার", "উপহার"],
    faq: [["কীভাবে অর্ডার করব?", "আপনার স্টোরে অর্ডার করার নিয়ম লিখুন।"], ["ডেলিভারি পেতে কত দিন লাগে?", "ডেলিভারির সময় ও এলাকা লিখুন।"], ["পণ্য কি ফেরত দেওয়া যায়?", "ফেরত দেওয়ার নিয়ম লিখুন।"]],
    row: ["উপাদান", "সুতি"],
    point: ["কেন এখানে কিনবেন", "অল্প কথায় লিখুন"],
    links: [["অর্ডার ট্র্যাক করুন", "পার্সেল কোথায় আছে দেখুন", "/track-order"], ["সব পণ্য", "স্টোরের সবকিছু দেখুন", SHOP_LINK]],
    seo: ["আমাদের স্টোর সম্পর্কে", "কী বিক্রি করেন, কোন ব্র্যান্ড রাখেন আর কোথায় ডেলিভারি দেন, লিখুন। সার্চ ইঞ্জিনও এটি পড়ে।"],
  },
};

const wordsOf = (language: string) => (language.toLowerCase().startsWith("bn") ? WORDS.bn : WORDS.en);

/** A new banner button: words and a link that already work. */
export function storefrontButtonSample(language: string): { label: string; href: string } {
  return { label: wordsOf(language).shop, href: SHOP_LINK };
}

/**
 * The `index`th new item of a section's block list (`STOREFRONT_SECTION_BLOCKS`);
 * null for a list without a sample, or one that shows pictures while the store has none.
 */
export function storefrontBlockSample(type: StorefrontSectionType, path: string, index: number, records: StorefrontSampleRecords): Record<string, unknown> | null {
  const words = wordsOf(records.language);
  const image = records.images[index % Math.max(1, records.images.length)];
  const at = <Item>(list: readonly Item[]): Item => list[index % list.length]!;
  switch (`${type}.${path}`) {
    case "hero.slides":
      return image ? {
        image, focalPoint: { ...STOREFRONT_DEFAULT_FOCAL_POINT }, alt: "",
        ...(index === 0 ? { heading: words.banner[0], text: words.banner[1], buttonLabel: words.shop } : {}), link: SHOP_LINK,
      } : null;
    case "hero.sideBanners":
    case "banner_mosaic.tiles":
      return image ? { mediaId: image, alt: "", href: SHOP_LINK } : null;
    case "shop_by.cards":
      return image ? { mediaId: image, title: at(words.cards), href: SHOP_LINK } : null;
    case "usp_strip.source.items":
      return { title: words.point[0], detail: words.point[1] };
    case "editorial.columns":
      return { title: at(words.columns)[0], text: at(words.columns)[1] };
    case "editorial.quotes":
      return { quote: words.quote[0], author: words.quote[1] };
    case "faq.items":
      return { question: at(words.faq)[0], answer: at(words.faq)[1] };
    case "specifications.rows":
      return { label: words.row[0], value: words.row[1] };
    case "utility_cards.cards": {
      const [title, text, href] = at(words.links);
      return { title, text, href };
    }
    default:
      return null;
  }
}

/** A new section of a type with its sample content; the type's defaults where the store's own data fills it. */
export function storefrontSectionSample<Type extends StorefrontSectionType>(type: Type, id: string, records: StorefrontSampleRecords): StorefrontSectionOf<Type> {
  const words = wordsOf(records.language);
  const section = storefrontSectionDefault(type, id);
  const blocks = (path: string, count: number) => Array.from({ length: count }, (_, index) => storefrontBlockSample(type, path, index, records)).filter((block) => block !== null);
  const pictures = (most: number) => Math.min(most, records.images.length);
  const image = records.images[0] ?? null;
  const settings = ((): Record<string, unknown> => {
    switch (type as StorefrontSectionType) {
      case "hero": return { slides: blocks("slides", pictures(1)) };
      case "category_tiles": return { categoryIds: records.categoryIds.slice(0, 8) };
      case "collections": return { collectionIds: records.collectionIds.slice(0, Math.min(2, STOREFRONT_COLLECTIONS_LIMIT)) };
      case "shop_by": return { cards: blocks("cards", pictures(4)) };
      case "banner_mosaic": return { tiles: blocks("tiles", pictures(3)) };
      case "lookbook": return { mediaId: image };
      case "banner": return { heading: words.banner[0], text: words.banner[1], mediaId: image, cta: storefrontButtonSample(records.language) };
      case "editorial": return image
        ? { layout: "image-with-text", heading: words.story[0], body: words.story[1], mediaId: image, imageSide: "start" }
        : { heading: words.story[0], body: words.story[1] };
      case "faq": return { items: blocks("items", 3) };
      case "specifications": return { rows: blocks("rows", 1) };
      case "utility_cards": return { cards: blocks("cards", 2) };
      case "seo_text": return { heading: words.seo[0], body: words.seo[1] };
      default: return {};
    }
  })();
  return { ...section, settings: { ...(section.settings as Record<string, unknown>), ...settings } } as StorefrontSectionOf<Type>;
}

/** Whether `value` is one of the samples `pick` names, in any language. */
const isSample = (value: unknown, pick: (words: SampleWords) => readonly string[]) =>
  typeof value === "string" && Object.values(WORDS).some((words) => pick(words).includes(value));

/** Whether a quote is the prompt a new one starts with, which buyers never see. */
export const isStorefrontSampleQuote = (value: unknown): boolean => isSample(value, (words) => [words.quote[0]]);

type Texts = Record<string, unknown>;

/** A block without its sample prompts: null when nothing of the merchant's own is left to show. */
function blockWithoutSample(path: string, block: Texts): Texts | null {
  switch (path) {
    case "hero.slides":
      return isSample(block.text, (words) => [words.banner[1]]) ? { ...block, text: "" } : block;
    case "usp_strip.source.items":
      if (!isSample(block.detail, (words) => [words.point[1]])) return block;
      return isSample(block.title, (words) => [words.point[0]]) ? null : { ...block, detail: "" };
    case "editorial.columns":
      if (!isSample(block.text, (words) => words.columns.map(([, text]) => text))) return block;
      return isSample(block.title, (words) => words.columns.map(([title]) => title)) ? null : { ...block, text: "" };
    case "editorial.quotes":
      if (isStorefrontSampleQuote(block.quote)) return null;
      return isSample(block.author, (words) => [words.quote[1]]) ? { ...block, author: "" } : block;
    case "faq.items":
      return isSample(block.answer, (words) => words.faq.map(([, answer]) => answer)) ? null : block;
    case "specifications.rows":
      return isSample(block.label, (words) => [words.row[0]]) && isSample(block.value, (words) => [words.row[1]]) ? null : block;
    default:
      return block;
  }
}

/** A section's own words without its sample prompts; a sample heading goes with the text it introduced. */
function textsWithoutSample(type: StorefrontSectionType, settings: Texts): Texts {
  if (type === "banner") return isSample(settings.text, (words) => [words.banner[1]]) ? { ...settings, text: "" } : settings;
  const pair = type === "editorial" ? "story" : type === "seo_text" ? "seo" : null;
  if (!pair || !isSample(settings.body, (words) => [words[pair][1]])) return settings;
  return { ...settings, body: "", ...(isSample(settings.heading, (words) => [words[pair][0]]) ? { heading: "" } : {}) };
}

/**
 * The section without the sample words that only tell the merchant what to
 * write; the same object when it has none. One with nothing else to show is hidden.
 */
function sectionWithoutSamples(section: StorefrontSection): StorefrontSection {
  if (section.type === "app") return section;
  let settings = textsWithoutSample(section.type, section.settings as Texts);
  let emptied = false;
  for (const { path } of storefrontSectionBlockLists(section.type)) {
    const list = storefrontSettingAt(settings, path);
    if (!Array.isArray(list)) continue;
    const kept = list.map((block) => blockWithoutSample(`${section.type}.${path}`, block as Texts));
    if (kept.every((block, index) => block === list[index])) continue;
    const next = kept.filter((block) => block !== null);
    emptied ||= next.length === 0;
    settings = storefrontSettingWith(settings, path, next);
  }
  if (settings === section.settings) return section;
  const own = { ...section, settings } as unknown as StorefrontSection;
  // A strip of points must keep one to be valid; the others say themselves when they are empty.
  return (emptied && section.type === "usp_strip") || storefrontSectionNeedsContent(own) ? { ...section, hidden: true } : own;
}

/** The published theme as buyers may see it: a forgotten sample is never drawn. The editor's preview draws the document itself. */
export function storefrontThemeWithoutSamples(theme: StorefrontThemeDocument): StorefrontThemeDocument {
  if (storefrontSectionsWithSamples(theme).length === 0) return theme;
  return mapStorefrontThemeSections(theme, (sections) => sections.map(sectionWithoutSamples));
}

/** The shown sections still holding a sample buyers will not see. */
export function storefrontSectionsWithSamples(theme: StorefrontThemeDocument): StorefrontSection[] {
  return storefrontThemeSections(theme).filter((section) => {
    if (section.hidden) return false;
    const visible = storefrontVisibleSection(section);
    return sectionWithoutSamples(visible) !== visible;
  });
}

/**
 * What fills "Products", the one entry of a section library for every section
 * that shows goods, and the type that draws it. A merchant thinks of what is
 * shown; which of the types that is stays the document's.
 */
export const STOREFRONT_PRODUCT_FILLS = {
  newest: "product_grid",
  "on-sale": "product_grid",
  popular: "product_grid",
  category: "product_grid",
  collection: "product_grid",
  products: "product_grid",
  collections: "collections",
  seen: "recently_viewed",
  tabs: "product_tabs",
  deal: "deal_block",
  more: "endless_grid",
} as const satisfies Record<string, StorefrontSectionType>;
export type StorefrontProductFill = keyof typeof STOREFRONT_PRODUCT_FILLS;
export const STOREFRONT_PRODUCT_FILL_IDS = Object.keys(STOREFRONT_PRODUCT_FILLS) as StorefrontProductFill[];
/** The types that stand under "Products". */
export const STOREFRONT_PRODUCT_SECTIONS: readonly StorefrontSectionType[] = ["product_rail", ...new Set(Object.values(STOREFRONT_PRODUCT_FILLS))];

/** What fills a section of goods; null for another section. */
export function storefrontProductFillOf(section: StorefrontSection): StorefrontProductFill | null {
  if (section.type === "product_grid" || section.type === "product_rail") return section.settings.source.kind;
  return STOREFRONT_PRODUCT_FILL_IDS.find((fill) => STOREFRONT_PRODUCT_FILLS[fill] === section.type) ?? null;
}

/** Whether goods of this fill stand as one row or as a grid, as the merchant likes. */
export const storefrontFillStandsAsRow = (fill: StorefrontProductFill): boolean => STOREFRONT_PRODUCT_FILLS[fill] === "product_grid";

/** A library entry's key: a section type, or "Products" with its fill (`products.on-sale`, as one row `products.on-sale.row`). */
export const storefrontProductsKey = (fill: StorefrontProductFill, row: boolean): string => `products.${fill}${row && storefrontFillStandsAsRow(fill) ? ".row" : ""}`;

/** The type a library entry adds; null for a key that is none. */
export function storefrontLibraryType(key: string): StorefrontSectionType | null {
  const [entry, fill, row, ...rest] = key.split(".");
  if (entry !== "products") return (STOREFRONT_SECTION_RENDERERS as readonly string[]).includes(key) ? key as StorefrontSectionType : null;
  if (rest.length > 0 || !fill || !Object.hasOwn(STOREFRONT_PRODUCT_FILLS, fill) || (row !== undefined && (row !== "row" || !storefrontFillStandsAsRow(fill as StorefrontProductFill)))) return null;
  return row ? "product_rail" : STOREFRONT_PRODUCT_FILLS[fill as StorefrontProductFill];
}

/** Whether the store has what a fill names (its first category, its first collection). */
export const storefrontFillHasRecords = (fill: StorefrontProductFill, records: StorefrontSampleRecords): boolean =>
  fill === "category" ? records.categoryIds.length > 0 : fill === "collection" || fill === "collections" ? records.collectionIds.length > 0 : true;

/** The new section a library entry adds, as its preview shows it. */
export function storefrontLibrarySample(key: string, id: string, records: StorefrontSampleRecords): StorefrontSection | null {
  const type = storefrontLibraryType(key);
  if (!type) return null;
  const section = storefrontSectionSample(type, id, records) as StorefrontSection;
  if (section.type !== "product_grid" && section.type !== "product_rail") return section;
  const fill = key.split(".")[1] as StorefrontProductFill | undefined;
  const source = fill === undefined || !storefrontFillHasRecords(fill, records) ? section.settings.source
    : fill === "category" ? { kind: fill, categoryId: records.categoryIds[0]! }
      : fill === "collection" ? { kind: fill, collectionId: records.collectionIds[0]! }
        : fill === "products" ? { kind: fill, productIds: [] }
          : { kind: fill as "newest" | "on-sale" | "popular" };
  return { ...section, settings: { ...section.settings, source } } as StorefrontSection;
}
