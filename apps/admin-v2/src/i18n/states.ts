import { defineMessages } from "./index";

/**
 * The state views every screen shares (components/admin/states): empty,
 * filtered, error, offline, read-only. One catalog, so the same situation
 * reads the same everywhere. The error view is in every first download, so
 * these words are too; not found and no access have their own (no-page.ts).
 */
export const statesMessages = defineMessages({
  en: {
    emptyHelp: "Questions? Ask the community.",
    filteredTitle: "No results match these filters",
    filteredBody: "Try changing the filters or the search words.",
    clearFilters: "Clear filters",
    reload: "Reload",
    copyDetails: "Copy details",
    copied: "Copied",
    copyFailed: "Couldn't copy. Select it and copy it yourself.",
    loadTitle: "Couldn't load {what}",
    pageTitle: "This page didn't load",
    updatedTitle: "Scalius was updated",
    readOnly: "You can view this page but not change it.",
    askOwnerEdit: "Ask the store owner if you need to make changes.",
    askNamedEdit: "Ask {name} if you need to make changes.",
  },
  bn: {
    emptyHelp: "প্রশ্ন আছে? কমিউনিটিকে জিজ্ঞাসা করুন।",
    filteredTitle: "এই ফিল্টারে কিছু মেলেনি",
    filteredBody: "ফিল্টার বা খোঁজার শব্দ বদলে দেখুন।",
    clearFilters: "ফিল্টার মুছুন",
    reload: "রিলোড করুন",
    copyDetails: "বিস্তারিত কপি করুন",
    copied: "কপি হয়েছে",
    copyFailed: "কপি করা যায়নি। নিজে সিলেক্ট করে কপি করুন।",
    loadTitle: "{what} লোড করা যায়নি",
    pageTitle: "পেজটি লোড হয়নি",
    updatedTitle: "Scalius আপডেট হয়েছে",
    readOnly: "আপনি এই পেজটি দেখতে পারবেন, কিন্তু বদলাতে পারবেন না।",
    askOwnerEdit: "কিছু বদলাতে হলে স্টোরের মালিককে বলুন।",
    askNamedEdit: "কিছু বদলাতে হলে {name}-কে বলুন।",
  },
});
