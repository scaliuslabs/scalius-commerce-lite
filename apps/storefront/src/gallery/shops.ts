/**
 * Seven whole shops, one for each kind the themes are made for and one that
 * has almost nothing: each with its own goods, categories, words and number of
 * goods, so a theme is looked at with what it is for (docs/STOREFRONT-QUALITY.md).
 *
 * A photo is a drawn one unless SCALIUS_GALLERY_PHOTOS names a JSON file of
 * `{ "<shop>/<name of the goods>": "<address of a photo>" }`.
 */
import { cardProduct, imageUrl, type CardProduct, type MenuItem } from "./fixtures";
import { existsSync, readFileSync } from "node:fs";

export const GALLERY_SHOPS = ["electronics", "grocery", "kitchen", "clothes", "home", "honey", "new"] as const;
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
  colours?: Array<[string, string]>;
  sizes?: string[];
  rating?: [number, number];
  soldOut?: true;
  photo?: false;
}

interface Shop {
  name: [en: string, bn: string];
  tagline: string;
  categories: Array<[en: string, bn: string, children?: string[]]>;
  /** How many goods the shop says it has; its list repeats. */
  total: number;
  goods: Goods[];
}

const INK: [string, string] = ["Black", "#1c1c1c"];
const SAND: [string, string] = ["Sand", "#c9b592"];
const NAVY: [string, string] = ["Navy", "#26324f"];
const RUST: [string, string] = ["Rust", "#a4502c"];
const PALM: [string, string] = ["Palm", "#3f6b45"];
const MILK: [string, string] = ["Milk", "#f3efe6"];

