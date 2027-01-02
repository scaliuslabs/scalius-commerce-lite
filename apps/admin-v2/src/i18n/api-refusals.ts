import { defineMessages, translate } from "./index";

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
    dashboardAddress: "Nothing was saved: the new dashboard address doesn't open your dashboard yet, and nobody could sign in there. Connect the domain first, then try again.",
    forbidden: "You don't have permission to do this. Ask a store manager.",
    fixedByHost: "Nothing was saved: whoever hosts your store looks after this setting. Ask them if it should change.",
    notFound: "This no longer exists. Reload the page.",
    rateLimited: "Too many tries in a short time. Wait a minute, then try again.",
    refused: "That didn't go through. Check it, then try again.",
    reason: "{failed} {reason}",
    reasonAlone: "{reason}",
    serviceRefused: "Nothing was saved: {service} did not accept the connection. It said: {reason}",
    serviceSilent: "Nothing changed: {service} did not answer, so your old keys stay in use. What you typed is still here: save it again in a minute.",
    savedNotOn: "Saved, but not on yet: {service} did not answer. Turn it on in a minute.",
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
    fixedByHost: "কিছুই সেভ হয়নি: আপনার স্টোর যারা হোস্ট করেন, তারাই এই সেটিংটি দেখাশোনা করেন। বদলাতে হলে তাদের বলুন।",
    notFound: "এটি আর নেই। পেজ রিলোড করুন।",
    rateLimited: "অল্প সময়ে অনেকবার চেষ্টা হয়েছে। এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।",
    refused: "এটি হয়নি। দেখে নিয়ে আবার চেষ্টা করুন।",
    // The reason is the server's, in English; saying so keeps the sentence honest.
    reason: "{failed} কারণ (ইংরেজিতে): {reason}",
    reasonAlone: "এটি হয়নি। কারণ (ইংরেজিতে): {reason}",
    serviceRefused: "কিছুই সেভ হয়নি: {service} সংযোগটি গ্রহণ করেনি। তাদের উত্তর: {reason}",
    serviceSilent: "কিছুই বদলায়নি: {service} উত্তর দেয়নি, তাই আপনার আগের কী-ই চলছে। যা লিখেছেন তা এখানেই আছে: এক মিনিট পর আবার সেভ করুন।",
    savedNotOn: "সেভ হয়েছে, কিন্তু এখনো চালু হয়নি: {service} উত্তর দেয়নি। এক মিনিট পর চালু করুন।",
    skuTaken: "অন্য একটি পণ্য এই SKU আগে থেকেই ব্যবহার করছে।",
    stillSaving: "আপনার আগের চেষ্টাটি এখনো সেভ হচ্ছে। কয়েক সেকেন্ড অপেক্ষা করে আবার চেষ্টা করুন।",
    alreadySaved: "আপনার আগের চেষ্টাটি আসলে সেভ হয়েছে। আগে তালিকা দেখে নিন: আবার সেভ করলে আরেকটি যোগ হবে।",
    maybeSaved: "আপনার আগের চেষ্টাটি সেভ হয়েছে কি না বোঝা যাচ্ছে না। আগে তালিকা দেখে নিন: আবার সেভ করলে আরেকটি যোগ হতে পারে।",
    secretShownOnce: "আপনার আগের চেষ্টাটি সেভ হয়েছে, কিন্তু এর গোপন কোড আর দেখানো যাবে না। সেটি মুছে নতুন একটি তৈরি করুন।",
  },
});

export type ApiRefusalKey = Exclude<keyof typeof apiRefusalMessages.en, "refused" | "reason" | "savedNotOn">;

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
  settings_fixed_by_host: "fixedByHost",
  sku_taken: "skuTaken",
};

/** A service (Stripe, bKash, Resend…) that did not accept its new keys: its name and its own reason come with the refusal. */
export function serviceRefusal(code: string | null | undefined, details: unknown): { key: "serviceRefused" | "serviceSilent"; params: { service: string; reason: string } } | null {
  if (code !== "service_refused" || !details || typeof details !== "object") return null;
  const { service, reason, timedOut } = details as { service?: unknown; reason?: unknown; timedOut?: unknown };
  if (typeof service !== "string") return null;
  const words = typeof reason === "string" ? reason : "";
  return { key: timedOut === true || !words ? "serviceSilent" : "serviceRefused", params: { service, reason: words } };
}

/** Says that a save kept its keys but could not turn the service on, when it did (`notOn` in the answer). */
export function savedNotOnText(result: unknown): string | null {
  const service = result && typeof result === "object" && "notOn" in result ? result.notOn : null;
  return typeof service === "string" && service ? translate(apiRefusalMessages, "savedNotOn", { service }) : null;
}

/** Every `*_revision_conflict` and `*_version_conflict` code (order, page, settings, stock…): the record changed since it was read. */
const CHANGED = /^[a-z_]+_(?:revision|version)_conflict$/i;

/** The catalog entry for a refusal code, or null when the dashboard has no words for it. */
export function apiRefusalKey(code: string | null | undefined): ApiRefusalKey | null {
  if (!code) return null;
  return BY_CODE[code] ?? (CHANGED.test(code) ? "changed" : null);
}
