import { defineMessages } from "./index";

/** The words of a tag field and its chips (`components/ui/tag-field.tsx`). */
export const tagFieldMessages = defineMessages({
  en: {
    remove: "Remove {name}",
    repeated: "“{value}” is already added.",
    limit: "Up to {count}. Remove one to add another.",
    marked: "{name}. Press Backspace to remove it.",
    count: "{count} added",
    countOf: "{count} of {max}",
  },
  bn: {
    remove: "{name} সরান",
    repeated: "“{value}” আগেই যোগ করা আছে।",
    limit: "সর্বোচ্চ {count}টি। আরেকটি যোগ করতে একটি সরান।",
    marked: "{name}। সরাতে ব্যাকস্পেস চাপুন।",
    count: "{count}টি যোগ করা হয়েছে",
    countOf: "{max}টির মধ্যে {count}টি",
  },
});
