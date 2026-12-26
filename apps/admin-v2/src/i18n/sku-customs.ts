import { defineMessages } from "./index";

export const skuCustomsMessages = defineMessages({
  en: {
    title: "Shipping abroad",
    help: "Customs asks for this when a parcel leaves the country. Leave it empty if you don't send abroad.",
    code: "Customs (HS) code",
    codeHelp: "6 to 14 digits",
    codeInvalid: "A customs code is 6 to 14 digits.",
    country: "Made in",
    chooseCountry: "Choose a country",
    searchCountry: "Search countries",
    noCountry: "No country matches.",
    notSet: "Not set",
    description: "What it is, in English",
    descriptionPlaceholder: "Cotton T-shirt",
    bulkLabel: "Shipping abroad, for {count, plural, one {# variant} other {# variants}}. What you leave empty stays as it is.",
  },
  bn: {
    title: "বিদেশে পাঠানো",
    help: "পার্সেল দেশের বাইরে গেলে কাস্টমস এগুলো জানতে চায়। বিদেশে না পাঠালে খালি রাখুন।",
    code: "কাস্টমস (HS) কোড",
    codeHelp: "৬ থেকে ১৪টি সংখ্যা",
    codeInvalid: "কাস্টমস কোডে ৬ থেকে ১৪টি সংখ্যা থাকে।",
    country: "কোন দেশে তৈরি",
    chooseCountry: "একটি দেশ বেছে নিন",
    searchCountry: "দেশ খুঁজুন",
    noCountry: "কোনো দেশ মেলেনি।",
    notSet: "দেওয়া নেই",
    description: "পণ্যটি কী, ইংরেজিতে",
    descriptionPlaceholder: "Cotton T-shirt",
    bulkLabel: "বিদেশে পাঠানো, {count}টি ভ্যারিয়েন্টের জন্য। যা খালি রাখবেন তা আগের মতোই থাকবে।",
  },
});
