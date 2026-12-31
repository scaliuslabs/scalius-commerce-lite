// What a merchant types to find an icon, in English and in Bangla: the first
// word is what the icon is called, the others what a shop means with it. Only
// the picker loads them.
import type { StorefrontIconName } from "./icons";

export const STOREFRONT_ICON_WORDS: Readonly<Record<StorefrontIconName, readonly [en: string, bn: string]>> = {
  truck: ["Truck, delivery, shipping, van, courier", "ট্রাক, ডেলিভারি, পাঠানো, কুরিয়ার, গাড়ি"],
  motorbike: ["Motorbike, fast delivery, rider, courier, motorcycle, bike", "মোটরবাইক, দ্রুত ডেলিভারি, রাইডার, কুরিয়ার, মোটরসাইকেল, বাইক"],
  bike: ["Bicycle, delivery, cycle", "সাইকেল, ডেলিভারি"],
  parcel: ["Parcel, box, package, delivery", "পার্সেল, বাক্স, প্যাকেট, ডেলিভারি, বক্স"],
  "parcel-open": ["Open parcel, check before paying, unbox", "খোলা পার্সেল, দেখে টাকা, আনবক্স"],
  "parcel-check": ["Parcel arrived, delivered, checked", "পার্সেল পৌঁছেছে, ডেলিভারি হয়েছে, যাচাই"],
  plane: ["Plane, import, abroad, travel, air", "বিমান, আমদানি, বিদেশ, ভ্রমণ"],
  shop: ["Shop, store, pickup, outlet", "দোকান, স্টোর, পিকআপ, আউটলেট"],
  map: ["Map, whole country, area, travel, Bangladesh, local, made here", "মানচিত্র, সারা দেশ, এলাকা, ভ্রমণ, বাংলাদেশ, দেশি"],
  route: ["Route, track order, way", "পথ, অর্ডার ট্র্যাক, রাস্তা"],
  clock: ["Clock, time, hours, open, 24", "ঘড়ি, সময়, খোলা, ২৪ ঘণ্টা"],
  timer: ["Timer, fast, same day, express", "টাইমার, দ্রুত, একই দিনে, এক্সপ্রেস"],
  calendar: ["Calendar, days, date, booking, Friday, year", "ক্যালেন্ডার, দিন, তারিখ, বুকিং, শুক্রবার, বছর"],
  cash: ["Cash, cash on delivery, money, taka, COD", "নগদ, ক্যাশ অন ডেলিভারি, টাকা, সিওডি"],
  "cash-in-hand": ["Money in hand, pay later, cash on delivery", "হাতে টাকা, পরে টাকা, ক্যাশ অন ডেলিভারি"],
  card: ["Card, payment, visa, mastercard, EMI, installment", "কার্ড, পেমেন্ট, ভিসা, মাস্টারকার্ড, ইএমআই, কিস্তি"],
  wallet: ["Wallet, money, payment", "ওয়ালেট, মানিব্যাগ, পেমেন্ট"],
  mobile: ["Mobile, phone, bKash, Nagad, mobile payment", "মোবাইল, ফোন, বিকাশ, নগদ, মোবাইল পেমেন্ট"],
  bank: ["Bank, transfer, account", "ব্যাংক, ট্রান্সফার, অ্যাকাউন্ট"],
  receipt: ["Receipt, invoice, bill", "রসিদ, ইনভয়েস, বিল"],
  savings: ["Savings, save money, low price", "সঞ্চয়, সাশ্রয়, কম দাম"],
  percent: ["Percent, discount, sale, off, coupon", "শতকরা, ছাড়, সেল, ডিসকাউন্ট, কুপন"],
  offers: ["Price tag, offers, sale, price, coupon, voucher", "দামের ট্যাগ, অফার, সেল, দাম, কুপন"],
  "check-badge": ["Approved, original, authentic, genuine, quality, verified, trusted", "যাচাই করা, আসল, খাঁটি, অরিজিনাল, মান, কোয়ালিটি, ভেরিফাইড"],
  shield: ["Shield, warranty, safe, guarantee, protection", "ঢাল, ওয়ারেন্টি, নিরাপদ, গ্যারান্টি, সুরক্ষা"],
  lock: ["Lock, secure payment, safe, private, privacy", "তালা, নিরাপদ পেমেন্ট, গোপনীয়, গোপন"],
  medal: ["Medal, best, award, quality", "মেডেল, সেরা, পুরস্কার, মান, কোয়ালিটি"],
  trophy: ["Trophy, winner, best seller", "ট্রফি, বিজয়ী, বেস্ট সেলার"],
  "thumbs-up": ["Thumbs up, recommended, good, satisfaction, like, Facebook", "থাম্বস আপ, ভালো, পছন্দ, সন্তুষ্টি, লাইক, ফেসবুক"],
  star: ["Star, rating, reviews, favourite", "তারকা, রেটিং, রিভিউ, প্রিয়"],
  heart: ["Heart, love, favourite, wishlist, like", "হৃদয়, ভালোবাসা, প্রিয়, উইশলিস্ট, হার্ট, লাইক"],
  return: ["Return, money back, refund, change", "ফেরত, টাকা ফেরত, রিফান্ড, বদল, রিটার্ন"],
  exchange: ["Exchange, swap, replace, size change", "এক্সচেঞ্জ, বদল, পরিবর্তন, সাইজ বদল"],
  care: ["Care, made with love, handmade, charity", "যত্ন, ভালোবাসায় তৈরি, হাতে তৈরি, দান"],
  handshake: ["Handshake, trust, partner, deal", "করমর্দন, বিশ্বাস, পার্টনার, চুক্তি"],
  leaf: ["Leaf, natural, organic, fresh, herbal", "পাতা, প্রাকৃতিক, অর্গানিক, তাজা, ভেষজ"],
  recycle: ["Recycle, reuse, green", "রিসাইকেল, পুনর্ব্যবহার, পরিবেশ"],
  support: ["Question, help, support, FAQ", "প্রশ্ন, সাহায্য, সাপোর্ট, জিজ্ঞাসা"],
  headset: ["Headset, customer care, support, hotline", "হেডসেট, কাস্টমার কেয়ার, সাপোর্ট, হটলাইন"],
  chat: ["Chat, message, WhatsApp, Messenger", "চ্যাট, মেসেজ, হোয়াটসঅ্যাপ, মেসেঞ্জার"],
  chats: ["Conversation, talk, reviews, community", "আলাপ, কথা, রিভিউ, কমিউনিটি"],
  repair: ["Wrench, repair, service, installation, fix, tool", "রেঞ্চ, মেরামত, সার্ভিস, ইনস্টলেশন, ঠিক করা, যন্ত্র"],
  info: ["Information, about, details", "তথ্য, আমাদের কথা, বিস্তারিত"],
  guide: ["Open book, guide, manual, read, blog", "খোলা বই, গাইড, নির্দেশনা, পড়া, ব্লগ"],
  shirt: ["Shirt, clothes, fashion, T-shirt, size, dress, cotton, saree, panjabi, fabric", "শার্ট, কাপড়, ফ্যাশন, টি-শার্ট, সাইজ, জামা, সুতি, শাড়ি, পাঞ্জাবি"],
  shoes: ["Footprints, shoes, sandals", "পায়ের ছাপ, জুতা, স্যান্ডেল"],
  handbag: ["Handbag, bag, purse", "হ্যান্ডব্যাগ, ব্যাগ, পার্স"],
  watch: ["Watch, wristwatch, time", "হাতঘড়ি, ঘড়ি, সময়"],
  glasses: ["Glasses, sunglasses, eyewear", "চশমা, সানগ্লাস"],
  gem: ["Gem, jewellery, diamond, premium, ring, gold", "রত্ন, গয়না, হীরা, প্রিমিয়াম, আংটি, সোনা"],
  beauty: ["Sparkles, beauty, new, skin care, clean, makeup, cosmetics", "ঝলমল, রূপচর্চা, নতুন, ত্বকের যত্ন, পরিষ্কার, সৌন্দর্য, মেকআপ, প্রসাধনী"],
  scissors: ["Scissors, tailor, salon, cut, hair", "কাঁচি, দর্জি, সেলুন, কাটা, চুল"],
  ruler: ["Ruler, size guide, measure", "স্কেল, সাইজ গাইড, মাপ"],
  baby: ["Baby, kids, children", "শিশু, বাচ্চা, বেবি"],
  toy: ["Toy, blocks, kids, play", "খেলনা, ব্লক, বাচ্চা, খেলা"],
  book: ["Book, reading, author", "বই, পড়া, লেখক"],
  pencil: ["Pencil, stationery, custom, engraving", "পেনসিল, স্টেশনারি, কাস্টম, লেখা"],
  school: ["School, graduation, course, education", "স্কুল, শিক্ষা, কোর্স, গ্র্যাজুয়েশন"],
  luggage: ["Luggage, travel, tour, suitcase", "লাগেজ, ভ্রমণ, ট্যুর, সুটকেস"],
  laptop: ["Laptop, computer, electronics", "ল্যাপটপ, কম্পিউটার, ইলেকট্রনিকস, ইলেকট্রনিক্স"],
  headphones: ["Headphones, music, audio, earphones", "হেডফোন, গান, অডিও, ইয়ারফোন"],
  camera: ["Camera, photo, picture", "ক্যামেরা, ছবি"],
  tv: ["TV, television, screen", "টিভি, টেলিভিশন, স্ক্রিন"],
  plug: ["Plug, electric, power, charger", "প্লাগ, বিদ্যুৎ, পাওয়ার, চার্জার"],
  lamp: ["Lamp, light, home decor", "বাতি, আলো, ঘর সাজানো, লাইট"],
  sofa: ["Sofa, furniture, living room", "সোফা, আসবাব, বসার ঘর"],
  bed: ["Bed, bedroom, bedsheet, mattress", "বিছানা, শোবার ঘর, বেডশিট, তোশক"],
  kitchen: ["Pot, kitchen, cooking, spice", "হাঁড়ি, রান্নাঘর, রান্না, মসলা"],
  food: ["Fork and knife, food, restaurant, meal, rice", "কাঁটাচামচ, খাবার, রেস্তোরাঁ, চাল"],
  fruit: ["Apple, fruit, fresh", "আপেল, ফল, তাজা"],
  vegetable: ["Carrot, vegetables, grocery", "গাজর, সবজি, মুদি"],
  milk: ["Milk, dairy, bottle", "দুধ, দুগ্ধজাত, বোতল"],
  fish: ["Fish, seafood", "মাছ, সামুদ্রিক মাছ"],
  meat: ["Meat, beef, halal", "মাংস, গরু, হালাল"],
  sweets: ["Cookie, sweets, bakery, snacks, honey", "বিস্কুট, মিষ্টি, বেকারি, নাস্তা, মধু"],
  tea: ["Cup, tea, coffee, drink", "কাপ, চা, কফি, পানীয়"],
  flower: ["Flower, bouquet, perfume", "ফুল, তোড়া, সুগন্ধি"],
  plant: ["Plant, seedling, garden, farm, tree", "গাছ, চারা, বাগান, খামার"],
  medicine: ["Pill, medicine, health, pharmacy", "বড়ি, ওষুধ, স্বাস্থ্য, ফার্মেসি"],
  sport: ["Dumbbell, sport, gym, fitness", "ডাম্বেল, খেলাধুলা, জিম, ফিটনেস"],
  game: ["Gamepad, games, gaming, console", "গেমপ্যাড, গেম, গেমিং, কনসোল"],
  car: ["Car, auto parts, vehicle", "গাড়ি, যন্ত্রাংশ, যানবাহন"],
  pet: ["Paw, pets, cat, dog", "থাবা, পোষা প্রাণী, বিড়াল, কুকুর"],
  paint: ["Brush, paint, art, craft", "তুলি, রং, আর্ট, কারুশিল্প"],
  gift: ["Gift, present, free gift, wrapping", "উপহার, গিফট, ফ্রি গিফট, মোড়ক"],
  cake: ["Cake, birthday", "কেক, জন্মদিন"],
  party: ["Party, celebration, wedding", "পার্টি, উৎসব, বিয়ে"],
  fire: ["Flame, hot, trending, best seller, fire", "আগুন, হট, জনপ্রিয়, বেস্ট সেলার, হট সেল"],
  bolt: ["Lightning, flash sale, fast, power", "বিদ্যুৎ, ফ্ল্যাশ সেল, দ্রুত, পাওয়ার"],
  rocket: ["Rocket, launch, new, fast", "রকেট, নতুন, দ্রুত"],
  crown: ["Crown, premium, VIP, best", "মুকুট, প্রিমিয়াম, ভিআইপি, সেরা"],
  moon: ["Moon and star, Eid, Ramadan, night, mosque, prayer", "চাঁদ তারা, ঈদ, রমজান, রাত, মসজিদ, নামাজ"],
  sun: ["Sun, summer, day", "সূর্য, গরমকাল, দিন, রোদ"],
  winter: ["Snowflake, winter, cold, frozen, ice", "তুষার, শীত, ঠান্ডা, ফ্রোজেন, বরফ"],
  water: ["Drop, water, washable, waterproof, pure", "ফোঁটা, পানি, ধোয়া যায়, ওয়াটারপ্রুফ, বিশুদ্ধ"],
  rain: ["Umbrella, rain, monsoon, water, waterproof", "ছাতা, বৃষ্টি, বর্ষা, পানি, ওয়াটারপ্রুফ"],
  call: ["Phone call, hotline, contact", "ফোন কল, হটলাইন, যোগাযোগ"],
  mail: ["Envelope, email, newsletter, letter", "খাম, ইমেইল, নিউজলেটার, চিঠি"],
  send: ["Paper plane, send, message, Telegram, share", "কাগজের বিমান, পাঠান, মেসেজ, টেলিগ্রাম, শেয়ার"],
  web: ["Globe, website, world, international", "গ্লোব, ওয়েবসাইট, বিশ্ব, আন্তর্জাতিক"],
  place: ["Map pin, address, location, showroom", "ম্যাপ পিন, ঠিকানা, লোকেশন, শোরুম"],
  team: ["People, team, customers, community, family", "মানুষ, টিম, ক্রেতা, কমিউনিটি, গ্রাহক, পরিবার"],
  smile: ["Smile, happy customers, satisfaction", "হাসি, খুশি ক্রেতা, সন্তুষ্টি"],
  home: ["Home, house, start", "হোম, বাড়ি, শুরু"],
  categories: ["Squares, categories, all products", "চারকোনা, ক্যাটাগরি, সব পণ্য"],
  search: ["Magnifier, search, find", "আতশকাচ, খোঁজ, সার্চ"],
  compare: ["Scales, compare, weight", "দাঁড়িপাল্লা, তুলনা, ওজন"],
  bag: ["Shopping bag, cart, order", "শপিং ব্যাগ, কার্ট, অর্ডার"],
  cart: ["Shopping cart, trolley, order", "শপিং কার্ট, ট্রলি, অর্ডার"],
  basket: ["Basket, grocery, order", "ঝুড়ি, মুদি, অর্ডার"],
  account: ["Person, account, profile", "ব্যক্তি, অ্যাকাউন্ট, প্রোফাইল"],
  link: ["Link, chain", "লিংক, শিকল"],
  page: ["Page, document, terms", "পৃষ্ঠা, ডকুমেন্ট, শর্ত"],
  news: ["Newspaper, news, blog", "খবরের কাগজ, খবর, ব্লগ"],
  eye: ["Eye, view, see before you buy", "চোখ, দেখুন, দেখে কিনুন"],
  bell: ["Bell, notification, reminder", "ঘণ্টা, নোটিফিকেশন, মনে করানো"],
  check: ["Tick, yes, done, included", "টিক, হ্যাঁ, সম্পন্ন, আছে"],
  play: ["Play, video, watch", "প্লে, ভিডিও, দেখুন"],
  download: ["Download, file, app, digital", "ডাউনলোড, ফাইল, অ্যাপ, ডিজিটাল"],
};

