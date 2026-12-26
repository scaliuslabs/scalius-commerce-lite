// bKash's error codes as sentences, in English and Bangla: what happened and
// what to do next. A code without a sentence here is shown with bKash's own
// short description. The same code can mean the buyer's wallet on a payment
// and the store's on a refund, so each has its own list.

import { t } from "@scalius/plugin-sdk";

type Sentence = Readonly<{ en: string; bn: string }>;
type Words = Readonly<Record<string, Sentence>>;

const NOT_PAID: Sentence = {
  en: "The bKash payment was not finished, so nothing was paid. Start the payment again.",
  bn: "বিকাশ পেমেন্টটি শেষ হয়নি, তাই কোনো টাকা কাটা হয়নি। আবার পেমেন্ট শুরু করুন।",
};
const ALREADY_PAID: Sentence = {
  en: "This bKash payment was already made. Do not pay again.",
  bn: "এই বিকাশ পেমেন্ট আগেই হয়ে গেছে। আবার পেমেন্ট করবেন না।",
};
const WRONG_PIN: Sentence = {
  en: "The bKash PIN was wrong, so nothing was paid. Try again with the right PIN.",
  bn: "বিকাশ পিন ভুল ছিল, তাই কোনো টাকা কাটা হয়নি। সঠিক পিন দিয়ে আবার চেষ্টা করুন।",
};
const TOO_MANY_TRIES: Sentence = {
  en: "The wrong PIN or code was entered too many times. Wait a while, or call bKash on 16247.",
  bn: "অনেকবার ভুল পিন বা কোড দেওয়া হয়েছে। কিছুক্ষণ অপেক্ষা করুন, অথবা বিকাশে ১৬২৪৭ নম্বরে কল করুন।",
};
const TOO_LATE: Sentence = {
  en: "The time to pay ran out, so nothing was paid. Start the payment again.",
  bn: "পেমেন্টের সময় শেষ হয়ে গেছে, তাই কোনো টাকা কাটা হয়নি। আবার পেমেন্ট শুরু করুন।",
};
const WALLET_BLOCKED: Sentence = {
  en: "bKash does not let this wallet pay right now. Use another wallet, or call bKash on 16247.",
  bn: "এই বিকাশ ওয়ালেট থেকে এখন পেমেন্ট করা যাচ্ছে না। অন্য ওয়ালেট ব্যবহার করুন, অথবা বিকাশে ১৬২৪৭ নম্বরে কল করুন।",
};
const NOT_A_WALLET: Sentence = {
  en: "This number has no personal bKash account. Use a number that has one.",
  bn: "এই নম্বরে ব্যক্তিগত বিকাশ অ্যাকাউন্ট নেই। বিকাশ অ্যাকাউন্ট আছে এমন নম্বর ব্যবহার করুন।",
};
const STORE_ACCOUNT: Sentence = {
  en: "The store's bKash merchant account cannot do this right now. The store has to ask bKash to enable it.",
  bn: "দোকানের বিকাশ মার্চেন্ট অ্যাকাউন্ট থেকে এখন এটি করা যাচ্ছে না। দোকানকে বিকাশের সাথে যোগাযোগ করে এটি চালু করতে হবে।",
};
const BUSY: Sentence = {
  en: "bKash is not working properly right now. Try again in a few minutes.",
  bn: "বিকাশ এই মুহূর্তে ঠিকমতো কাজ করছে না। কয়েক মিনিট পরে আবার চেষ্টা করুন।",
};

const COMMON: Words = {
  "503": BUSY,
  "9999": BUSY,
  "2003": BUSY, "2020": BUSY, "2024": BUSY,
  "2039": STORE_ACCOUNT, "2040": STORE_ACCOUNT, "2041": STORE_ACCOUNT, "2044": STORE_ACCOUNT, "2046": STORE_ACCOUNT, "2067": STORE_ACCOUNT,
};

export const PAYMENT_WORDS: Words = {
  ...COMMON,
  "2006": {
    en: "bKash does not take this amount.",
    bn: "বিকাশ এই পরিমাণ টাকা নেয় না।",
  },
  "2011": WRONG_PIN, "2014": WRONG_PIN, "2043": WRONG_PIN,
  "2013": TOO_MANY_TRIES, "2015": TOO_MANY_TRIES, "2017": TOO_MANY_TRIES,
  "2018": TOO_LATE, "2019": TOO_LATE,
  "2023": {
    en: "There is not enough money in this bKash wallet, so nothing was paid. Add money or use another wallet, then try again.",
    bn: "এই বিকাশ ওয়ালেটে যথেষ্ট টাকা নেই, তাই কোনো টাকা কাটা হয়নি। টাকা যোগ করুন বা অন্য ওয়ালেট দিয়ে আবার চেষ্টা করুন।",
  },
  "2037": WALLET_BLOCKED, "2038": WALLET_BLOCKED,
  "2009": NOT_A_WALLET, "2045": NOT_A_WALLET, "2057": NOT_A_WALLET, "2058": NOT_A_WALLET,
  "2056": NOT_PAID, "2060": NOT_PAID, "2069": NOT_PAID,
  "2062": ALREADY_PAID, "2068": ALREADY_PAID, "2117": ALREADY_PAID,
};

