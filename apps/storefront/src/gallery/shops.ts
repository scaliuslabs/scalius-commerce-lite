/**
 * Seven whole shops, one for each kind the themes are made for and one that
 * has almost nothing: each with its own goods, categories, words and number of
 * goods, so a theme is looked at with what it is for (docs/STOREFRONT-QUALITY.md).
 *
 * A photo is a drawn one unless SCALIUS_GALLERY_PHOTOS names a JSON file of
 * `{ "<shop>/<name of the goods>": "<address of a photo>" }`.
 */
import { cardProduct, imageUrl, productDetail, REAL_SHAPES, type CardProduct, type MenuItem } from "./fixtures";
import { existsSync, readFileSync } from "node:fs";

export const GALLERY_SHOPS = ["electronics", "grocery", "kitchen", "clothes", "home", "honey", "new", "maker", "table", "craft", "shoes"] as const;
export type GalleryShop = (typeof GALLERY_SHOPS)[number];

interface Goods {
  en: string;
  bn: string;
  /** The category's place in the shop's list. */
  in: number;
  price: number;
  old?: number;
  /** "Label: value", as the merchant keeps them. */
  specs?: string[];
  pack?: string;
  /** The first words of its description. */
  words?: string;
  colours?: Array<[string, string]>;
  sizes?: string[];
  rating?: [number, number];
  soldOut?: true;
  photo?: false;
  /** Its colours are chosen by their photos. */
  look?: "photo";
  /** What its sizes are called, "Size" else. */
  size?: string;
}

interface Shop {
  name: [en: string, bn: string];
  tagline: string;
  categories: Array<[en: string, bn: string, children?: string[]]>;
  /** How many goods the shop says it has; its list repeats. */
  total: number;
  goods: Goods[];
  /** The photo the shop opens with (a name in the photos' file) and what it says; most small shops have none. */
  banner?: { photo: string; heading: [string, string]; text: [string, string]; button: [string, string] };
}

const INK: [string, string] = ["Black", "#1c1c1c"];
const SAND: [string, string] = ["Sand", "#c9b592"];
const NAVY: [string, string] = ["Navy", "#26324f"];
const RUST: [string, string] = ["Rust", "#a4502c"];
const PALM: [string, string] = ["Palm", "#3f6b45"];
const MILK: [string, string] = ["Milk", "#f3efe6"];