const fold = (text: string) => text.toLocaleLowerCase().normalize("NFC");

/** The icon's own word in a reader's language. */
export function storefrontIconLabel(name: StorefrontIconName, language: string): string {
  return STOREFRONT_ICON_WORDS[name][language.startsWith("bn") ? 1 : 0].split(", ")[0]!;
}

/**
 * The icons a merchant means, the nearest first: he types in either language,
 * whatever the dashboard speaks. With `any` one word that fits is enough (the
 * title beside the icon: "Free delivery in Dhaka"), else every word must.
 */
export function storefrontIconsFor(query: string, names: readonly StorefrontIconName[], any = false): StorefrontIconName[] {
  const asked = fold(query).split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => word.length > (any ? 2 : 0));
  if (asked.length === 0) return any ? [] : [...names];
  const scored = names.map((name) => {
    const said = STOREFRONT_ICON_WORDS[name].flatMap((words) => fold(words).split(", "));
    const hits = asked.map((word) => {
      const best = said.findIndex((each) => each.split(" ").some((part) => (any ? part === word : part.startsWith(word))));
      return best < 0 ? 0 : best === 0 || best === STOREFRONT_ICON_WORDS[name][0].split(", ").length ? 3 : 2;
    });
    const fits = any ? hits.some(Boolean) : hits.every(Boolean);
    return { name, score: fits ? hits.reduce<number>((sum, hit) => sum + hit, 0) : 0 };
  });
  return scored.filter((each) => each.score > 0).sort((a, b) => b.score - a.score).map((each) => each.name);
}
