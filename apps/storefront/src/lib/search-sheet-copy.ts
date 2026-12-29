// The words of the search that opens over a page (components/search/SearchSheet.astro, lib/search-answers.ts) in English
// and Bangla. `storefront-copy.ts` carries this catalogue as its `searchSheet` entry. Whole phrases take their parts as
// arguments, never concatenated. Counts arrive in the page's digits.

export interface SearchSheetCopy {
  field: string;
  close: string;
  clear: string;
  recent: string;
  forget: (query: string) => string;
  categories: string;
  /** The first row: every result of what was typed. */
  allFor: (query: string) => string;
  /** The same where the shop corrected the word. */
  allForInstead: (corrected: string, query: string) => string;
  none: (query: string) => string;
  category: string;
  page: string;
  article: string;
  failed: string;
  again: string;
  /** Read out once answers stand: "6 products". */
  found: (count: string, one: boolean) => string;
}

export const SEARCH_SHEET_EN: SearchSheetCopy = {
  field: "Search products",
  close: "Close search",
  clear: "Clear",
  recent: "Your last searches",
  forget: (query) => `Forget “${query}”`,
  categories: "Categories",
  allFor: (query) => `All results for “${query}”`,
  allForInstead: (corrected, query) => `All results for “${corrected}”, not “${query}”`,
  none: (query) => `Nothing found for “${query}”. Try another word, or look here:`,
  category: "Category",
  page: "Page",
  article: "Article",
  failed: "The shop did not answer.",
  again: "Try again",
  found: (count, one) => `${count} ${one ? "product" : "products"}`,
};

export const SEARCH_SHEET_BN: SearchSheetCopy = {
  field: "পণ্য খুঁজুন",
  close: "খোঁজ বন্ধ করুন",
  clear: "মুছুন",
  recent: "আপনার শেষ খোঁজগুলো",
  forget: (query) => `“${query}” মুছে দিন`,
  categories: "ক্যাটাগরি",
  allFor: (query) => `“${query}”-এর সব ফলাফল`,
  allForInstead: (corrected, query) => `“${query}” নয়, “${corrected}”-এর সব ফলাফল`,
  none: (query) => `“${query}”-এর কিছু পাওয়া যায়নি। অন্য শব্দে খুঁজুন, বা এখানে দেখুন:`,
  category: "ক্যাটাগরি",
  page: "পেজ",
  article: "লেখা",
  failed: "দোকান থেকে উত্তর আসেনি।",
  again: "আবার চেষ্টা করুন",
  found: (count) => `${count}টি পণ্য`,
};