const WRONG_TRANSACTION: Sentence = {
  en: "bKash does not find this payment under the store's account. Check it in the bKash merchant portal.",
  bn: "দোকানের অ্যাকাউন্টে বিকাশ এই পেমেন্টটি খুঁজে পাচ্ছে না। বিকাশ মার্চেন্ট পোর্টালে দেখুন।",
};
const REFUND_NOT_ALLOWED: Sentence = {
  en: "The store's bKash merchant account may not refund. Ask bKash to enable refunds for it.",
  bn: "দোকানের বিকাশ মার্চেন্ট অ্যাকাউন্টে রিফান্ডের অনুমতি নেই। বিকাশকে রিফান্ড চালু করতে বলুন।",
};
/** bKash refunds one payment at most this many times, and within this many days. */
export const REFUNDS_PER_PAYMENT = 10;
export const REFUND_DAYS = 60;

export const REFUND_WORDS: Words = {
  ...COMMON,
  "2006": {
    en: "bKash does not take this refund amount.",
    bn: "বিকাশ রিফান্ডের এই পরিমাণ নেয় না।",
  },
  "2023": {
    en: "The store's bKash merchant account has too little money for this refund. Nothing was sent back. Try again when it has enough.",
    bn: "এই রিফান্ডের জন্য দোকানের বিকাশ মার্চেন্ট অ্যাকাউন্টে যথেষ্ট টাকা নেই। কোনো টাকা ফেরত যায়নি। যথেষ্ট টাকা থাকলে আবার চেষ্টা করুন।",
  },
  "2029": {
    en: "bKash takes the same refund again only after 10 minutes. Nothing was sent back. Try again then.",
    bn: "একই রিফান্ড বিকাশ ১০ মিনিট পরে আবার নেয়। কোনো টাকা ফেরত যায়নি। তখন আবার চেষ্টা করুন।",
  },
  "2034": {
    en: "This bKash payment was already refunded in full.",
    bn: "এই বিকাশ পেমেন্টের পুরো টাকা আগেই ফেরত দেওয়া হয়েছে।",
  },
  "2071": {
    en: `bKash refunds a payment only within ${REFUND_DAYS} days. Send the money back another way and record it on the order.`,
    bn: "বিকাশ পেমেন্টের ৬০ দিনের মধ্যেই শুধু রিফান্ড করে। অন্যভাবে টাকা ফেরত দিয়ে অর্ডারে লিখে রাখুন।",
  },
  "2072": {
    en: "bKash refunds at most what is left of this payment, without the part a bKash coupon paid. Refund a smaller amount.",
    bn: "এই পেমেন্টের যতটুকু বাকি আছে, বিকাশ তার বেশি রিফান্ড করে না; বিকাশ কুপনে দেওয়া অংশও ফেরত হয় না। কম টাকা রিফান্ড করুন।",
  },
  "2074": {
    en: "bKash cannot take this payment back. Send the money back another way and record it on the order.",
    bn: "বিকাশ এই পেমেন্ট ফেরত দিতে পারছে না। অন্যভাবে টাকা ফেরত দিয়ে অর্ডারে লিখে রাখুন।",
  },
  "2002": WRONG_TRANSACTION, "2033": WRONG_TRANSACTION, "2070": WRONG_TRANSACTION, "2077": WRONG_TRANSACTION, "3045": WRONG_TRANSACTION,
  "2035": REFUND_NOT_ALLOWED, "2042": REFUND_NOT_ALLOWED, "2080": REFUND_NOT_ALLOWED, "2081": REFUND_NOT_ALLOWED, "2082": REFUND_NOT_ALLOWED,
  "2127": {
    en: "bKash says this payment was never completed, so there is nothing to refund.",
    bn: "বিকাশ বলছে এই পেমেন্ট সম্পন্ন হয়নি, তাই ফেরত দেওয়ার কিছু নেই।",
  },
  "2138": {
    en: `bKash refunds one payment at most ${REFUNDS_PER_PAYMENT} times. Send the rest back another way and record it on the order.`,
    bn: "বিকাশ একটি পেমেন্ট সর্বোচ্চ ১০ বার রিফান্ড করে। বাকি টাকা অন্যভাবে ফেরত দিয়ে অর্ডারে লিখে রাখুন।",
  },
};

