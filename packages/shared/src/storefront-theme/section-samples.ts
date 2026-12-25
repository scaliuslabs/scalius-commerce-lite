// What a new section and a new block start with, so nothing a merchant adds
// arrives empty: the store's own newest pictures and categories, and plain
// starter words in the store's language that say what to write. A sample
// never invents a fact about the store: a review, an answer or a delivery
// promise is a prompt, not a claim. The section library previews the same
// sample the editor adds.
import { STOREFRONT_COLLECTIONS_LIMIT, STOREFRONT_DEFAULT_FOCAL_POINT, storefrontSectionDefault, type StorefrontSectionOf, type StorefrontSectionType } from "./sections";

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
    story: ["আমাদের কথা", "আপনি কে, কী বিক্রি করেন আর ক্রেতা কেন ভরসা করবেন, তা লিখুন।"],
    columns: [["মান", "কীভাবে প্রোডাক্ট বাছেন বা বানান, লিখুন।"], ["ডেলিভারি", "কোথায় ও কত দিনে ডেলিভারি দেন, লিখুন।"], ["সাহায্য", "ক্রেতা কীভাবে যোগাযোগ করবেন, লিখুন।"]],
    quote: ["এখানে একজন ক্রেতার নিজের কথা বসান।", "ক্রেতার নাম"],
    cards: ["নতুন প্রোডাক্ট", "ছাড়ে", "বেস্ট সেলার", "উপহার"],
    faq: [["কীভাবে অর্ডার করব?", "আপনার স্টোরে অর্ডার করার নিয়ম লিখুন।"], ["ডেলিভারি পেতে কত দিন লাগে?", "ডেলিভারির সময় ও এলাকা লিখুন।"], ["প্রোডাক্ট কি ফেরত দেওয়া যায়?", "ফেরত দেওয়ার নিয়ম লিখুন।"]],
    row: ["উপাদান", "সুতি"],
    point: ["কেন এখানে কিনবেন", "অল্প কথায় লিখুন"],
    links: [["অর্ডার ট্র্যাক করুন", "পার্সেল কোথায় আছে দেখুন", "/track-order"], ["সব প্রোডাক্ট", "স্টোরের সবকিছু দেখুন", SHOP_LINK]],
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