const OWN_SHOPS: Record<Exclude<GalleryShop, "shoes">, Shop> = {
  electronics: {
    name: ["Volt Gadgets", "ভোল্ট গ্যাজেটস"],
    tagline: "Genuine gadgets with official warranty, delivered to all 64 districts.",
    total: 1240,
    banner: { photo: "#banners/1", heading: ["Desk week: up to 20% off", "ডেস্ক সপ্তাহ: ২০% পর্যন্ত ছাড়"], text: ["Keyboards, stands and chargers, until Sunday", "কিবোর্ড, স্ট্যান্ড ও চার্জার, রবিবার পর্যন্ত"], button: ["See the offers", "অফার দেখুন"] },
    categories: [
      ["Keyboards & mice", "কিবোর্ড ও মাউস", ["Wireless keyboards", "Mechanical", "Mice", "Desk mats"]], ["Chargers & cables", "চার্জার ও ক্যাবল", ["GaN chargers", "USB-C cables", "Car chargers"]],
      ["Power banks", "পাওয়ার ব্যাংক"], ["Speakers", "স্পিকার", ["Bluetooth", "Soundbars"]], ["Laptop stands", "ল্যাপটপ স্ট্যান্ড"], ["Hubs & docks", "হাব ও ডক"], ["Lights", "লাইট"], ["Sleeves & bags", "স্লিভ ও ব্যাগ"],
      ["Phones", "ফোন", ["Samsung", "Xiaomi", "Realme"]], ["Laptops", "ল্যাপটপ"], ["Wearables", "ওয়্যারেবল"], ["Smart home", "স্মার্ট হোম"],
    ],
    goods: [
      { en: "QuietKey Wireless Keyboard", bn: "কোয়ায়েটকি ওয়্যারলেস কিবোর্ড", in: 0, price: 2890, old: 3400, specs: ["Link: 2.4 GHz", "Weight: 620 g", "Warranty: 2 years"], rating: [4.6, 214] },
      { en: "Orbit GaN Charger 65W, two ports, folding plug", bn: "অরবিট গ্যান চার্জার ৬৫ ওয়াট, দুই পোর্ট", in: 1, price: 2450, specs: ["Link: USB-C x 2", "Weight: 118 g", "Warranty: 18 months"], rating: [4.8, 402] },
      { en: "Vault 10K Power Bank", bn: "ভল্ট ১০কে পাওয়ার ব্যাংক", in: 2, price: 1990, old: 2300, specs: ["Link: USB-C", "Weight: 212 g", "Warranty: 1 year"], rating: [4.4, 96] },
      { en: "Echo Mini Bluetooth Speaker", bn: "ইকো মিনি ব্লুটুথ স্পিকার", in: 3, price: 1650, specs: ["Link: Bluetooth 5.3", "Weight: 180 g", "Warranty: 1 year"], rating: [4.2, 58] },
      { en: "Frame Aluminum Laptop Stand", bn: "ফ্রেম অ্যালুমিনিয়াম ল্যাপটপ স্ট্যান্ড", in: 4, price: 2150, specs: ["Link: None", "Weight: 860 g", "Warranty: 5 years"] },
      { en: "Dock 7-in-1 USB-C Hub, HDMI 4K, card reader, 100W", bn: "ডক ৭-ইন-১ ইউএসবি-সি হাব", in: 5, price: 3490, old: 3990, specs: ["Link: USB-C", "Weight: 96 g", "Warranty: 1 year"], rating: [4.7, 131] },
      { en: "Beam Magnetic Desk Light", bn: "বিম ম্যাগনেটিক ডেস্ক লাইট", in: 6, price: 1780, specs: ["Link: Magnetic", "Weight: 240 g", "Warranty: 1 year"] },
      { en: "Pebble Silent Mouse", bn: "পেবল সাইলেন্ট মাউস", in: 0, price: 990, specs: ["Link: Bluetooth 5.3", "Weight: 74 g", "Warranty: 2 years"], rating: [4.5, 640] },
      { en: "Halo Magnetic Phone Stand", bn: "হ্যালো ম্যাগনেটিক ফোন স্ট্যান্ড", in: 4, price: 1290, specs: ["Link: Magnetic", "Weight: 340 g"], soldOut: true },
      { en: "Loom Braided USB-C Cable", bn: "লুম ব্রেইডেড ইউএসবি-সি ক্যাবল", in: 1, price: 490, specs: ["Link: USB-C", "Weight: 38 g", "Warranty: 1 year"], rating: [4.3, 88] },
      { en: "Metro Tech Sleeve", bn: "মেট্রো টেক স্লিভ", in: 7, price: 1450, specs: ["Link: None", "Weight: 180 g", "Warranty: 6 months"] },
    ],
  },
  grocery: {
    name: ["Taja Bazar", "তাজা বাজার"],
    tagline: "Groceries at your door in two hours.",
    total: 486,
    categories: [["Honey & gur", "মধু ও গুড়"], ["Tea & coffee", "চা ও কফি"], ["Oil & ghee", "তেল ও ঘি"], ["Spices", "মসলা"], ["Kitchen", "রান্নাঘর"], ["Glasses & cups", "গ্লাস ও কাপ"], ["Cleaning", "পরিষ্কার"], ["Baby care", "শিশুর যত্ন"], ["Fruit & vegetables", "ফল ও সবজি"]],
    banner: { photo: "Dhaka Spice Tin", heading: ["Seven whole spices, one tin", "সাত পদ মশলা, এক কৌটায়"], text: ["Ground at home, ৳650", "ঘরে গুঁড়া করুন, ৳৬৫০"], button: ["See spices", "মশলা দেখুন"] },
    goods: [
      { en: "Sundarban Honey", bn: "সুন্দরবনের মধু", in: 0, price: 780, old: 850, pack: "500 g", rating: [4.9, 312] },
      { en: "Srimangal Black Tea", bn: "শ্রীমঙ্গল চা", in: 1, price: 290, pack: "250 g" },
      { en: "Cold-Pressed Mustard Oil", bn: "ঘানি ভাঙা সরিষার তেল", in: 2, price: 340, pack: "1 l" },
      { en: "Date Palm Gur", bn: "খেজুরের গুড়", in: 0, price: 420, pack: "1 kg" },
      { en: "Dhaka Spice Tin, seven whole spices", bn: "ঢাকা মসলার কৌটা, সাত রকম আস্ত মসলা", in: 3, price: 650, old: 720, pack: "7 x 40 g" },
      { en: "Tong Tea Glass", bn: "টং চায়ের গ্লাস", in: 5, price: 240, pack: "Set of 6" },
      { en: "Press Glass Storage Set", bn: "কাচের কৌটার সেট", in: 4, price: 1290, pack: "Set of 3", soldOut: true },
      { en: "Loop Silicone Utensil Set", bn: "সিলিকন চামচের সেট", in: 4, price: 890, pack: "5 pieces" },
      { en: "Morning Mug", bn: "সকালের মগ", in: 5, price: 320, pack: "350 ml", colours: [PALM, RUST, NAVY] },
      { en: "Bela Acacia Chopping Board", bn: "কাঠের চপিং বোর্ড", in: 4, price: 990, pack: "38 x 24 cm" },
    ],
  },
  kitchen: {
    name: ["Nahar's Kitchen", "নাহারের রান্নাঘর"],
    tagline: "Honey, tea and gur from people we know. Order a day before.",
    total: 11,
    categories: [["Honey and sweet", "মধু ও মিষ্টি"], ["Tea", "চা"], ["For the table", "খাবার টেবিলের জন্য"]],
    goods: [
      { en: "Sundarban Honey", bn: "সুন্দরবনের মধু", in: 0, price: 780, pack: "500 g", words: "Raw honey from the mangroves, taken in April. 500 g jar." },
      { en: "Date Palm Gur", bn: "খেজুরের গুড়", in: 0, price: 420, pack: "1 kg", words: "Winter date palm, boiled the same morning. Sold by the round." },
      { en: "Cold-Pressed Mustard Oil", bn: "ঘানি ভাঙা সরিষার তেল", in: 0, price: 340, pack: "1 l", words: "Pressed in a wooden ghani, sharp and clean. 1 litre." },
      { en: "Mango Pickle", bn: "আমের আচার", in: 0, price: 260, pack: "400 g", photo: false, words: "Green mango, mustard and garlic, two weeks in the sun." },
      { en: "Srimangal Black Tea", bn: "শ্রীমঙ্গল চা", in: 1, price: 290, pack: "250 g", words: "Second flush from Srimangal, strong enough for milk." },
      { en: "Tong Tea Glass", bn: "টং চায়ের গ্লাস", in: 1, price: 240, pack: "Set of 6", words: "The small ribbed glass of the tea stall, set of six." },
      { en: "Adda Teapot", bn: "আড্ডা টিপট", in: 1, price: 1650, colours: [PALM, MILK], words: "Holds six cups, with a cane handle that stays cool." },
      { en: "Morning Mug", bn: "সকালের মগ", in: 1, price: 320, colours: [PALM, RUST, NAVY], words: "350 ml, glazed inside and out, goes in the machine." },
      { en: "Rice Plate and Bowl", bn: "ভাতের থালা ও বাটি", in: 2, price: 890, colours: [MILK, NAVY] },
      { en: "Rickshaw Tray", bn: "রিকশা ট্রে", in: 2, price: 1150, colours: [PALM, RUST] },
      { en: "Mango Wood Board", bn: "আম কাঠের বোর্ড", in: 2, price: 740, soldOut: true },
    ],
  },
  clothes: {
    name: ["Rupkotha", "রূপকথা"],
    tagline: "Bags, shoes and cotton made in Dhaka.",
    total: 184,
    categories: [["Bags", "ব্যাগ", ["Totes", "Backpacks", "Crossbody bags", "Travel"]], ["Shoes", "জুতা", ["Boots", "Sneakers", "Loafers", "Slides"]], ["Clothes", "পোশাক"], ["New in", "নতুন"], ["Under ৳2,000", "২,০০০ টাকার নিচে"]],
    banner: { photo: "#banners/0", heading: ["Cotton for the hot months", "গরমের দিনের সুতি"], text: ["Cut and sewn in Dhaka", "ঢাকায় কাটা ও সেলাই"], button: ["See the new pieces", "নতুনগুলো দেখুন"] },
    goods: [
      { en: "Orin Commuter Tote", bn: "ওরিন কমিউটার টোট", in: 0, price: 3290, colours: [SAND, INK] },
      { en: "Block Print Wool Shawl - 2027", bn: "ব্লক প্রিন্ট উলের শাল", in: 2, price: 1850, colours: [RUST, PALM, INK, NAVY, SAND, MILK], look: "photo" },
      { en: "Ridge Chelsea Boots", bn: "রিজ চেলসি বুট", in: 1, price: 5890, old: 6900, colours: [RUST, INK], sizes: ["40", "41", "42", "43"] },
      { en: "Tidal Rolltop Backpack", bn: "টাইডাল রোলটপ ব্যাকপ্যাক", in: 0, price: 4150, colours: [NAVY, INK, PALM] },
      { en: "Aster Studio Clogs", bn: "অ্যাস্টার স্টুডিও ক্লগ", in: 1, price: 2241, old: 2641, colours: [MILK, INK], sizes: ["38", "39", "40", "41", "42"] },
      { en: "Mini Crescent Crossbody", bn: "মিনি ক্রিসেন্ট ক্রসবডি", in: 0, price: 2650, colours: [INK, RUST, SAND, PALM, NAVY] },
      { en: "Metro Low-Top Sneakers", bn: "মেট্রো লো-টপ স্নিকার্স", in: 1, price: 4490, colours: [MILK, INK], sizes: ["40", "41", "42", "43", "44"] },
      { en: "Field Canvas Messenger", bn: "ফিল্ড ক্যানভাস মেসেঞ্জার", in: 0, price: 3750, colours: [SAND, PALM], soldOut: true },
      { en: "Nila City Loafers", bn: "নীলা সিটি লোফার", in: 1, price: 3890, colours: [INK, RUST], sizes: ["38", "39", "40"] },
      { en: "Weekender Duffel 35L", bn: "উইকেন্ডার ডাফেল ৩৫ লি.", in: 0, price: 5200, colours: [NAVY] },
      { en: "Dune Leather Slides", bn: "ডিউন লেদার স্লাইড", in: 1, price: 1890, sizes: ["40", "41", "42"] },
    ],
  },
  home: {
    name: ["Alo Ghor", "আলো ঘর"],
    tagline: "Lamps, wood and cloth for rooms people live in.",
    total: 46,
    categories: [["Living room", "বসার ঘর", ["Mirrors", "Shelves", "Vases"]], ["Bedroom", "শোবার ঘর", ["Throws", "Cushions", "Baskets"]], ["Lights", "আলো", ["Table lamps", "Pendants", "Lanterns"]]],
    banner: { photo: "#banners/3", heading: ["Light a room by hand", "হাতে গড়া আলো"], text: ["Clay, cane and linen from workshops we visit", "মাটি, বেত ও লিনেন, আমাদের চেনা কারিগরের হাতে"], button: ["See the lamps", "ল্যাম্প দেখুন"] },
    goods: [
      { en: "Arka Round Wall Mirror", bn: "আর্কা গোল দেয়াল আয়না", in: 0, price: 7490, specs: ["Size: 60 cm", "Material: Brass"] },
      { en: "Mira Pleated Bedside Lamp", bn: "মীরা প্লিটেড বেডসাইড ল্যাম্প", in: 2, price: 4850, specs: ["Size: 38 x 24 cm", "Material: Linen, oak"] },
      { en: "Dhara Cotton Throw", bn: "ধারা সুতি চাদর", in: 1, price: 2659, old: 3059, specs: ["Size: 130 x 170 cm", "Material: Cotton"] },
      { en: "Kori Oak Floating Shelf", bn: "কড়ি ওক শেলফ", in: 0, price: 3890, specs: ["Size: 80 x 20 cm", "Material: Oak"] },
      { en: "Luma Ribbed Glass Lantern", bn: "লুমা কাচের লণ্ঠন", in: 2, price: 2190, specs: ["Size: 28 x 14 cm", "Material: Glass"] },
      { en: "Noor Ceramic Vase", bn: "নূর সিরামিক ফুলদানি", in: 0, price: 1980, specs: ["Size: 24 x 12 cm", "Material: Stoneware"] },
      { en: "Jute Nest Storage Basket", bn: "পাটের ঝুড়ি", in: 1, price: 1450, specs: ["Size: 35 x 30 cm", "Material: Jute"] },
      { en: "Terra Scented Candle Trio", bn: "টেরা সুগন্ধি মোমবাতি", in: 2, price: 1290, specs: ["Size: 3 x 90 g", "Material: Soy wax"], colours: [["Cedar", "#6e4a33"], ["Amber", "#d9a441"], ["Milk", "#f3efe6"]] },
      { en: "Soma Handloom Cushion Cover", bn: "সোমা তাঁতের কুশন কভার", in: 1, price: 890, specs: ["Size: 45 x 45 cm", "Material: Cotton"] },
    ],
  },
  honey: {
    name: ["Sundarban Honey", "সুন্দরবনের মধু"],
    tagline: "Raw honey from the mangrove forest.",
    total: 1,
    categories: [],
    goods: [{ en: "Sundarban Honey", bn: "সুন্দরবনের মধু", in: 0, price: 780, old: 950, pack: "500 g", rating: [4.9, 312] }],
  },
  // One maker of a few dear things.
  maker: {
    name: ["Halo", "হ্যালো"],
    tagline: "Quiet tools for a desk you like to sit at.",
    total: 9,
    categories: [["Sound", "শব্দ"], ["Desk", "ডেস্ক"], ["Power", "পাওয়ার"]],
    banner: { photo: "#banners/1", heading: ["A desk that gets out of the way", "যে ডেস্ক কাজে বাধা দেয় না"], text: ["Seven tools, one drawer of cables less", "সাতটি জিনিস, এক ড্রয়ার তার কম"], button: ["See the tools", "দেখুন"] },
    goods: [
      { en: "Echo Mini Bluetooth Speaker", bn: "ইকো মিনি ব্লুটুথ স্পিকার", in: 0, price: 1650, specs: ["Battery: 14 hours", "Weight: 180 g", "Water: IP67"], colours: [["Sand", "#b9a68c"], ["Blue", "#2f4d73"], ["Black", "#1c1c1c"]], rating: [4.7, 318] },
      { en: "QuietKey Wireless Keyboard", bn: "কোয়ায়েটকি ওয়্যারলেস কিবোর্ড", in: 1, price: 2890, specs: ["Battery: 8 months", "Weight: 620 g", "Link: 2.4 GHz"], colours: [["Mist", "#e6e5e1"], ["Graphite", "#4a4c50"]], sizes: ["English only", "With বাংলা"], size: "Layout", rating: [4.6, 214] },
      { en: "Pebble Silent Mouse", bn: "পেবল সাইলেন্ট মাউস", in: 1, price: 990, specs: ["Battery: 12 months", "Weight: 74 g", "Link: Bluetooth 5.3"], colours: [["Mist", "#e6e5e1"], ["Graphite", "#4a4c50"], ["Sage", "#b9c4ae"]], rating: [4.5, 640] },
      { en: "Halo Magnetic Phone Stand", bn: "হ্যালো ম্যাগনেটিক ফোন স্ট্যান্ড", in: 1, price: 1290, specs: ["Weight: 340 g"], colours: [["Silver", "#d6d6d8"], ["Black", "#1c1c1c"]] },
      { en: "Beam Magnetic Desk Light", bn: "বিম ম্যাগনেটিক ডেস্ক লাইট", in: 1, price: 1780, specs: ["Light: 2700 to 6500 K"], colours: [["White", "#f4f4f2"], ["Black", "#1c1c1c"]] },
      { en: "Vault 10K Power Bank", bn: "ভল্ট ১০কে পাওয়ার ব্যাংক", in: 2, price: 1990, specs: ["Charge: 10,000 mAh"], colours: [["White", "#f4f4f2"], ["Navy", "#26324f"], ["Black", "#1c1c1c"]] },
      { en: "Orbit GaN Charger 65W", bn: "অরবিট গ্যান চার্জার ৬৫ ওয়াট", in: 2, price: 2450, specs: ["Power: 65 W"], colours: [["White", "#f4f4f2"], ["Black", "#1c1c1c"]] },
      { en: "Frame Aluminum Laptop Stand", bn: "ফ্রেম অ্যালুমিনিয়াম ল্যাপটপ স্ট্যান্ড", in: 1, price: 2150, specs: ["Weight: 860 g"], colours: [["Silver", "#d6d6d8"], ["Graphite", "#4a4c50"]] },
      { en: "Loom Braided USB-C Cable", bn: "লুম ব্রেইডেড ইউএসবি-সি ক্যাবল", in: 2, price: 490, sizes: ["1 m", "2 m"], size: "Length", colours: [["Stone", "#cfc9bf"], ["Black", "#1c1c1c"]] },
    ],
  },
  // Things for the kitchen and the table.
  table: {
    name: ["Shada", "শাদা"],
    tagline: "Pots, plates and spice for a table that is never empty.",
    total: 64,
    categories: [["Cook", "রান্না", ["Kettles", "Knives", "Boards"]], ["Serve", "পরিবেশন"], ["Store", "সংরক্ষণ"], ["Wear", "পোশাক"]],
    banner: { photo: "#banners/4", heading: ["Good things for hungry people", "ক্ষুধার্তদের জন্য ভালো জিনিস"], text: ["Brass, stoneware and spice, made to be used", "পিতল, পোড়ামাটি ও মসলা, ব্যবহারের জন্য"], button: ["Fill the table", "টেবিল সাজান"] },
    goods: [
      { en: "Dhaka Spice Tin", bn: "ঢাকা মসলার কৌটা", in: 2, price: 650, old: 720, pack: "7 x 40 g", rating: [4.8, 186] },
      { en: "Ember Pour-Over Kettle 1L", bn: "এম্বার কেটলি ১ লি.", in: 0, price: 3490, pack: "1 l", colours: [["Steel", "#b9bbbf"], ["Black", "#1c1c1c"]], rating: [4.7, 92] },
      { en: "Kansa Serve Bowl", bn: "কাঁসার বাটি", in: 1, price: 1890, old: 2200, pack: "18 cm", sizes: ["14 cm", "18 cm", "22 cm"], size: "Diameter" },
      { en: "Bela Acacia Chopping Board", bn: "কাঠের চপিং বোর্ড", in: 0, price: 990, pack: "38 x 24 cm", sizes: ["Small", "Medium", "Large"], rating: [4.6, 74] },
      { en: "Shada Stoneware Dinner Set", bn: "শাদা ডিনার সেট", in: 1, price: 5400, old: 6200, pack: "12 pieces", colours: [["Cloud", "#efede8"], ["Ink", "#2d3038"]] },
      { en: "Ripple Double-Wall Tumbler Pair", bn: "রিপল গ্লাস জোড়া", in: 1, price: 790, pack: "2 x 250 ml", colours: [["Clear", "#e7eef0"], ["Smoke", "#77797c"], ["Amber", "#d98a1f"]] },
      { en: "Nori Chef Knife 8-inch", bn: "নোরি শেফ নাইফ", in: 0, price: 2250, pack: "20 cm" },
      { en: "Press Glass Storage Set", bn: "কাচের কৌটার সেট", in: 2, price: 1290, old: 1490, pack: "Set of 3", sizes: ["3", "5", "8"], size: "Set" },
      { en: "Loop Silicone Utensil Set", bn: "সিলিকন চামচের সেট", in: 0, price: 890, old: 990, pack: "5 pieces", colours: [["Charcoal", "#3a3c40"], ["Sage", "#9aae90"], ["Clay", "#c4573a"]] },
      { en: "Soma Cross-Back Linen Apron", bn: "লিনেন অ্যাপ্রন", in: 3, price: 1190, pack: "One size", colours: [["Oat", "#e3d8c5"], ["Clay", "#b7573a"], ["Moss", "#3f4a35"]] },
    ],
  },
  // Colour and craft.
  craft: {
    name: ["Moyur", "ময়ূর"],
    tagline: "Block print, brass and thread from forty workshops.",
    total: 38,
    categories: [["Wear", "পরার", ["Shawls", "Bangles", "Bags"]], ["Table", "টেবিল"], ["Home", "ঘর"], ["Gifts", "উপহার"]],
    banner: { photo: "#shawl/0", heading: ["Colour, made by hand", "হাতে গড়া রং"], text: ["Block print, brass and thread from forty workshops in Bangladesh", "বাংলাদেশের চল্লিশ কারখানার ব্লক প্রিন্ট, পিতল ও সুতা"], button: ["See what is new", "নতুন দেখুন"] },
    goods: [
      { en: "Kansa Serve Bowl", bn: "কাঁসার বাটি", in: 1, price: 1890, sizes: ["14 cm", "18 cm", "22 cm"], size: "Diameter", rating: [4.9, 64] },
      { en: "Block Print Wool Shawl - 2027", bn: "ব্লক প্রিন্ট উলের শাল", in: 0, price: 1850, colours: [RUST, PALM, INK, NAVY, SAND, MILK], look: "photo" },
      { en: "Terra Scented Candle Trio", bn: "টেরা সুগন্ধি মোমবাতি", in: 3, price: 1290, colours: [["Cedar", "#6e4a33"], ["Amber", "#d9a441"], ["Milk", "#f3efe6"]] },
      { en: "Soma Handloom Cushion Cover", bn: "সোমা তাঁতের কুশন কভার", in: 2, price: 890, old: 990, sizes: ["45 cm", "50 cm"], colours: [["Indigo", "#4a6482"], ["Clay", "#c98a6b"]] },
      { en: "Noor Ceramic Vase", bn: "নূর সিরামিক ফুলদানি", in: 2, price: 1980 },
      { en: "Orin Commuter Tote", bn: "ওরিন টোট", in: 0, price: 3290, colours: [SAND, INK] },
      { en: "Dhaka Spice Tin", bn: "ঢাকা মসলার কৌটা", in: 1, price: 650 },
      { en: "Jute Nest Storage Basket", bn: "পাটের ঝুড়ি", in: 2, price: 1450 },
      { en: "Passport Travel Wallet", bn: "পাসপোর্ট ওয়ালেট", in: 3, price: 1590, colours: [["Tan", "#b5622d"], ["Green", "#2f4a3a"], ["Black", "#1c1c1c"]] },
    ],
  },
  // The first evening of a shop: three things, no photo, no category.
  new: {
    name: ["Mitu's Shop", "মিতুর দোকান"],
    tagline: "",
    total: 3,
    categories: [],
    goods: [
      { en: "Hand-stitched Nakshi Kantha", bn: "হাতে সেলাই নকশিকাঁথা", in: 0, price: 4200, photo: false },
      { en: "Cotton Cushion Cover", bn: "সুতি কুশন কভার", in: 0, price: 450, photo: false },
      { en: "Baby Quilt", bn: "শিশুর কাঁথা", in: 0, price: 1250, photo: false },
    ],
  },
};

