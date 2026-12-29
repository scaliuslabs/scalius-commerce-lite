// The ready-made layouts: data, the same in every theme. Each states whom it is
// for and only what it changes of the theme's own default (layouts.ts,
// `completeStorefrontLayout`), so it keeps the theme's look wherever it is
// used. To add one, add an entry: its id never changes, since products,
// listings, pages and posts name it.
import type { StorefrontReadyLayout } from "./layouts";

export const STOREFRONT_READY_LAYOUTS: readonly StorefrontReadyLayout[] = [
  // ── Products ──
  {
    id: "facts", kind: "product",
    name: { en: "Facts", bn: "তথ্য" },
    for: { en: "Goods people compare: electronics, tools, parts", bn: "যেসব পণ্য মানুষ তুলনা করে কেনে: ইলেকট্রনিকস, যন্ত্রপাতি" },
    product: {
      gallery: { variant: "thumbs-below", settings: {} },
      buyBox: { variant: "classic", settings: { cta: "row", features: true, details: "below", emi: true, whatsapp: false } },
      below: ["key_attributes", "spec_table", "description", "content_blocks", "reviews", "compare_similar", "related"],
      fewFacts: { below: 3, use: "quick" },
    },
  },
  {
    id: "quick", kind: "product",
    name: { en: "Quick", bn: "ঝটপট" },
    for: { en: "Small things bought without reading: refills, cables, gift cards", bn: "পড়া ছাড়াই কেনা হয় এমন ছোট জিনিস: রিফিল, ক্যাবল, গিফট কার্ড" },
    suits: ["gift_card"],
    product: {
      gallery: { variant: "thumbs-below", settings: {} },
      buyBox: { variant: "classic", settings: { cta: "row", features: false, details: "buy-box", emi: false, whatsapp: false } },
      below: ["related"],
    },
  },
  {
    id: "looks", kind: "product",
    name: { en: "Looks", bn: "ছবি আগে" },
    for: { en: "Things chosen by eye: clothes, shoes, jewellery", bn: "চোখে দেখে বাছাই করা জিনিস: পোশাক, জুতা, গয়না" },
    product: {
      gallery: { variant: "image-grid", settings: {} },
      buyBox: { variant: "classic", settings: { cta: "stack", features: false, details: "buy-box", emi: false, whatsapp: false } },
      below: ["spec_table", "content_blocks", "policies", "reviews", "related"],
    },
  },
  {
    id: "stage", kind: "product",
    name: { en: "Stage", bn: "মঞ্চ" },
    for: { en: "One dear thing with a story: furniture, a new phone", bn: "গল্পসহ একটি দামি জিনিস: আসবাব, নতুন ফোন" },
    product: {
      gallery: { variant: "stacked", settings: {} },
      buyBox: { variant: "classic", settings: { cta: "stack", features: true, details: "buy-box", emi: false, whatsapp: true } },
      below: ["content_blocks", "spec_table", "reviews", "policies", "related"],
    },
  },
  {
    id: "order", kind: "product",
    name: { en: "Order", bn: "অর্ডার" },
    for: { en: "One product you advertise", bn: "যে একটি পণ্যের বিজ্ঞাপন দেন" },
    product: {
      gallery: { variant: "thumbs-below", settings: {} },
      buyBox: { variant: "classic", settings: { cta: "stack", features: true, details: "below", emi: false, whatsapp: true } },
      below: ["content_blocks", "reviews", "description", "spec_table", "policies"],
    },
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
  {
    id: "one-page", kind: "collection",
    name: { en: "One page", bn: "এক পেজ" },
    for: { en: "The whole shop in its groups, up to about 60 things", bn: "পুরো দোকান ভাগ করে সাজানো, প্রায় ৬০টি পর্যন্ত জিনিস" },
    listing: { layout: { variant: "one-page", settings: {} } },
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
