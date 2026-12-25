import { defineMessages } from "./index";

/**
 * The API refusals the dashboard words itself, by the refusal's machine code
 * (`api-helpers.ts`). The API's own message is English and written for
 * developers and agents, so a screen shows it only for a code in
 * `SERVER_WORDS_CODES` (its message names the units, the SKU or the amount
 * that decide what to do next); every other code without an entry here gets
 * the screen's own fallback.
 */
export const apiRefusalMessages = defineMessages({
  en: {
    changed: "Someone else changed this since you opened it. Reload to see the latest, then try again.",
    conflict: "This clashes with something that already exists, or it changed since you opened it. Reload and try again.",
    dashboardAddress: "Nothing was saved: the new dashboard address doesn't open your dashboard yet, and nobody could sign in there. Connect the domain first, then try again.",
    forbidden: "You don't have permission to do this. Ask a store manager.",
    notFound: "This no longer exists. Reload the page.",
    rateLimited: "Too many tries in a short time. Wait a minute, then try again.",
    refused: "That didn't go through. Check it, then try again.",
    skuTaken: "Another product already uses this SKU.",
    stillSaving: "Your first try is still being saved. Wait a few seconds, then try again.",
    alreadySaved: "Your first try was saved after all. Check the list first: saving again adds another one.",
    maybeSaved: "We can't tell if your first try was saved. Check the list first: saving again may add another one.",
    secretShownOnce: "Your first try was saved, but its secret can't be shown again. Delete it and create a new one.",
  },
  bn: {
    changed: "আপনি খোলার পর অন্য কেউ এটি বদলেছেন। সর্বশেষ দেখতে রিলোড করুন, তারপর আবার চেষ্টা করুন।",
    conflict: "এটি আগে থেকে থাকা কিছুর সঙ্গে মিলছে না, অথবা খোলার পর বদলে গেছে। রিলোড করে আবার চেষ্টা করুন।",
    dashboardAddress: "কিছুই সেভ হয়নি: নতুন ড্যাশবোর্ড ঠিকানায় এখনো আপনার ড্যাশবোর্ড খোলে না, তাই সেখানে কেউ সাইন ইন করতে পারতেন না। আগে ডোমেইনটি যুক্ত করুন, তারপর আবার চেষ্টা করুন।",
    forbidden: "এটি করার অনুমতি আপনার নেই। স্টোর ম্যানেজারকে বলুন।",
    notFound: "এটি আর নেই। পেজ রিলোড করুন।",
    rateLimited: "অল্প সময়ে অনেকবার চেষ্টা হয়েছে। এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।",
    refused: "এটি হয়নি। দেখে নিয়ে আবার চেষ্টা করুন।",
    skuTaken: "অন্য একটি পণ্য এই SKU আগে থেকেই ব্যবহার করছে।",
    stillSaving: "আপনার আগের চেষ্টাটি এখনো সেভ হচ্ছে। কয়েক সেকেন্ড অপেক্ষা করে আবার চেষ্টা করুন।",
    alreadySaved: "আপনার আগের চেষ্টাটি আসলে সেভ হয়েছে। আগে তালিকা দেখে নিন: আবার সেভ করলে আরেকটি যোগ হবে।",
    maybeSaved: "আপনার আগের চেষ্টাটি সেভ হয়েছে কি না বোঝা যাচ্ছে না। আগে তালিকা দেখে নিন: আবার সেভ করলে আরেকটি যোগ হতে পারে।",
    secretShownOnce: "আপনার আগের চেষ্টাটি সেভ হয়েছে, কিন্তু এর গোপন কোড আর দেখানো যাবে না। সেটি মুছে নতুন একটি তৈরি করুন।",
  },
});

export type ApiRefusalKey = Exclude<keyof typeof apiRefusalMessages.en, "refused">;

const BY_CODE: Readonly<Record<string, ApiRefusalKey>> = {
  conflict: "conflict",
  create_already_saved: "alreadySaved",
  create_maybe_saved: "maybeSaved",
  create_secret_shown: "secretShownOnce",
  create_still_saving: "stillSaving",
  dashboard_address_unproven: "dashboardAddress",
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

/**
 * Refusals whose English message carries what the merchant needs to act on
 * and is not worded by a catalog entry yet (a stock shortfall names the SKU,
 * the units free and the units committed). Shown as the API wrote it.
 */
export const SERVER_WORDS_CODES: ReadonlySet<string> = new Set(["inventory_location_shortfall"]);