/** The clothes shop's shoes under a name and a photo of their own. */
const SHOPS: Record<GalleryShop, Shop> = {
  ...OWN_SHOPS,
  shoes: {
    ...OWN_SHOPS.clothes,
    name: ["Kodom", "কদম"],
    tagline: "Shoes and sandals made in Dhaka.",
    banner: { photo: "#banners/2", heading: ["Made to be walked in", "হাঁটার জন্যই তৈরি"], text: ["Loafers, runners and sandals", "লোফার, রানার আর স্যান্ডেল"], button: ["See the shoes", "জুতা দেখুন"] },
    goods: [...OWN_SHOPS.clothes.goods].sort((a, b) => Number(b.in === 1) - Number(a.in === 1)),
  },
};

interface PhotoFile {
  /** Name of the goods, or "<shop>/<name>" -> the address of its photo. */
  [name: string]: string | string[] | Record<string, [number, number]> | undefined;
  /** Address -> width and height. */
  "#sizes"?: Record<string, [number, number]>;
}
let photos: PhotoFile | null = null;
function photoFile(): PhotoFile {
  if (photos) return photos;
  const file = process.env.SCALIUS_GALLERY_PHOTOS;
  photos = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as PhotoFile : {};
  for (const [address, [width, height]] of Object.entries(photos["#sizes"] ?? {})) REAL_SHAPES.set(address, { width: Math.round(1600 * Math.min(1, width / height)), height: Math.round(1600 * Math.min(1, height / width)) });
  return photos;
}
/** A named photo's address, where the run names a file of them; `#banners/2` the third of its wide ones. */
function shopPhoto(shop: GalleryShop, name: string): string | null {
  const file = photoFile();
  const [list, at] = name.split("/");
  const found = name.startsWith("#") ? (file[list!] as string[] | undefined)?.[Number(at)] : file[`${shop}/${name}`] ?? file[name];
  return typeof found === "string" ? found : null;
}
/** Every photo of the goods of that name. */
const shopPhotos = (name: string): string[] => (photoFile()[`all/${name.split(",")[0]}`] ?? []) as string[];

