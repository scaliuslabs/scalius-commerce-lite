import { defineMessages } from "./index";

/** A layout's place in every form (LayoutField). */
export const layoutMessages = defineMessages({
  en: {
    layout: "Layout",
    ownPage: "This page",
    productsLayout: "Layout of its products",
    productsLayoutHelp: "For every product in here and in its subcategories, unless a product has its own.",
    loadFailed: "Your layouts did not load.",
  },
  bn: {
    layout: "লেআউট",
    ownPage: "এই পেজ",
    productsLayout: "এর পণ্যগুলোর লেআউট",
    productsLayoutHelp: "এই ক্যাটাগরি ও এর সাবক্যাটাগরির সব পণ্যের জন্য, যদি না কোনো পণ্যের নিজের লেআউট থাকে।",
    loadFailed: "লেআউটগুলো লোড হয়নি।",
  },
});

/** The choice of a layout itself, and what shoppers see with it (LayoutChoice). */
export const layoutChoiceMessages = defineMessages({
  en: {
    sameAsCategory: "Same as its category",
    sameAsParent: "Same as the category above",
    themeDefault: "Theme default",
    yours: "Yours",
    ready: "Ready-made",
    fromCategory: "From the category {name}",
    fromKind: "Fits this kind of product",
    fromTheme: "What your theme uses",
    draftOnly: "Shoppers see it once you publish your theme.",
    gone: "{name} is no longer in your theme. Shoppers see {other}.",
    goneOption: "{name} (removed)",
    seeInShop: "See it in the shop",
    previewFailed: "The preview did not open. Allow pop-ups for this site and try again.",
  },
  bn: {
    sameAsCategory: "ক্যাটাগরির মতোই",
    sameAsParent: "উপরের ক্যাটাগরির মতোই",
    themeDefault: "থিমের ডিফল্ট",
    yours: "আপনার",
    ready: "তৈরি করা",
    fromCategory: "{name} ক্যাটাগরি থেকে",
    fromKind: "এ ধরনের পণ্যের জন্য মানানসই",
    fromTheme: "আপনার থিম যা ব্যবহার করে",
    draftOnly: "থিম প্রকাশ করলে কাস্টমাররা এটি দেখবেন।",
    gone: "{name} আর আপনার থিমে নেই। কাস্টমাররা {other} দেখছেন।",
    goneOption: "{name} (সরানো হয়েছে)",
    seeInShop: "দোকানে দেখুন",
    previewFailed: "প্রিভিউ খোলেনি। এই সাইটের পপ-আপ চালু করে আবার চেষ্টা করুন।",
  },
});
