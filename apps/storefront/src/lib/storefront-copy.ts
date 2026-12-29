// The storefront's own words (English and Bangla) for the shared UI
// primitives (components/ui: Price, Badge, Stock, Rating, SectionHeader)
// and the product card. One catalogue, keyed by the store's language: the
// active checkout language's base code (the layout's
// `storefrontCopy.languageCode`), so a Bangla store never mixes English
// chrome into its pages. Slices that move more strings here add keys to
// both languages; the test fails when one language lacks a key.
import type { ProductCondition } from "@scalius/shared/product-condition";
import { CHROME_BN, CHROME_EN, type ChromeCopy } from "./chrome-copy";
import { SEARCH_PALETTE_BN, SEARCH_PALETTE_EN, type SearchPaletteCopy } from "./search-palette-copy";
import { SIGN_IN_BN, SIGN_IN_EN, type SignInCopy } from "./sign-in-copy";

import { priceCopy, type PriceCopy } from "./price-copy";
import type { StorefrontLanguage } from "./storefront-language";
export { storefrontLanguage, type StorefrontLanguage } from "./storefront-language";

export interface StorefrontCopy {
  price: PriceCopy;
  badge: { soldOut: string; new: string };
  stock: {
    inStock: string;
    /** `count` in the page's digits. */
    low: (count: string) => string;
    soldOut: string;
    preOrder: string;
  };
  rating: {
    /** The whole rating for screen readers. */
    summary: (average: string, count: string, reviews: number) => string;
  };
  card: {
    addToCart: string;
    /** On a wide row's button. */
    add: string;
    chooseOptions: string;
    /** The stepper on a card, and what the button says of the number it holds ("2 in the cart"). */
    less: string;
    more: string;
    remove: string;
    inside: (count: string) => string;
    colours: (names: string) => string;
    /** "+2" after the swatches, and its words (`count` in the page's digits). */
    moreColours: (count: string, colours: number) => string;
    /** The saved product condition, as the card's detail line names it. */
    condition: Record<ProductCondition, string>;
    /** The delivery line an app's card may show (its projection). */
    freeDelivery: string;
    deliveryFrom: (fee: string) => string;
    /** The visually hidden heading over a grid of cards. */
    products: string;
  };
  section: {
    viewAll: string;
  };
  /** A product placed in a page or an article (the [product] shortcode). */
  productEmbed: {
    buyNow: string;
    /** Shown only in a theme preview, where a shortcode names a product the store does not have. */
    missingProduct: (reference: string) => string;
  };
  /** The short page a Buy now link shows while it adds the item and opens checkout (/buy/<slug>). */
  quickBuy: { title: string; preparing: string; failed: string; continue: string };
  /** Header, menus, drawers and footer (chrome-copy.ts). */
  chrome: ChromeCopy;
  /** The search palette (search-palette-copy.ts). */
  searchPalette: SearchPaletteCopy;
  /** The sign-in dialog (sign-in-copy.ts). */
  signIn: SignInCopy;
  /** The home page's sections, hero and carousels. */
  home: {
    /** Theme editor only: a section that draws nothing until the merchant fills it. */
    emptyHero: { title: string; text: string };
    emptySection: { title: string; text: string };
    /** Theme editor only: a section that reads store data the store has none of yet, and what it needs. */
    emptyData: { title: string; text: Record<"products" | "categories" | "brands" | "delivery" | "data", string> };
    /** The whole shop on one page, and a shop that has nothing yet. */
    shop: { groups: string; more: string; find: string; none: string; soon: string; soonAsk: string };
    featured: string;
    slideOf: (position: number, total: number) => string;
    goToSlide: (position: number) => string;
    previousSlide: string;
    nextSlide: string;
    pauseSlides: string;
    playSlides: string;
    banner: (position: number) => string;
    promotion: (position: number) => string;
    promotions: string;
    whyShop: string;
    notices: string;
    aboutStore: string;
    shopByCategory: string;
    viewMore: string;
    shopAll: string;
    newArrivals: string;
    onSale: string;
    popular: string;
    moreToExplore: string;
    endsIn: string;
    endsOn: (date: string) => string;
    previousProducts: (title: string) => string;
    nextProducts: (title: string) => string;
    previousBrands: (title: string) => string;
    nextBrands: (title: string) => string;
    shopByBrand: string;
    playVideo: (title: string) => string;
    questions: string;
    ourStory: string;
    highlights: string;
    customersSay: string;
    storeServices: string;
    shopBy: string;
    loadMore: string;
  };
}