/** A photo's width over its height, where the file says it. */
const shapeOf = (address: string | null) => {
  const shape = address ? REAL_SHAPES.get(address) : undefined;
  return shape ? { imageAspect: shape.width / shape.height } : {};
};

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function shopName(shop: GalleryShop, bangla: boolean): string {
  return SHOPS[shop].name[bangla ? 1 : 0];
}
/** The shop's opening photos as the slides of its home page's banner: its own, and two of its goods. */
export function shopSlides(shop: GalleryShop, bangla: boolean, count = 1) {
  const { banner, goods } = SHOPS[shop];
  if (!banner) return [];
  const at = bangla ? 1 : 0;
  const slide = (image: string, heading: string, text = "", buttonLabel = "") => ({ image, focalPoint: { x: 50, y: shop === "craft" ? 12 : 50 }, alt: "", heading, text, buttonLabel, link: "/search" });
  return [
    slide(`shop-${shop}`, banner.heading[at], banner.text[at], banner.button[at]),
    ...[1, 2].map((each) => slide(`shopgood-${shop}-${each}`, goods[each]![bangla ? "bn" : "en"].split(",")[0]!)),
  ].slice(0, count);
}
/** That photo as the API sends it. */
export function shopMedia(id: string) {
  const [, of, nth] = /^shopgood-([a-z]+)-(\d)$/.exec(id) ?? [];
  if (of && nth) {
    const good = SHOPS[of as GalleryShop].goods[Number(nth)] ?? SHOPS[of as GalleryShop].goods[0]!;
    const photos = shopPhotos(good.en);
    // The photo of it in use, where it has one.
    return { id, url: photos[3] ?? photos.at(-1) ?? imageUrl("banner-eid"), alt: "", width: 1600, height: 1600 };
  }
  const shop = GALLERY_SHOPS.find((each) => id === `shop-${each}`);
  const banner = shop && SHOPS[shop].banner;
  return banner ? { id, url: shopPhoto(shop, banner.photo) ?? imageUrl("banner-eid"), alt: "", width: 1600, height: 1000 } : null;
}
export const shopTagline = (shop: GalleryShop): string => SHOPS[shop].tagline;
export const shopTotal = (shop: GalleryShop): number => SHOPS[shop].total;

