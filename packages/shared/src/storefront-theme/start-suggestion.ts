// Which answer to "What do you sell?" a store already gives by what is in it:
// the words its categories and goods are named with. A suggestion only: the
// merchant says what he sells.
import type { StorefrontStartId } from "./starts";

/** The words that tell a kind of shop, in both languages. A word counts where a name's word starts with it. */
const WORDS: Partial<Record<StorefrontStartId, string>> = {
  electronics: "phone mobile smartphone laptop computer desktop monitor camera headphone earbud keyboard mouse processor graphics motherboard router television tv refrigerator fridge conditioner ac printer charger gadget electronic ssd ram ফোন মোবাইল ল্যাপটপ কম্পিউটার মনিটর ক্যামেরা হেডফোন ইয়ারবাড কিবোর্ড প্রসেসর রাউটার টিভি ফ্রিজ এসি চার্জার গ্যাজেট ইলেকট্রনিক",
  parts: "spare part bearing filter tool drill wrench screw bolt pipe tile paint cement tyre brake battery hardware sanitary pump যন্ত্রাংশ টুল ড্রিল স্ক্রু পাইপ টাইলস রং সিমেন্ট টায়ার ব্যাটারি হার্ডওয়্যার স্যানিটারি পাম্প",
  books: "book novel stationery notebook pen pencil author publisher magazine comic বই উপন্যাস স্টেশনারি খাতা কলম পেন্সিল লেখক প্রকাশনী",
  wholesale: "wholesale bulk carton lot পাইকারি কার্টন লট",
  grocery: "grocery rice oil lentil dal vegetable fruit fish meat egg milk spice snack beverage tea sugar flour মুদি চাল তেল ডাল সবজি ফল মাছ মাংস ডিম দুধ মসলা চা চিনি আটা",
  pharmacy: "medicine tablet capsule syrup pharmacy health vitamin supplement diabetic surgical ওষুধ ট্যাবলেট ক্যাপসুল সিরাপ স্বাস্থ্য ভিটামিন",
  household: "pet cat dog plant seed garden cleaning household kitchen পোষা বিড়াল কুকুর গাছ বীজ বাগান পরিষ্কার রান্নাঘর",
  food: "cake pastry biryani pizza burger menu dessert bakery sweet lunch dinner কেক পেস্ট্রি বিরিয়ানি পিজ্জা বার্গার মেনু মিষ্টি বেকারি",
  services: "service repair cleaning consultation salon appointment সেবা মেরামত পরামর্শ সেলুন",
  codes: "topup top-up credit diamond uc voucher gift subscription licence license recharge ডায়মন্ড ভাউচার সাবস্ক্রিপশন লাইসেন্স রিচার্জ",
  tickets: "ticket course event workshop concert class টিকিট কোর্স ইভেন্ট ওয়ার্কশপ ক্লাস",
  clothes: "saree sari panjabi shirt kurti dress pant trouser jeans lehenga hijab clothing fashion fabric three-piece শাড়ি পাঞ্জাবি শার্ট কুর্তি ড্রেস প্যান্ট জিন্স লেহেঙ্গা হিজাব পোশাক কাপড় থ্রি-পিস",
  shoes: "shoe sneaker sandal boot bag backpack purse wallet belt watch জুতা স্নিকার স্যান্ডেল ব্যাগ পার্স ওয়ালেট বেল্ট ঘড়ি",
  beauty: "beauty makeup lipstick serum skincare cream perfume cosmetic shampoo hair বিউটি মেকআপ লিপস্টিক সিরাম ক্রিম পারফিউম কসমেটিক শ্যাম্পু",
  baby: "baby toy kid diaper doll puzzle শিশু খেলনা বাচ্চা ডায়াপার পুতুল",
};
const VOCABULARY = Object.entries(WORDS).map(([id, words]) => [id as StorefrontStartId, words.split(" ")] as const);
/** Up to here a shop without categories is one page of things. */
const FEW_GOODS = 60;

/** The start that fits what the store holds, or null when it says nothing yet. Categories weigh more than single goods. */
export function suggestStorefrontStart(store: { categories: readonly string[]; goods: readonly string[]; goodsCount: number }): StorefrontStartId | null {
  if (store.goodsCount === 1) return "single";
  const score = new Map<StorefrontStartId, number>();
  const read = (names: readonly string[], weight: number) => {
    for (const name of names) {
      const words = name.toLowerCase().split(/[\s,.&/()+]+/);
      for (const [id, known] of VOCABULARY) if (words.some((word) => known.some((each) => word.startsWith(each)))) score.set(id, (score.get(id) ?? 0) + weight);
    }
  };
  read(store.categories, 3);
  read(store.goods, 1);
  const [best, next] = [...score].sort((a, b) => b[1] - a[1]);
  // Two kinds as strong as each other are a bit of everything.
  if (best) return next && next[1] * 3 > best[1] * 2 ? "general" : best[0];
  if (store.goodsCount === 0) return null;
  return store.categories.length === 0 && store.goodsCount <= FEW_GOODS ? "small" : "general";
}
