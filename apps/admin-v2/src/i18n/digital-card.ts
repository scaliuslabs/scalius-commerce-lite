// The digital delivery card's own words: the card shows on every product page, so it
// must not pull the full digital catalogue (digital.ts) into the page's first download.
import { defineMessages } from "./index";

export const digitalCardMessages = defineMessages({
  en: {
    title: "Digital delivery",
    description: "Buyers get these once they pay, on their order page and by message.",
    saveFirst: "Save the product to add files or licence keys.",
    notDigital: "Not a digital product.",
    notDigitalHelp: "Buyers get the files and licence keys after they pay. Set Shipping to Digital to add them.",
  },
  bn: {
    title: "ডিজিটাল ডেলিভারি",
    description: "পেমেন্ট করার পর কাস্টমার এগুলো অর্ডার পেজে ও মেসেজে পান।",
    saveFirst: "ফাইল বা লাইসেন্স কী যোগ করতে আগে পণ্যটি সেভ করুন।",
    notDigital: "ডিজিটাল পণ্য নয়।",
    notDigitalHelp: "পেমেন্টের পর কাস্টমার ফাইল ও লাইসেন্স কী পান। এগুলো যোগ করতে ডেলিভারিতে ডিজিটাল বাছাই করুন।",
  },
});