/** The shop's goods as listings and home rows read them; past its own list they repeat, up to its total. */
export function shopProducts(shop: GalleryShop, count: number, offset: number, bangla: boolean, only: number | null = null): CardProduct[] {
  const { goods: all, total, categories } = SHOPS[shop];
  // A category lists its own goods first; what it has not, the sample shop fills with them again.
  const goods = only === null ? all : all.filter((each) => each.in === only);
  return Array.from({ length: Math.max(0, Math.min(count, total - offset)) }, (_, at) => {
    const index = at + offset;
    const each = goods[index % goods.length]!;
    const round = Math.floor(index / goods.length);
    const image = each.photo === false ? null : shopPhoto(shop, each.en) ?? imageUrl(`${shop === "clothes" ? "product" : "square"}-${slug(each.en)}`);
    const category = categories[each.in];
    const base = cardProduct(index);
    const parent = category ? `cat-${each.in}` : null;
    const name = bangla ? each.bn : each.en;
    return {
      ...base,
      name, slug: `${slug(each.en)}${round ? `-${round + 1}` : ""}`,
      price: each.old ?? each.price, discountedPrice: each.price,
      discountType: each.old ? "flat" : null, discountAmount: each.old ? each.old - each.price : 0, discountPercentage: each.old ? Math.round((1 - each.price / each.old) * 100) : 0,
      priceVaries: false, availableForSale: !each.soldOut, hasVariants: Boolean(each.colours || each.sizes),
      quickAddEligible: !each.soldOut && !each.colours && !each.sizes, freeDelivery: false,
      categoryId: parent,
      category: { id: parent ?? "", name: category?.[bangla ? 1 : 0] ?? "", slug: slug(category?.[0] ?? ""), canonicalPath: null },
      imageUrl: image, imageMediaId: image ? `shop-${index}` : null, imageAlt: image ? name : null, secondaryImageUrl: shopPhotos(each.en)[2] ?? null,
      rating: each.rating ? { average: each.rating[0], count: each.rating[1] } : null,
      ...shapeOf(image),
      cardFacts: {
        ...base.cardFacts,
        brand: null,
        keySpecRows: (each.specs ?? []).map((spec) => { const [label = "", value = ""] = spec.split(": "); return { key: slug(label), label, value, unit: null }; }),
        options: [
          ...(each.colours ? [{ name: "Colour", kind: "color" as const, count: each.colours.length, swatches: each.colours.map(([label, hex]) => ({ label, hex })) }] : []),
          ...(each.sizes ? [{ name: "Size", kind: "size" as const, count: each.sizes.length, swatches: [] }] : []),
        ],
        packSize: each.pack ?? null,
        words: bangla ? null : each.words ?? null,
      },
    } as CardProduct;
  });
}