const SHOPS: Record<GalleryShop, Shop> = {
  electronics: {
    name: ["Volt Gadgets", "ভোল্ট গ্যাজেটস"],
    tagline: "Genuine gadgets with official warranty, delivered to all 64 districts.",
    total: 1240,
    categories: [
      ["Keyboards & mice", "কিবোর্ড ও মাউস", ["Wireless keyboards", "Mechanical", "Mice", "Desk mats"]], ["Chargers & cables", "চার্জার ও ক্যাবল", ["GaN chargers", "USB-C cables", "Car chargers"]],
      ["Power banks", "পাওয়ার ব্যাংক"], ["Speakers", "স্পিকার", ["Bluetooth", "Soundbars"]], ["Laptop stands", "ল্যাপটপ স্ট্যান্ড"], ["Hubs & docks", "হাব ও ডক"], ["Lights", "লাইট"], ["Sleeves & bags", "স্লিভ ও ব্যাগ"],
      ["Phones", "ফোন", ["Samsung", "Xiaomi", "Realme"]], ["Laptops", "ল্যাপটপ"], ["Wearables", "ওয়্যারেবল"], ["Smart home", "স্মার্ট হোম"],
    ],
    goods: [
      { en: "QuietKey Wireless Keyboard", bn: "কোয়ায়েটকি ওয়্যারলেস কিবোর্ড", in: 0, price: 2890, old: 3400, specs: ["Layout: 75%", "Battery: 6 months", "Link: 2.4 GHz"], rating: [4.6, 214] },
      { en: "Orbit GaN Charger 65W, two ports, folding plug", bn: "অরবিট গ্যান চার্জার ৬৫ ওয়াট, দুই পোর্ট", in: 1, price: 2450, specs: ["Power: 65 W", "Ports: USB-C x 2", "Plug: Folding"], rating: [4.8, 402] },
      { en: "Vault 10K Power Bank", bn: "ভল্ট ১০কে পাওয়ার ব্যাংক", in: 2, price: 1990, old: 2300, specs: ["Capacity: 10000 mAh", "Output: 22.5 W", "Weight: 212 g"], rating: [4.4, 96] },
      { en: "Echo Mini Bluetooth Speaker", bn: "ইকো মিনি ব্লুটুথ স্পিকার", in: 3, price: 1650, specs: ["Power: 5 W", "Battery: 12 h", "Water: IPX5"], rating: [4.2, 58] },
      { en: "Frame Aluminum Laptop Stand", bn: "ফ্রেম অ্যালুমিনিয়াম ল্যাপটপ স্ট্যান্ড", in: 4, price: 2150, specs: ["Fits: 11 to 16 in", "Weight: 860 g", "Material: Aluminium"] },
      { en: "Dock 7-in-1 USB-C Hub, HDMI 4K, card reader, 100W", bn: "ডক ৭-ইন-১ ইউএসবি-সি হাব", in: 5, price: 3490, old: 3990, specs: ["Ports: 7", "Video: 4K 60 Hz", "Power: 100 W"], rating: [4.7, 131] },
      { en: "Beam Magnetic Desk Light", bn: "বিম ম্যাগনেটিক ডেস্ক লাইট", in: 6, price: 1780, specs: ["Light: 400 lm", "Battery: 40 h", "Colour: 3 whites"] },
      { en: "Pebble Silent Mouse", bn: "পেবল সাইলেন্ট মাউস", in: 0, price: 990, specs: ["Sensor: 1600 dpi", "Battery: 18 months", "Link: Bluetooth"], rating: [4.5, 640] },
      { en: "Halo Magnetic Phone Stand", bn: "হ্যালো ম্যাগনেটিক ফোন স্ট্যান্ড", in: 4, price: 1290, specs: ["Fits: MagSafe", "Weight: 340 g"], soldOut: true },
      { en: "Loom Braided USB-C Cable", bn: "লুম ব্রেইডেড ইউএসবি-সি ক্যাবল", in: 1, price: 490, specs: ["Length: 1.5 m", "Power: 100 W", "Data: 480 Mbps"], rating: [4.3, 88] },
      { en: "Metro Tech Sleeve", bn: "মেট্রো টেক স্লিভ", in: 7, price: 1450, specs: ["Fits: 13 to 14 in", "Material: Felt", "Weight: 180 g"] },
    ],
  },
  grocery: {
    name: ["Taja Bazar", "তাজা বাজার"],
    tagline: "Groceries at your door in two hours.",
    total: 486,
    categories: [["Honey & gur", "মধু ও গুড়"], ["Tea & coffee", "চা ও কফি"], ["Oil & ghee", "তেল ও ঘি"], ["Spices", "মসলা"], ["Kitchen", "রান্নাঘর"], ["Glasses & cups", "গ্লাস ও কাপ"], ["Cleaning", "পরিষ্কার"], ["Baby care", "শিশুর যত্ন"]],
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
      { en: "Sundarban Honey", bn: "সুন্দরবনের মধু", in: 0, price: 780, pack: "500 g" },
      { en: "Date Palm Gur", bn: "খেজুরের গুড়", in: 0, price: 420, pack: "1 kg" },
      { en: "Cold-Pressed Mustard Oil", bn: "ঘানি ভাঙা সরিষার তেল", in: 0, price: 340, pack: "1 l" },
      { en: "Mango Pickle", bn: "আমের আচার", in: 0, price: 260, pack: "400 g", photo: false },
      { en: "Srimangal Black Tea", bn: "শ্রীমঙ্গল চা", in: 1, price: 290, pack: "250 g" },
      { en: "Tong Tea Glass", bn: "টং চায়ের গ্লাস", in: 1, price: 240, pack: "Set of 6" },
      { en: "Adda Teapot", bn: "আড্ডা টিপট", in: 1, price: 1650, colours: [PALM, MILK] },
      { en: "Morning Mug", bn: "সকালের মগ", in: 1, price: 320, colours: [PALM, RUST, NAVY] },
      { en: "Rice Plate and Bowl", bn: "ভাতের থালা ও বাটি", in: 2, price: 890, colours: [MILK, NAVY] },
      { en: "Rickshaw Tray", bn: "রিকশা ট্রে", in: 2, price: 1150, colours: [PALM, RUST] },
      { en: "Mango Wood Board", bn: "আম কাঠের বোর্ড", in: 2, price: 740, soldOut: true },
    ],
  },
  clothes: {
    name: ["Rupkotha", "রূপকথা"],
    tagline: "Bags, shoes and cotton made in Dhaka.",
    total: 184,
    categories: [["Bags", "ব্যাগ"], ["Shoes", "জুতা"], ["Clothes", "পোশাক"], ["New in", "নতুন"], ["Under ৳2,000", "২,০০০ টাকার নিচে"]],
    goods: [
      { en: "Khadi Panjabi", bn: "খাদি পাঞ্জাবি", in: 2, price: 2450, colours: [MILK, NAVY, RUST], sizes: ["S", "M", "L", "XL"] },
      { en: "Orin Commuter Tote", bn: "ওরিন কমিউটার টোট", in: 0, price: 3290, colours: [SAND, INK] },
      { en: "Ridge Chelsea Boots", bn: "রিজ চেলসি বুট", in: 1, price: 5890, old: 6900, colours: [RUST, INK], sizes: ["40", "41", "42", "43"] },
      { en: "Tidal Rolltop Backpack", bn: "টাইডাল রোলটপ ব্যাকপ্যাক", in: 0, price: 4150, colours: [NAVY, INK, PALM] },
      { en: "Aster Studio Clogs", bn: "অ্যাস্টার স্টুডিও ক্লগ", in: 1, price: 2241, old: 2641, colours: [MILK, INK], sizes: ["38", "39", "40", "41", "42"] },
      { en: "Gamcha Tote", bn: "গামছা টোট", in: 0, price: 690 },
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
    categories: [["Living room", "বসার ঘর"], ["Bedroom", "শোবার ঘর"], ["Lights", "আলো"]],
    goods: [
      { en: "Arka Round Wall Mirror", bn: "আর্কা গোল দেয়াল আয়না", in: 0, price: 7490, specs: ["Size: 60 cm", "Material: Brass"] },
      { en: "Mira Pleated Bedside Lamp", bn: "মীরা প্লিটেড বেডসাইড ল্যাম্প", in: 2, price: 4850, specs: ["Size: 38 x 24 cm", "Material: Linen, oak"] },
      { en: "Dhara Cotton Throw", bn: "ধারা সুতি চাদর", in: 1, price: 2659, old: 3059, specs: ["Size: 130 x 170 cm", "Material: Cotton"] },
      { en: "Kori Oak Floating Shelf", bn: "কড়ি ওক শেলফ", in: 0, price: 3890, specs: ["Size: 80 x 20 cm", "Material: Oak"] },
      { en: "Luma Ribbed Glass Lantern", bn: "লুমা কাচের লণ্ঠন", in: 2, price: 2190, specs: ["Size: 28 x 14 cm", "Material: Glass"] },
      { en: "Noor Ceramic Vase", bn: "নূর সিরামিক ফুলদানি", in: 0, price: 1980, specs: ["Size: 24 x 12 cm", "Material: Stoneware"] },
      { en: "Jute Nest Storage Basket", bn: "পাটের ঝুড়ি", in: 1, price: 1450, specs: ["Size: 35 x 30 cm", "Material: Jute"] },
      { en: "Soma Handloom Cushion Cover", bn: "সোমা তাঁতের কুশন কভার", in: 1, price: 890, specs: ["Size: 45 x 45 cm", "Material: Cotton"] },
      { en: "Clay Table Lamp", bn: "মাটির টেবিল ল্যাম্প", in: 2, price: 3650, specs: ["Size: 42 x 26 cm", "Material: Terracotta"] },
      { en: "Cane Pendant Lamp", bn: "বেতের ঝুলন্ত বাতি", in: 2, price: 3190, specs: ["Size: 40 cm", "Material: Cane"], soldOut: true },
    ],
  },
  honey: {
    name: ["Sundarban Honey", "সুন্দরবনের মধু"],
    tagline: "Raw honey from the mangrove forest.",
    total: 1,
    categories: [],
    goods: [{ en: "Sundarban Honey", bn: "সুন্দরবনের মধু", in: 0, price: 780, old: 950, pack: "500 g", rating: [4.9, 312] }],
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

let photos: Record<string, string> | null = null;
/** A named photo's address, where the run names a file of them. */
function shopPhoto(shop: GalleryShop, name: string): string | null {
  const file = process.env.SCALIUS_GALLERY_PHOTOS;
  photos ??= file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, string> : {};
  return photos[`${shop}/${name}`] ?? photos[name] ?? null;
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function shopName(shop: GalleryShop, bangla: boolean): string {
  return SHOPS[shop].name[bangla ? 1 : 0];
}
export const shopTagline = (shop: GalleryShop): string => SHOPS[shop].tagline;
export const shopTotal = (shop: GalleryShop): number => SHOPS[shop].total;

/** The shop's goods as listings and home rows read them; past its own list they repeat, up to its total. */
export function shopProducts(shop: GalleryShop, count: number, offset: number, bangla: boolean): CardProduct[] {
  const { goods, total, categories } = SHOPS[shop];
  return Array.from({ length: Math.max(0, Math.min(count, total - offset)) }, (_, at) => {
    const index = at + offset;
    const each = goods[index % goods.length]!;
    const round = Math.floor(index / goods.length);
    const image = each.photo === false ? null : shopPhoto(shop, each.en) ?? imageUrl(`${shop === "clothes" ? "product" : "square"}-${slug(each.en)}`);
    const category = categories[each.in];
    const base = cardProduct(index);
    const name = bangla ? each.bn : each.en;
    return {
      ...base,
      name, slug: `${slug(each.en)}${round ? `-${round + 1}` : ""}`,
      price: each.old ?? each.price, discountedPrice: each.price,
      discountType: each.old ? "flat" : null, discountAmount: each.old ? each.old - each.price : 0, discountPercentage: each.old ? Math.round((1 - each.price / each.old) * 100) : 0,
      priceVaries: false, availableForSale: !each.soldOut, hasVariants: Boolean(each.colours || each.sizes),
      quickAddEligible: !each.soldOut && !each.colours && !each.sizes, freeDelivery: false,
      category: { id: `cat_${each.in}`, name: category?.[bangla ? 1 : 0] ?? "", slug: slug(category?.[0] ?? ""), canonicalPath: null },
      imageUrl: image, imageMediaId: image ? `shop-${index}` : null, imageAlt: image ? name : null, secondaryImageUrl: null,
      rating: each.rating ? { average: each.rating[0], count: each.rating[1] } : null,
      cardFacts: {
        ...base.cardFacts,
        brand: null,
        keySpecRows: (each.specs ?? []).map((spec) => { const [label = "", value = ""] = spec.split(": "); return { key: slug(label), label, value, unit: null }; }),
        options: [
          ...(each.colours ? [{ name: "Colour", kind: "color" as const, count: each.colours.length, swatches: each.colours.map(([label, hex]) => ({ label, hex })) }] : []),
          ...(each.sizes ? [{ name: "Size", kind: "size" as const, count: each.sizes.length, swatches: [] }] : []),
        ],
        packSize: each.pack ?? null,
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
  return { ...node, description: `<p>${SHOPS[shop].tagline}</p>`, content: null, metaTitle: null, metaDescription: null, noIndex: false, depth: 0, listingTemplate: null, children: nodes.filter((each) => each.parentId === node.id), breadcrumb: [{ id: node.id, name: node.name, slug: node.slug, canonicalPath: null, depth: 0 }], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" };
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
    ({ id, name, slug: id, kind, display, unit: null, range: null, values: values.map(([label, swatch], at) => ({ value: slug(label), label, count: 60 - at * 7, swatch })) });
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
