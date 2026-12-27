// The order sources that have a name, in the dashboard's languages: the ones
// the storefront's checkout reads from a buyer's link (order-visit.ts) and the
// ones staff choose (ORDER_CHANNEL_SOURCE_PRESETS). Any other source is a
// merchant's or an app's own and reads as it was saved.

export const ORDER_SOURCE_WORDS_EN = {
  "source.facebook": "Facebook",
  "source.instagram": "Instagram",
  "source.messenger": "Messenger",
  "source.whatsapp": "WhatsApp",
  "source.google": "Google",
  "source.youtube": "YouTube",
  "source.tiktok": "TikTok",
  "source.bing": "Bing",
  "source.x": "X (Twitter)",
  "source.linkedin": "LinkedIn",
  "source.pinterest": "Pinterest",
  "source.telegram": "Telegram",
  "source.email": "Email",
  "source.other": "Other",
  "source.phone": "Phone",
  "source.walk_in": "Walk-in",
};

export type OrderSourceWordKey = keyof typeof ORDER_SOURCE_WORDS_EN;

export const ORDER_SOURCE_WORDS_BN: Record<OrderSourceWordKey, string> = {
  "source.facebook": "ফেসবুক",
  "source.instagram": "ইনস্টাগ্রাম",
  "source.messenger": "মেসেঞ্জার",
  "source.whatsapp": "হোয়াটসঅ্যাপ",
  "source.google": "গুগল",
  "source.youtube": "ইউটিউব",
  "source.tiktok": "টিকটক",
  "source.bing": "বিং",
  "source.x": "এক্স (টুইটার)",
  "source.linkedin": "লিংকডইন",
  "source.pinterest": "পিন্টারেস্ট",
  "source.telegram": "টেলিগ্রাম",
  "source.email": "ইমেইল",
  "source.other": "অন্যান্য",
  "source.phone": "ফোন",
  "source.walk_in": "দোকানে এসে",
};

type SourceOf<Key> = Key extends `source.${infer Source}` ? Source : never;
export type KnownOrderSource = SourceOf<OrderSourceWordKey>;

/** Every named source's slug. */
export const KNOWN_ORDER_SOURCES = Object.keys(ORDER_SOURCE_WORDS_EN).map((key) => key.slice("source.".length));

/** The word key of a named source; null for a merchant's or an app's own. */
export function orderSourceWordKey(source: string): OrderSourceWordKey | null {
  const key = `source.${source}`;
  return Object.hasOwn(ORDER_SOURCE_WORDS_EN, key) ? key as OrderSourceWordKey : null;
}