/** The shop's categories, flat, roots first; a category shows the photo of a product in it. */
export function shopCategories(shop: GalleryShop, bangla: boolean) {
  const { categories, goods } = SHOPS[shop];
  const roots = categories.map(([en, bn], at) => {
    const first = goods.find((each) => each.in === at && each.photo !== false);
    return { id: `cat-${at}`, name: bangla ? bn : en, slug: slug(en), parentId: null as string | null, canonicalPath: null, imageUrl: first ? shopPhoto(shop, first.en) ?? imageUrl(`square-${slug(first.en)}`) : null };
  });
  const children = categories.flatMap(([en, , names = []], at) => names.map((name, child) => ({ id: `cat-${at}-${child}`, name, slug: `${slug(en)}-${slug(name)}`, parentId: `cat-${at}` as string | null, canonicalPath: null, imageUrl: null as string | null })));
  return [...roots, ...children];
}

/** The page of the shop's category at `at`, with the categories in it. */
export function shopCategory(shop: GalleryShop, bangla: boolean, at = 0) {
  const nodes = shopCategories(shop, bangla);
  const node = nodes.find((each) => each.id === `cat-${at}`) ?? { id: "cat-0", name: bangla ? "সব পণ্য" : "Everything", slug: "all", parentId: null, canonicalPath: null, imageUrl: null };
  return { ...node, description: `<p>${SHOPS[shop].tagline}</p>`, content: null, metaTitle: null, metaDescription: null, noIndex: false, depth: 0, listingTemplate: null, ...(SHOPS[shop].banner?.photo.startsWith("#") ? { imageUrl: shopPhoto(shop, SHOPS[shop].banner!.photo) } : {}), children: nodes.filter((each) => each.parentId === node.id), breadcrumb: [{ id: node.id, name: node.name, slug: node.slug, canonicalPath: null, depth: 0 }], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" };
}

/** One of the shop's goods by its address. */
export const shopProductOf = (shop: GalleryShop, handle: string, bangla: boolean): CardProduct | undefined =>
  shopProducts(shop, SHOPS[shop].total, 0, bangla).find((product) => product.slug === handle);

/** What such a shop writes under its goods. */
const STORY = "<p>Made in small runs by people we know, and checked by hand before it is packed. It is built to be used every day: the parts that wear can be replaced, and it gets better with age.</p><h3>Material</h3><p>Chosen for how it feels after a year, not on the first day. It takes a knock, wipes clean with a damp cloth and keeps its colour.</p><ul><li>Repairable for five years</li><li>Packed without plastic</li><li>Sent from Dhaka the next working day</li></ul><h3>Care</h3><p>Keep it dry, out of the midday sun, and give it a wipe now and then. Marks fade with use and become part of it.</p>";

/** The page of one of the shop's goods, with every photo of it and its own choices. */
export function shopProductPage(shop: GalleryShop, handle: string, bangla: boolean) {
  const card = shopProductOf(shop, handle, bangla);
  const each = card && SHOPS[shop].goods.find(({ en }) => handle === slug(en) || handle.startsWith(`${slug(en)}-`));
  if (!card || !each) return undefined;
  const photos = shopPhotos(each.en);
  const seed = {
    name: card.name, category: "", brand: "", price: each.old ?? each.price, soldOut: each.soldOut,
    ...(photos.length ? { photos } : each.photo === false ? { noImage: true } : {}), specs: each.specs, rating: each.rating,
    axes: [
      ...(each.colours ? [{ name: "Colour", mapping: "color" as const, values: each.colours.map(([label, colour], at) => ({ label, colour: each.look === "photo" ? null : colour, photo: photos[each.look === "photo" || at === 0 ? at : photos.length - each.colours!.length + at] ?? null })) }] : []),
      ...(each.sizes ? [{ name: each.size ?? "Size", mapping: "size" as const, values: each.sizes.map((label) => ({ label, colour: null, photo: null })) }] : []),
    ],
  };
  const detail = productDetail(0, { bangla, of: { seed, card, story: each.words ? `<p>${each.words}</p>${STORY}` : STORY } });
  const category = SHOPS[shop].categories[each.in];
  return {
    ...detail,
    product: { ...detail.product, emi: null, brand: null },
    category: category ? { ...detail.category, id: `cat-${each.in}`, name: category[bangla ? 1 : 0], slug: slug(category[0]) } : detail.category,
    recommendations: { reason: "also_bought", products: shopRow(shop, 8, false, 3, bangla) },
  };
}

/** What a home row reads: the shop's own goods, each once; \`from\` is where the row starts, so that two rows differ. */
export function shopRow(shop: GalleryShop, limit: number, offers: boolean, from: number, bangla: boolean): CardProduct[] {
  const { goods, total } = SHOPS[shop];
  const all = shopProducts(shop, Math.min(goods.length, total), 0, bangla);
  const row = offers ? all.filter((product) => product.discountedPrice < product.price) : [...all.slice(from % all.length), ...all.slice(0, from % all.length)];
  return row.slice(0, limit);
}

/** The merchant's own links beside the categories. */
export function shopMenu(shop: GalleryShop, bangla: boolean): MenuItem[] {
  return shop === "new" || shop === "honey" ? [] : [
    { id: "nav-offers", title: bangla ? "অফার" : "Offers", href: "/search?hasdiscount=true" },
    ...(shop === "home" || shop === "clothes" ? [{ id: "nav-about", title: bangla ? "আমাদের কথা" : "Our story", href: "/about" }] : []),
  ];
}

/** What such goods are told apart by. */
export function shopFacets(shop: GalleryShop) {
  const { goods } = SHOPS[shop];
  const facet = (id: string, name: string, kind: string, display: string, values: Array<[string, string | null]>) =>
    ({ id, name, slug: id, kind, display, unit: null, range: null, values: values.map(([label, swatch], at) => ({ value: slug(label), label, count: Math.max(1, Math.round(SHOPS[shop].total * (0.4 - at * 0.05))), swatch })) });
  const labels = [...new Set(goods.flatMap((each) => (each.specs ?? []).map((spec) => spec.split(": ")[0]!)))].slice(0, 7);
  return [
    ...(shop === "clothes" ? [
      facet("option.color", "Colour", "option", "swatch", [INK, NAVY, SAND, RUST, PALM, MILK]),
      facet("option.size", "Size", "option", "checkbox", ["38", "39", "40", "41", "42", "43", "S", "M", "L", "XL"].map((size) => [size, null])),
      facet("material", "Material", "attribute", "checkbox", [["Leather", null], ["Cotton", null], ["Canvas", null], ["Khadi", null]]),
    ] : []),
    ...labels.map((label) => facet(slug(label), label, "attribute", "checkbox", [...new Set(goods.flatMap((each) => (each.specs ?? []).filter((spec) => spec.startsWith(`${label}: `)).map((spec) => spec.split(": ")[1]!)))].map((value) => [value, null]))),
  ];
}
