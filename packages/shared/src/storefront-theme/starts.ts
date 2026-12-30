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
export const STOREFRONT_TEMPLATE_IDS = ["bazaar", "studio", "nest", "volt"] as const;
export type StorefrontTemplateId = (typeof STOREFRONT_TEMPLATE_IDS)[number];

export const STOREFRONT_TEMPLATE_WORDS: Readonly<Record<StorefrontTemplateId, StorefrontThemeWords>> = {
  bazaar: {
    name: { en: "Bazaar", bn: "বাজার" },
    help: { en: "Many goods and offers, found by search, facts and price", bn: "অনেক পণ্য ও অফার: খুঁজে, তথ্য ও দাম দেখে কেনা" },
  },
  studio: {
    name: { en: "Studio", bn: "স্টুডিও" },
    help: { en: "Large photos from edge to edge, few words", bn: "এপাশ থেকে ওপাশ বড় ছবি, অল্প কথা" },
  },
  nest: {
    name: { en: "Nest", bn: "নীড়" },
    help: { en: "Warm and calm: home, care, food, gifts", bn: "উষ্ণ ও শান্ত: ঘর, যত্ন, খাবার, উপহার" },
  },
  volt: {
    name: { en: "Volt", bn: "ভোল্ট" },
    help: { en: "Dark and clear: tech, sport, games", bn: "গাঢ় ও স্পষ্ট: প্রযুক্তি, খেলা, গেম" },
  },
};

/** The question a new shop answers. */
export const STOREFRONT_START_QUESTION: StorefrontOwnWords = { en: "What do you sell?", bn: "আপনি কী বিক্রি করেন?" };

interface Start extends StorefrontThemeWords {
  readonly template: StorefrontTemplateId;
  /** What such a shop sells, for the question. */
  readonly sells: StorefrontOwnWords;
}

const start = (template: StorefrontTemplateId, en: string, bn: string, helpEn: string, helpBn: string, sellsEn: string, sellsBn: string): Start =>
  ({ template, name: { en, bn }, help: { en: helpEn, bn: helpBn }, sells: { en: sellsEn, bn: sellsBn } });

/** The ready looks, in the order they are shown; the first of a theme is the theme itself. */
export const STOREFRONT_STARTS = {
  bazaar: start("bazaar", "Bazaar", "বাজার", "White boxes, marigold buttons, everything on the card", "সাদা বাক্স, গাঁদা রঙের বোতাম, কার্ডেই সব তথ্য", "Phones, gadgets, a bit of everything", "ফোন, গ্যাজেট, সব রকমের জিনিস"),
  studio: start("studio", "Studio", "স্টুডিও", "Photo to photo, black and white, capitals", "ছবির পাশে ছবি, সাদা-কালো", "Clothes, bags, shoes", "পোশাক, ব্যাগ, জুতা"),
  nest: start("nest", "Nest", "নীড়", "Cream, a soft serif, round corners", "ক্রিম রং, নরম অক্ষর, গোল কোণ", "Home, furniture, lamps, baby", "ঘর, আসবাব, বাতি, শিশু"),
  volt: start("volt", "Volt", "ভোল্ট", "Nearly black with one bright lime", "প্রায় কালো, সঙ্গে উজ্জ্বল লেবু রং", "Tech, tools, sport, cars", "প্রযুক্তি, যন্ত্র, খেলা, গাড়ি"),
  fresh: start("bazaar", "Fresh", "তাজা", "Many small goods, round letters, leaf green", "অনেক ছোট পণ্য, গোল অক্ষর, পাতা-সবুজ", "Groceries, medicine, household", "মুদি, ওষুধ, ঘরের জিনিস"),
  street: start("studio", "Street", "স্ট্রিট", "Heavy capitals, a black header, one hot orange", "ভারী বড় অক্ষর, কালো হেডার, একটি গরম কমলা", "Sneakers, streetwear", "স্নিকার্স, স্ট্রিটওয়্যার"),
  glow: start("nest", "Glow", "আভা", "Blush and plum, words in the middle", "হালকা গোলাপি ও বেগুনি-লাল, মাঝখানে লেখা", "Beauty, skin, perfume", "প্রসাধনী, ত্বক, সুগন্ধি"),
  day: start("volt", "Volt day", "ভোল্ট দিন", "White, wide letters, black pills", "সাদা, চওড়া অক্ষর, কালো গোল বোতাম", "One strong product, or a few", "একটি বা অল্প কয়েকটি বিশেষ পণ্য"),
  shelf: start("bazaar", "Shelf", "তাক", "Rows with facts, tall covers, old red", "তথ্যসহ সারি, লম্বা প্রচ্ছদ, পুরোনো লাল", "Books, parts, wholesale", "বই, যন্ত্রাংশ, পাইকারি"),
  atelier: start("studio", "Atelier", "আতেলিয়ে", "Ivory, a quiet serif, thin lines", "হাতির দাঁতের সাদা, শান্ত অক্ষর, সরু রেখা", "Jewellery, watches, sarees", "গয়না, ঘড়ি, শাড়ি"),
  pantry: start("nest", "Pantry", "ভাঁড়ার", "Butter yellow, bottle green, round letters", "মাখন-হলুদ, গাঢ় সবুজ, গোল অক্ষর", "Food, cakes, spices, tea", "খাবার, কেক, মসলা, চা"),
  arcade: start("volt", "Arcade", "আর্কেড", "Violet in the dark, heavy letters", "অন্ধকারে বেগুনি, ভারী অক্ষর", "Games, credit, codes", "গেম, ক্রেডিট, কোড"),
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
