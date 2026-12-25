import { defineMessages } from "./index";

/**
 * The API refusals the dashboard words itself, by the refusal's machine code
 * (`api-helpers.ts`). A refusal without an entry here shows the screen's own
 * words and the server's reason after them (`reason`), when that is a
 * sentence for a person.
 */
export const apiRefusalMessages = defineMessages({
  en: {
    changed: "Someone else changed this since you opened it. Reload to see the latest, then try again.",
    conflict: "This clashes with something that already exists, or it changed since you opened it. Reload and try again.",
    forbidden: "You don't have permission to do this. Ask a store manager.",
    notFound: "This no longer exists. Reload the page.",
    rateLimited: "Too many tries in a short time. Wait a minute, then try again.",
    refused: "That didn't go through. Check it, then try again.",
    reason: "{failed} {reason}",
    reasonAlone: "{reason}",
    skuTaken: "Another product already uses this SKU.",
  },
  bn: {
    changed: "আপনি খোলার পর অন্য কেউ এটি বদলেছেন। সর্বশেষ দেখতে রিলোড করুন, তারপর আবার চেষ্টা করুন।",
    conflict: "এটি আগে থেকে থাকা কিছুর সঙ্গে মিলছে না, অথবা খোলার পর বদলে গেছে। রিলোড করে আবার চেষ্টা করুন।",
    forbidden: "এটি করার অনুমতি আপনার নেই। স্টোর ম্যানেজারকে বলুন।",
    notFound: "এটি আর নেই। পেজ রিলোড করুন।",
    rateLimited: "অল্প সময়ে অনেকবার চেষ্টা হয়েছে। এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।",
    refused: "এটি হয়নি। দেখে নিয়ে আবার চেষ্টা করুন।",
    // The reason is the server's, in English; saying so keeps the sentence honest.
    reason: "{failed} কারণ (ইংরেজিতে): {reason}",
    reasonAlone: "এটি হয়নি। কারণ (ইংরেজিতে): {reason}",
    skuTaken: "অন্য একটি পণ্য এই SKU আগে থেকেই ব্যবহার করছে।",
  },
});

export type ApiRefusalKey = Exclude<keyof typeof apiRefusalMessages.en, "refused" | "reason">;

const BY_CODE: Readonly<Record<string, ApiRefusalKey>> = {
  conflict: "conflict",
  forbidden: "forbidden",
  not_found: "notFound",
  rate_limited: "rateLimited",
  sku_taken: "skuTaken",
};

/** Every `*_revision_conflict` and `*_version_conflict` code (order, page, settings, stock…): the record changed since it was read. */
const CHANGED = /^[a-z_]+_(?:revision|version)_conflict$/i;

/** The catalog entry for a refusal code, or null when the dashboard has no words for it. */
export function apiRefusalKey(code: string | null | undefined): ApiRefusalKey | null {
  if (!code) return null;
  return BY_CODE[code] ?? (CHANGED.test(code) ? "changed" : null);
}