const EN: StorefrontCopy = {
  price: priceCopy("en"),
  badge: { soldOut: "Sold out", new: "New" },
  stock: {
    inStock: "In stock",
    low: (count) => `Only ${count} left`,
    soldOut: "Sold out",
    preOrder: "Pre-order",
  },
  rating: {
    summary: (average, count, reviews) => `Rated ${average} out of 5 from ${count} ${reviews === 1 ? "review" : "reviews"}`,
  },
  card: {
    addToCart: "Add to cart",
    add: "Add",
    chooseOptions: "Choose options",
    less: "One less",
    more: "One more",
    remove: "Take it out",
    inside: (count) => `${count} in the cart`,
    colours: (names) => `Colours: ${names}`,
    moreColours: (count, colours) => `${count} more ${colours === 1 ? "colour" : "colours"}`,
    condition: { new: "New", refurbished: "Refurbished", used: "Used" },
    freeDelivery: "Free delivery",
    deliveryFrom: (fee) => `Delivery from ${fee}`,
    products: "Products",
  },
  section: {
    viewAll: "All",
  },
  productEmbed: {
    buyNow: "Buy now",
    missingProduct: (reference) => `This page names a product the store does not have ("${reference}"). Buyers see nothing here: fix or remove the [product] shortcode.`,
  },
  quickBuy: {
    title: "Adding to cart…",
    preparing: "Adding to cart and preparing checkout…",
    failed: "Could not prepare quick buy. Returning to cart…",
    continue: "Continue to checkout",
  },
  chrome: CHROME_EN,
  searchPalette: SEARCH_PALETTE_EN,
  signIn: SIGN_IN_EN,
  home: {
    emptyHero: {
      title: "Your banner appears here",
      text: "Without slides it shows your newest product with a photo. Add a photo to a product, or a slide in this section's settings.",
    },
    emptySection: {
      title: "This section has nothing to show yet",
      text: "Buyers don't see it until you add its content in this section's settings.",
    },
    emptyData: {
      title: "Nothing from your store to show here yet",
      text: {
        products: "This section shows your products. Buyers see it once there are published products for it to show.",
        categories: "This section shows the categories it names. Buyers see it once enough of them are published.",
        brands: "This section shows your brands. Buyers see it once enough published brands have products.",
        delivery: "This strip shows your delivery terms. Buyers see it once a delivery method is set up.",
        data: "This section shows your store's own data. Buyers see it once there is some for it to show.",
      },
    },
    shop: { groups: "What we sell", more: "More", find: "Search this shop", none: "Nothing here for “{words}”. Try another word.", soon: "Opening soon.", soonAsk: "Opening soon. Ask us anything meanwhile." },
    featured: "Featured",
    slideOf: (position, total) => `${position} of ${total}`,
    goToSlide: (position) => `Go to slide ${position}`,
    previousSlide: "Previous slide",
    nextSlide: "Next slide",
    pauseSlides: "Pause slideshow",
    playSlides: "Play slideshow",
    banner: (position) => `Banner ${position}`,
    promotion: (position) => `Promotion ${position}`,
    promotions: "Promotions",
    whyShop: "Why shop with us",
    notices: "Store notices",
    aboutStore: "About the store",
    shopByCategory: "Shop by category",
    viewMore: "View more",
    shopAll: "Shop all",
    newArrivals: "New arrivals",
    onSale: "On sale",
    popular: "Popular right now",
    moreToExplore: "More to explore",
    endsIn: "Ends in",
    endsOn: (date) => `Ends ${date}`,
    previousProducts: (title) => `Previous products in ${title}`,
    nextProducts: (title) => `Next products in ${title}`,
    previousBrands: (title) => `Previous brands in ${title}`,
    nextBrands: (title) => `Next brands in ${title}`,
    shopByBrand: "Shop by brand",
    playVideo: (title) => title ? `Play video: ${title}` : "Play video",
    questions: "Questions and answers",
    ourStory: "Our story",
    highlights: "Highlights",
    customersSay: "What customers say",
    storeServices: "Store services",
    shopBy: "Shop by",
    loadMore: "Load more",
  },
};