export const EXECUTING: Sentence = {
  en: "bKash is still completing this payment. Wait a moment, and do not pay again.",
  bn: "বিকাশ এখনো এই পেমেন্ট সম্পন্ন করছে। একটু অপেক্ষা করুন, আবার পেমেন্ট করবেন না।",
};
export const NO_ANSWER: Sentence = {
  en: "bKash did not answer in time. Try again in a minute.",
  bn: "বিকাশ সময়মতো উত্তর দেয়নি। এক মিনিট পরে আবার চেষ্টা করুন।",
};
export const UNREACHABLE: Sentence = {
  en: "bKash could not be reached. Try again in a minute.",
  bn: "বিকাশের সাথে যোগাযোগ করা যায়নি। এক মিনিট পরে আবার চেষ্টা করুন।",
};
export const UNREADABLE: Sentence = {
  en: "bKash's answer could not be read. Try again in a minute.",
  bn: "বিকাশের উত্তর পড়া যায়নি। এক মিনিট পরে আবার চেষ্টা করুন।",
};
export const UNAVAILABLE = BUSY;
const KEYS_REFUSED: Sentence = {
  en: "bKash refused the app key, app secret, username or password. Copy all four again from bKash's message into the bKash settings, and check Sandbox or Live.",
  bn: "বিকাশ অ্যাপ কী, অ্যাপ সিক্রেট, ইউজারনেম বা পাসওয়ার্ড গ্রহণ করেনি। বিকাশের পাঠানো মেসেজ থেকে চারটিই আবার বিকাশ সেটিংসে বসান, আর স্যান্ডবক্স না লাইভ তা দেখে নিন।",
};
const banglaNumber = (n: number) => t("bn", { words: { en: "{n}", bn: "{n}" }, values: { n } });

/** `waitMinutes`: both sign-ins of the hour are used, so the next keys cannot be checked sooner. */
export const keysRefusedWords = (waitMinutes: number | null): Sentence => waitMinutes === null ? KEYS_REFUSED : {
  en: `${KEYS_REFUSED.en} Wait ${waitMinutes} minutes before you try again: bKash takes two tries an hour.`,
  bn: `${KEYS_REFUSED.bn} আবার চেষ্টা করার আগে ${banglaNumber(waitMinutes)} মিনিট অপেক্ষা করুন: বিকাশ ঘণ্টায় দুইবার চেষ্টা করতে দেয়।`,
};
export const KEYS_MISSING: Sentence = {
  en: "Enter the bKash app key, app secret, username and password in the bKash settings.",
  bn: "বিকাশ সেটিংসে অ্যাপ কী, অ্যাপ সিক্রেট, ইউজারনেম ও পাসওয়ার্ড দিন।",
};
/** Keys that worked before: only the hour is in the way. */
export const signInLimitWords = (waitMinutes: number): Sentence => ({
  en: `bKash lets a store sign in only twice an hour, and both are used. bKash works again in ${waitMinutes} minutes. If another website uses the same bKash keys, ask bKash for separate ones.`,
  bn: `বিকাশ ঘণ্টায় মাত্র দুইবার সাইন ইন করতে দেয়, আর দুইবারই ব্যবহার হয়ে গেছে। ${banglaNumber(waitMinutes)} মিনিট পরে বিকাশ আবার কাজ করবে। অন্য কোনো ওয়েবসাইট একই বিকাশ কী ব্যবহার করলে বিকাশের কাছে আলাদা কী চান।`,
});
/** Keys nobody has tried yet. */
export const keysUncheckedWords = (waitMinutes: number): Sentence => ({
  en: `These bKash keys have not been checked: bKash takes two tries an hour, and both are used. A third would lock the store out for an hour. Try again in ${waitMinutes} minutes.`,
  bn: `এই বিকাশ কী যাচাই করা হয়নি: বিকাশ ঘণ্টায় দুইবার চেষ্টা করতে দেয়, দুইবারই ব্যবহার হয়ে গেছে। তৃতীয়বার করলে বিকাশ এক ঘণ্টা বন্ধ করে দেয়। ${banglaNumber(waitMinutes)} মিনিট পরে আবার চেষ্টা করুন।`,
});
export const SIGNING_IN: Sentence = {
  en: "The store is just signing in to bKash. Try again in a few seconds.",
  bn: "দোকানটি এইমাত্র বিকাশে সাইন ইন করছে। কয়েক সেকেন্ড পরে আবার চেষ্টা করুন।",
};
export const TAKA_ONLY: Sentence = { en: "bKash takes only Bangladeshi taka (BDT).", bn: "বিকাশ শুধু বাংলাদেশি টাকা (BDT) নেয়।" };

/** What bKash refused, with its code for bKash's support. */
export function refusalWords(words: Words, code: string, description: string | null): Sentence {
  const said = words[code];
  if (said) return { en: `${said.en} (bKash ${code})`, bn: `${said.bn} (বিকাশ ${code})` };
  const detail = description ? `${code}: ${description}` : code;
  return { en: `bKash refused this (${detail}).`, bn: `বিকাশ এটি গ্রহণ করেনি (${detail})।` };
}
