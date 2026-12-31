import { defineMessages } from "./index";

/** What buyers miss of a theme while an app is off or gone: before it is turned off or removed, on the themes page and before publishing. */
export const themeAppPartsMessages = defineMessages({
  en: {
    fallbackTitle: "Your live theme uses {name}",
    fallbackDesign: "Buyers will see the store's own design instead.",
    fallbackSections: "{count, plural, one {This section} other {These sections}} will not show: {sections}.",
    off: "{name} is off, so buyers see the store's own design.",
    offSections: "{name} is off, so {count, plural, one {a section doesn't} other {# sections don't}} show to buyers: {sections}.",
    gone: "{count, plural, one {A section doesn't} other {# sections don't}} show to buyers: {sections}.",
    namesMore: "{names} and {count} more",
  },
  bn: {
    fallbackTitle: "আপনার লাইভ থিম {name} ব্যবহার করে",
    fallbackDesign: "কাস্টমাররা এর বদলে স্টোরের নিজের ডিজাইন দেখবেন।",
    fallbackSections: "এই সেকশন দেখা যাবে না: {sections}।",
    off: "{name} বন্ধ আছে, তাই কাস্টমাররা স্টোরের নিজের ডিজাইন দেখছেন।",
    offSections: "{name} বন্ধ আছে, তাই কাস্টমাররা {count}টি সেকশন দেখছেন না: {sections}।",
    gone: "কাস্টমাররা {count}টি সেকশন দেখছেন না: {sections}।",
    namesMore: "{names} ও আরও {count}টি",
  },
});
