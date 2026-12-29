// The built-in themes and the question that picks one: "What do you sell?".
// A theme is a way of buying (search and compare, add again and again, look
// and choose); a start is one answer to the question: the theme for those
// goods, and the few values they need beyond the theme's own (a photo shape,
// what stands under a name). Colours come from the logo, never from here.
// templates.ts makes a document of each. The names and words stand here in
// both languages, so the dashboard, an agent and the storefront say the same.

/** Words of the store's own, in the dashboard's two languages. */
export interface StorefrontOwnWords {
  readonly en: string;
  readonly bn: string;
}

/** What a theme or a start is called, and for whom it is. */
export interface StorefrontThemeWords {
  readonly name: StorefrontOwnWords;
  readonly help: StorefrontOwnWords;
}

/** The built-in themes, the default first. */
export const STOREFRONT_TEMPLATE_IDS = ["market", "daily", "simple", "boutique", "one-product"] as const;
export type StorefrontTemplateId = (typeof STOREFRONT_TEMPLATE_IDS)[number];

export const STOREFRONT_TEMPLATE_WORDS: Readonly<Record<StorefrontTemplateId, StorefrontThemeWords>> = {
  market: {
    name: { en: "Market", bn: "মার্কেট" },
    help: { en: "Many kinds of goods, chosen by facts and price", bn: "অনেক রকম পণ্য, তথ্য ও দাম দেখে বাছাই" },
  },
  daily: {
    name: { en: "Daily", bn: "প্রতিদিন" },
    help: { en: "The same things every week: add, add, pay", bn: "প্রতি সপ্তাহের একই জিনিস: চাপুন, চাপুন, দাম দিন" },
  },
  simple: {
    name: { en: "Simple", bn: "সহজ" },
    help: { en: "A few things on one page, for a first shop", bn: "এক পেজে অল্প কিছু জিনিস, প্রথম দোকানের জন্য" },
  },
  boutique: {
    name: { en: "Boutique", bn: "বুটিক" },
    help: { en: "Things chosen by looks: large photos, edge to edge", bn: "চোখে দেখে বাছাই করা জিনিস: বড় ছবি, এপাশ থেকে ওপাশ" },
  },
  "one-product": {
    name: { en: "One product", bn: "একটি পণ্য" },
    help: { en: "One thing you advertise: Buy now goes straight to a one-page order form", bn: "যে একটি পণ্যের বিজ্ঞাপন দেন: এখনই কিনুন চাপলেই এক পেজের অর্ডার ফর্ম" },
  },
};

/** The question a new shop answers. */
export const STOREFRONT_START_QUESTION: StorefrontOwnWords = { en: "What do you sell?", bn: "আপনি কী বিক্রি করেন?" };

interface Start extends StorefrontThemeWords {
  readonly template: StorefrontTemplateId;
}

const start = (template: StorefrontTemplateId, en: string, bn: string, helpEn: string, helpBn: string): Start =>
  ({ template, name: { en, bn }, help: { en: helpEn, bn: helpBn } });

/** Every answer, in the order it is asked; the first of a theme is the theme itself. */
export const STOREFRONT_STARTS = {
  general: start("market", "A bit of everything", "সব রকমের জিনিস", "Household, gifts, gadgets, clothes together", "ঘরের জিনিস, উপহার, গ্যাজেট, কাপড় একসঙ্গে"),
  electronics: start("market", "Phones, computers, machines", "ফোন, কম্পিউটার, যন্ত্র", "Key facts on every card, comparison, instalments", "প্রতি কার্ডে মূল তথ্য, তুলনা, কিস্তি"),
  parts: start("market", "Spare parts, tools, building", "যন্ত্রাংশ, টুলস, নির্মাণসামগ্রী", "Filters first, part numbers under the names", "আগে ফিল্টার, নামের নিচে পার্ট নম্বর"),
  books: start("market", "Books, stationery", "বই, স্টেশনারি", "Tall covers, the author under the title", "লম্বা প্রচ্ছদ, নামের নিচে লেখক"),
  wholesale: start("market", "Wholesale", "পাইকারি", "Rows with prices by quantity, a question by WhatsApp", "সারিতে পরিমাণ অনুযায়ী দাম, হোয়াটসঅ্যাপে প্রশ্ন"),
  grocery: start("daily", "Groceries", "মুদি ও কাঁচাবাজার", "Small cards, one press adds, the sum always in sight", "ছোট কার্ড, এক চাপে কার্টে, মোট দাম সব সময় চোখের সামনে"),
  pharmacy: start("daily", "Medicine, care", "ওষুধ, যত্ন", "Strength and pack under the name", "নামের নিচে মাত্রা ও প্যাক"),
  household: start("daily", "Pets, plants, household", "পোষা প্রাণী, গাছ, ঘরের কাজ", "Square photos of things bought again and again", "বারবার কেনা জিনিসের চৌকো ছবি"),
  small: start("simple", "A few things of my own", "নিজের অল্প কিছু জিনিস", "Up to about 60 things, no categories needed", "প্রায় ৬০টি পর্যন্ত জিনিস, ক্যাটাগরি লাগে না"),
  food: start("simple", "Food, cakes", "খাবার, কেক", "A menu in your own order, words for the cake", "নিজের সাজানো মেনু, কেকের ওপর লেখার ঘর"),
  services: start("simple", "Services", "সেবা", "A price from, how long it takes, no photo needed", "শুরুর দাম, কত সময় লাগে, ছবি লাগে না"),
  codes: start("simple", "Game credit, codes, subscriptions", "গেম ক্রেডিট, কোড, সাবস্ক্রিপশন", "Amounts to press, delivered by e-mail", "পরিমাণ চাপলেই হয়, ই-মেইলে পৌঁছে যায়"),
  tickets: start("simple", "Tickets, courses", "টিকিট, কোর্স", "Day and place under the name", "নামের নিচে দিন ও জায়গা"),
  clothes: start("boutique", "Clothes, sarees", "পোশাক, শাড়ি", "Tall photos, colours on the card", "লম্বা ছবি, কার্ডে রং"),
  shoes: start("boutique", "Shoes, bags, watches", "জুতা, ব্যাগ, ঘড়ি", "Square photos, colours on the card", "চৌকো ছবি, কার্ডে রং"),
  beauty: start("boutique", "Beauty", "বিউটি", "Stars under the name, one press adds", "নামের নিচে তারা, এক চাপে কার্টে"),
  baby: start("boutique", "Baby, toys", "শিশু, খেলনা", "Round corners, square photos", "গোল কোণ, চৌকো ছবি"),
  single: start("one-product", "One product", "একটি পণ্য", "The product is the home page, Buy now goes straight to a one-page order form", "পণ্যটিই হোমপেজ, এখনই কিনুন চাপলেই এক পেজের অর্ডার ফর্ম"),
} as const satisfies Record<string, Start>;
export type StorefrontStartId = keyof typeof STOREFRONT_STARTS;
export const STOREFRONT_START_IDS = Object.keys(STOREFRONT_STARTS) as [StorefrontStartId, ...StorefrontStartId[]];

/** The theme a start belongs to. */
export function storefrontStartTemplate(id: StorefrontStartId): StorefrontTemplateId {
  return STOREFRONT_STARTS[id].template;
}

/** A theme's starts, the theme itself first. */
export function storefrontTemplateStarts(template: StorefrontTemplateId): StorefrontStartId[] {
  return STOREFRONT_START_IDS.filter((id) => STOREFRONT_STARTS[id].template === template);
}