const BN: StorefrontCopy = {
  price: priceCopy("bn"),
  badge: { soldOut: "স্টক শেষ", new: "নতুন" },
  stock: {
    inStock: "স্টকে আছে",
    low: (count) => `মাত্র ${count}টি বাকি`,
    soldOut: "স্টক শেষ",
    preOrder: "প্রি-অর্ডার",
  },
  rating: {
    summary: (average, count) => `৫-এর মধ্যে ${average} রেটিং, ${count}টি রিভিউ`,
  },
  card: {
    addToCart: "কার্টে যোগ করুন",
    add: "যোগ করুন",
    chooseOptions: "অপশন বেছে নিন",
    less: "একটি কমান",
    more: "আরও একটি",
    remove: "সরিয়ে দিন",
    inside: (count) => `কার্টে ${count}টি`,
    colours: (names) => `রং: ${names}`,
    moreColours: (count) => `আরও ${count}টি রং`,
    condition: { new: "নতুন", refurbished: "রিফার্বিশড", used: "ব্যবহৃত" },
    freeDelivery: "ফ্রি ডেলিভারি",
    deliveryFrom: (fee) => `ডেলিভারি ${fee} থেকে`,
    products: "পণ্যসমূহ",
  },
  section: {
    viewAll: "সব দেখুন",
  },
  productEmbed: {
    buyNow: "এখনই কিনুন",
    missingProduct: (reference) => `এই পেজে এমন একটি পণ্যের নাম আছে যা স্টোরে নেই ("${reference}")। কাস্টমাররা এখানে কিছু দেখবেন না: পণ্যের শর্টকোডটি ঠিক করুন বা মুছে দিন।`,
  },
  quickBuy: {
    title: "কার্টে যোগ হচ্ছে…",
    preparing: "কার্টে যোগ করে চেকআউট প্রস্তুত করা হচ্ছে…",
    failed: "এখনই কেনা প্রস্তুত করা যায়নি। কার্টে ফিরে যাওয়া হচ্ছে…",
    continue: "চেকআউটে যান",
  },
  chrome: CHROME_BN,
  searchPalette: SEARCH_PALETTE_BN,
  signIn: SIGN_IN_BN,
  home: {
    emptyHero: {
      title: "আপনার ব্যানার এখানে দেখাবে",
      text: "স্লাইড না থাকলে এখানে ছবিসহ আপনার নতুন পণ্যটি দেখায়। পণ্যে ছবি দিন, অথবা এই সেকশনের সেটিংসে একটি স্লাইড যোগ করুন।",
    },
    emptySection: {
      title: "এই সেকশনে এখনো দেখানোর কিছু নেই",
      text: "এই সেকশনের সেটিংসে কনটেন্ট যোগ না করা পর্যন্ত কাস্টমাররা এটি দেখবেন না।",
    },
    emptyData: {
      title: "আপনার স্টোর থেকে এখানে দেখানোর মতো এখনো কিছু নেই",
      text: {
        products: "এই সেকশনে আপনার পণ্য দেখায়। প্রকাশিত পণ্য থাকলে তবেই কাস্টমাররা এটি দেখবেন।",
        categories: "এই সেকশনে বাছাই করা ক্যাটাগরিগুলো দেখায়। যথেষ্ট ক্যাটাগরি প্রকাশিত হলে তবেই কাস্টমাররা এটি দেখবেন।",
        brands: "এই সেকশনে আপনার ব্র্যান্ড দেখায়। পণ্যসহ যথেষ্ট প্রকাশিত ব্র্যান্ড থাকলে তবেই কাস্টমাররা এটি দেখবেন।",
        delivery: "এই স্ট্রিপে আপনার ডেলিভারির শর্ত দেখায়। একটি ডেলিভারি পদ্ধতি চালু হলে তবেই কাস্টমাররা এটি দেখবেন।",
        data: "এই সেকশনে আপনার স্টোরের নিজস্ব তথ্য দেখায়। দেখানোর মতো তথ্য থাকলে তবেই কাস্টমাররা এটি দেখবেন।",
      },
    },
    shop: { groups: "আমরা যা বিক্রি করি", more: "আরও", find: "এই দোকানে খুঁজুন", none: "“{words}” এর কিছু এখানে নেই। অন্য শব্দে খুঁজুন।", soon: "শিগগিরই আসছি।", soonAsk: "শিগগিরই আসছি। এর মধ্যে যা জানার, জিজ্ঞেস করুন।" },
    featured: "বিশেষ আয়োজন",
    slideOf: (position, total) => `${total}-এর ${position} নম্বর`,
    goToSlide: (position) => `${position} নম্বর স্লাইডে যান`,
    previousSlide: "আগের স্লাইড",
    nextSlide: "পরের স্লাইড",
    pauseSlides: "স্লাইডশো থামান",
    playSlides: "স্লাইডশো চালান",
    banner: (position) => `ব্যানার ${position}`,
    promotion: (position) => `প্রচার ${position}`,
    promotions: "অফার",
    whyShop: "কেন আমাদের থেকে কিনবেন",
    notices: "স্টোরের জানানি",
    aboutStore: "স্টোর সম্পর্কে",
    shopByCategory: "ক্যাটাগরি অনুযায়ী কিনুন",
    viewMore: "আরও দেখুন",
    shopAll: "সব কিনুন",
    newArrivals: "নতুন পণ্য",
    onSale: "ছাড়ে পণ্য",
    popular: "এখন জনপ্রিয়",
    moreToExplore: "আরও দেখুন",
    endsIn: "শেষ হতে বাকি",
    endsOn: (date) => `শেষ ${date}`,
    previousProducts: (title) => `${title}: আগের পণ্য`,
    nextProducts: (title) => `${title}: পরের পণ্য`,
    previousBrands: (title) => `${title}: আগের ব্র্যান্ড`,
    nextBrands: (title) => `${title}: পরের ব্র্যান্ড`,
    shopByBrand: "ব্র্যান্ড অনুযায়ী কিনুন",
    playVideo: (title) => title ? `ভিডিও চালান: ${title}` : "ভিডিও চালান",
    questions: "প্রশ্ন ও উত্তর",
    ourStory: "আমাদের গল্প",
    highlights: "বিশেষত্ব",
    customersSay: "কাস্টমাররা যা বলেন",
    storeServices: "স্টোরের সেবা",
    shopBy: "ধরন অনুযায়ী কিনুন",
    loadMore: "আরও পণ্য দেখুন",
  },
};

const COPY: Record<StorefrontLanguage, StorefrontCopy> = { en: EN, bn: BN };

export function storefrontCopy(language: StorefrontLanguage): StorefrontCopy {
  return COPY[language];
}
