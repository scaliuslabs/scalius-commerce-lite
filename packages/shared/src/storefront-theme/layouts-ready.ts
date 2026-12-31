// The ready-made layouts: data, the same in every theme. Each states whom it is
// for and only what it changes of the theme's own default (layouts.ts,
// `completeStorefrontLayout`), so it keeps the theme's look wherever it is
// used. To add one, add an entry: its id never changes, since products,
// listings, pages and posts name it.
import type { StorefrontReadyLayout } from "./layout-shape";

export const STOREFRONT_READY_LAYOUTS: readonly StorefrontReadyLayout[] = [
  // ── Products ──
  {
    id: "facts", kind: "product",
    name: { en: "Facts", bn: "তথ্য" },
    for: { en: "Goods people compare: electronics, tools, parts", bn: "যেসব পণ্য মানুষ তুলনা করে কেনে: ইলেকট্রনিকস, যন্ত্রপাতি" },
    product: { photos: "below", width: "half", facts: "table", details: "tabs", detailsAt: "below", buttons: "side", amount: "above" },
  },
  {
    id: "looks", kind: "product",
    name: { en: "Photos", bn: "ছবি আগে" },
    for: { en: "Things chosen by eye: clothes, shoes, jewellery", bn: "চোখে দেখে বাছাই করা জিনিস: পোশাক, জুতা, গয়না" },
    product: { photos: "grid", width: "large", facts: "none", details: "open", detailsAt: "beside", buttons: "one", amount: "cart" },
  },
  {
    id: "order", kind: "product",
    name: { en: "Order", bn: "অর্ডার" },
    for: { en: "One product you advertise", bn: "যে একটি পণ্যের বিজ্ঞাপন দেন" },
    product: { photos: "slider", width: "half", facts: "signs", details: "open", detailsAt: "below", buttons: "one", buyNow: true, amount: "beside", sum: true, bar: "both" },
  },
  // ── Listings ──
  {
    id: "pictures", kind: "collection",
    name: { en: "Pictures", bn: "ছবি" },
    for: { en: "Goods told apart by sight", bn: "যেসব পণ্য দেখেই চেনা যায়" },
    listing: { layout: { variant: "pictures", settings: {} } },
  },
  {
    id: "rows", kind: "collection",
    name: { en: "Rows", bn: "সারি" },
    for: { en: "Goods told apart by facts", bn: "যেসব পণ্য তথ্য দেখে চেনা যায়" },
    listing: { layout: { variant: "rows", settings: {} } },
  },
  {
    id: "overview", kind: "collection",
    name: { en: "Overview", bn: "এক নজরে" },
    for: { en: "A main category with several categories in it", bn: "ভেতরে কয়েকটি ক্যাটাগরি আছে এমন মূল ক্যাটাগরি" },
    listing: { layout: { variant: "overview", settings: {} } },
  },
  // ── Pages ──
  {
    id: "text", kind: "page",
    name: { en: "Text", bn: "লেখা" },
    for: { en: "Rules, sizes, a short \"about us\"", bn: "নিয়মকানুন, মাপ, ছোট \"আমাদের কথা\"" },
    page: { width: "text", image: "inside", headings: "open", contents: true },
  },
  {
    id: "questions", kind: "page",
    name: { en: "Questions", bn: "প্রশ্নোত্তর" },
    for: { en: "Delivery, returns, payment: each heading opens its answer", bn: "ডেলিভারি, ফেরত, পেমেন্ট: প্রতিটি শিরোনাম চাপলে উত্তর খোলে" },
    page: { width: "text", image: "none", headings: "folded", contents: false },
  },
  {
    id: "story", kind: "page",
    name: { en: "Story", bn: "গল্প" },
    for: { en: "Who makes it and how, with a large photo", bn: "কে বানায়, কীভাবে বানায়, বড় ছবিসহ" },
    page: { width: "text", image: "edge", headings: "open", contents: false },
  },
  // ── Posts ──
  {
    id: "article", kind: "post",
    name: { en: "Article", bn: "লেখা" },
    for: { en: "News and short posts", bn: "খবর ও ছোট লেখা" },
    post: { width: "text", image: "wide", headings: "open", contents: false, byline: true },
  },
  {
    id: "guide", kind: "post",
    name: { en: "Guide", bn: "গাইড" },
    for: { en: "\"Which one do I buy?\", with a list of contents", bn: "\"কোনটা কিনব?\", সূচিপত্রসহ" },
    post: { width: "text", image: "inside", headings: "open", contents: true, byline: true },
  },
];
