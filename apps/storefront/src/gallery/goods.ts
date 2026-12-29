/**
 * Difficult goods (docs/STOREFRONT-QUALITY.md): a product differs from the
 * next in its photos, choices, words, stock, price, questions, kind and what
 * is written about it, and a page that is right for one is wrong for another.
 * Each of these is a factor with the levels a merchant's shop really has; the
 * covering array (covering.ts) puts every pair of levels into a small set.
 *
 * A good is a number (its levels, mixed radix): `prod_<n>` and `good-<n>` name
 * it on every page, so any row can sell any good and no table keeps them.
 */
import type { ProductCustomizationField } from "@/lib/api/types";
import { coveringArray, type CombinationRow } from "./covering";
import { BANGLA_LONG, type ProductSeed } from "./fixtures";

export const GOOD_FACTORS = {
  /** How many options the buyer chooses, and how many values the first one has. */
  choices: ["0", "1", "2", "3"],
  values: ["2", "11", "40"],
  /** What the values are called. */
  words: ["plain", "letter", "long", "bangla", "unbroken"],
  swatch: ["none", "colour", "photo"],
  photos: ["square", "tall", "wide", "clear", "white", "dark", "tiny", "one", "two", "twelve", "none", "video", "each"],
  stock: ["in", "some-out", "out", "low", "untracked"],
  price: ["plain", "sale", "range", "huge", "free"],
  /** What the buyer is asked. `date` is a text field that asks for one: the store has no field of its own for it. */
  fields: ["none", "text", "date", "file", "checkbox", "all"],
  kind: ["plain", "tiers", "set", "digital", "gift-card", "subscription"],
  story: ["none", "long", "table"],
  reviews: ["none", "one", "many"],
  title: ["short", "plain", "long"],
} as const;

type GoodFactor = keyof typeof GOOD_FACTORS;
export type Good = { [Name in GoodFactor]: (typeof GOOD_FACTORS)[Name][number] };
const NAMES = Object.keys(GOOD_FACTORS) as GoodFactor[];

/** Factors that say nothing without an option to choose. */
export const goodFactorShows = (name: GoodFactor, choices: string | undefined) => choices !== "0" || !["values", "words", "swatch"].includes(name);

const BASE = 1_000_000;
/** The product index of a good (above every ordinary product's). */
export function goodIndex(row: CombinationRow): number {
  return BASE + NAMES.reduce((number, name) => number * GOOD_FACTORS[name].length + Math.max(0, (GOOD_FACTORS[name] as readonly string[]).indexOf(row[name] ?? "")), 0);
}
export function goodOf(index: number): Good | null {
  if (index < BASE) return null;
  let rest = index - BASE;
  const good: Record<string, string> = {};
  for (const name of NAMES.toReversed()) {
    const levels = GOOD_FACTORS[name];
    good[name] = levels[rest % levels.length]!;
    rest = Math.floor(rest / levels.length);
  }
  return rest === 0 ? good as Good : null;
}

let shelf: number[] | null = null;
/** Goods that together hold every pair of levels: what a listing of them shows. */
export function goodsShelf(): number[] {
  shelf ??= coveringArray({
    seed: 1,
    factors: NAMES.map((name) => ({ name, levels: [...GOOD_FACTORS[name]], shows: (place: { choices: string }) => goodFactorShows(name, place.choices) })),
    places: GOOD_FACTORS.choices.map((choices) => ({ choices })),
  }).rows.map(goodIndex);
  return shelf;
}

// ─── Words ────────────────────────────────────────────────────────────────

const COLOURS: Array<[string, string, string]> = [
  ["Black", "কালো", "#15151a"], ["Bottle green", "বোতল সবুজ", "#1f5f4a"], ["Maroon", "মেরুন", "#7a1f2b"], ["Mustard", "সরিষা", "#c9971c"], ["Indigo", "নীলচে", "#2e3a87"],
  ["Off white", "অফ হোয়াইট", "#f2ede1"], ["Rose", "গোলাপি", "#d98a9a"], ["Sky", "আকাশি", "#9cc7e6"], ["Terracotta", "পোড়ামাটি", "#b7573a"], ["White", "সাদা", "#ffffff"],
];
const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789", "Ø", "Æ", "Ñ", "Ü", "Ç"];

/** The n-th value's name, in the good's words. */
function valueName(words: Good["words"], axis: number, index: number): string {
  if (words === "letter") return LETTERS[(index + axis * 12) % LETTERS.length]!;
  if (words === "long") return `${axis === 0 ? COLOURS[index % 10]![0] : ["With", "Without", "Matching"][index % 3]} ${index + 1}, unstitched blouse piece and a hand-rolled border`.padEnd(60, "s").slice(0, 60);
  if (words === "unbroken") return `${["Handgewebtebaumwollseide", "Uebergroessenanfertigung", "Geschenkverpackung"][axis % 3]}${index + 1}`;
  const [name, bangla] = COLOURS[index % 10]!;
  const round = Math.floor(index / 10);
  if (words === "bangla") return axis === 0 ? `${bangla}${round ? ` ${["গাঢ়", "হালকা", "উজ্জ্বল"][round - 1]}` : ""}` : ["ছোট", "মাঝারি", "বড়"][index % 3]!;
  return axis === 0 ? `${name}${round ? ` ${["dark", "light", "bright"][round - 1]}` : ""}` : axis === 1 ? ["S", "M", "L"][index % 3]! : ["Cotton", "Silk"][index % 2]!;
}

// Made when it is asked for: fixtures.ts, which holds the words, imports this file too.
const titles = (): Record<Good["title"], [string, string]> => ({
  short: ["Tee", "টি"],
  plain: ["Cotton Panjabi", "সুতি পাঞ্জাবি"],
  long: [
    "Handwoven Dhakai Jamdani Saree in a Cotton and Silk Blend with a Nakshi Kantha Border, a Zari Work Pallu and an Unstitched Blouse Piece, Festive Edition".slice(0, 150),
    `${BANGLA_LONG}, আনস্টিচড ব্লাউজ পিসসহ ঈদ ও বৈশাখের সীমিত সংস্করণ`.slice(0, 150),
  ],
});

/** The media ids of a photo set: the first part of an id is its shape and ground (server.ts draws them). */
function photosOf(good: Good, code: number): string[] {
  const some = (shape: string, count: number) => Array.from({ length: count }, (_, index) => `${shape}-g${code % 97}-${index + 1}`);
  switch (good.photos) {
    case "none": return [];
    case "one": return some("product", 1);
    case "two": return some("product", 2);
    case "twelve": return some("product", 12);
    case "tall": return some("story", 4);
    case "wide": return some("cinema", 4);
    case "each": return some("product", good.choices === "0" ? 5 : Number(good.values));
    case "video": return some("square", 3);
    default: return some(good.photos, 4);
  }
}

// ─── A good as the store's payloads ───────────────────────────────────────

/** What the card and the product read share. */
export function goodSeed(index: number): ProductSeed {
  const good = goodOf(index)!;
  const price = good.price === "huge" ? 123_456_789 : good.price === "free" ? 0 : 2450;
  return {
    name: titles()[good.title][0], bangla: titles()[good.title][1], category: "sarees", brand: "aarong-weave",
    price, ...(good.price === "sale" ? { sale: 1960 } : {}), soldOut: good.stock === "out",
    ...(good.photos === "none" ? { noImage: true } : { photos: photosOf(good, index) }),
    ...(good.reviews === "none" ? {} : { rating: good.reviews === "one" ? [5, 1] : [4.6, 400] }),
    axes: Array.from({ length: Number(good.choices) }, (_, axis) => ({
      name: good.words === "bangla" ? ["রং", "মাপ", "কাপড়"][axis]! : ["Colour", "Size", "Fabric"][axis]!,
      mapping: (["color", "size", "material"] as const)[axis]!,
      values: Array.from({ length: axis === 0 ? Number(good.values) : axis === 1 ? 3 : 2 }, (_, value) => ({
        label: valueName(good.words, axis, value),
        colour: axis === 0 && good.swatch === "colour" ? COLOURS[value % 10]![2] : null,
        photo: axis === 0 && good.swatch === "photo" ? `square-swatch-${value + 1}` : null,
      })),
    })),
  };
}

/** What each SKU of a good has of its own: `at` is the value's place on each axis. Null: the shop does not sell the pair. */
export function goodVariant(index: number, at: number[]): { price: number; band: "in_stock" | "low_stock" | "out_of_stock" | "untracked"; photo: number | null } | null {
  const good = goodOf(index)!;
  const seed = goodSeed(index);
  const [first = 0, second = 0] = at;
  // One pair in ten is never made: the page must say so for a choice that cannot be.
  if (at.length > 1 && first % 5 === 4 && second === 2) return null;
  const out = good.stock === "out" || (good.stock === "some-out" && (first % 3 === 1 || (at.length > 1 && second === 1 && first % 2 === 0)));
  return {
    price: good.price === "range" ? seed.price + first * 150 + second * 1000 : seed.price,
    band: out ? "out_of_stock" : good.stock === "low" ? "low_stock" : good.stock === "untracked" ? "untracked" : "in_stock",
    photo: good.photos === "each" ? first : null,
  };
}

const field = (key: string, type: ProductCustomizationField["type"], label: string, over: Partial<ProductCustomizationField> = {}): ProductCustomizationField =>
  ({ key, type, label, required: false, help: null, maxLength: null, price: 0, priceMinor: 0, options: [], ...over });

function questions(good: Good, bangla: boolean): ProductCustomizationField[] {
  const say = (en: string, bn: string) => (bangla ? bn : en);
  const text = field("engraving", "text", say("Name to embroider", "যে নাম লেখা হবে"), { required: true, maxLength: 24, price: 150, priceMinor: 15_000, help: say("Up to 24 letters, in English or Bangla. We send a photo before we sew it.", "সর্বোচ্চ ২৪ অক্ষর। সেলাইয়ের আগে ছবি পাঠানো হবে।") });
  const date = field("needed_by", "text", say("Needed by (day and month)", "কবে লাগবে (দিন ও মাস)"), { maxLength: 20, help: say("For example 14 April. We call you when it cannot be ready.", "যেমন ১৪ এপ্রিল। সময়মতো না হলে আমরা ফোন করব।") });
  const wrap = field("gift_wrap", "checkbox", say("Wrap it as a gift, with a card", "উপহারের মোড়ক ও কার্ড"), { price: 100, priceMinor: 10_000, help: say("The price is left out of the parcel.", "প্যাকেটে দাম লেখা থাকবে না।") });
  const fit = field("fit", "select", say("Fit", "ফিটিং"), { required: true, options: [["loose", say("Loose", "ঢিলা")], ["regular", say("Regular", "স্বাভাবিক")]].map(([value, label]) => ({ value: value!, label: label!, price: 0, priceMinor: 0 })) });
  if (good.kind === "gift-card") return ["recipient_name", "recipient_email", "recipient_phone"].map((key) => field(`_gc_${key}`, "text", key, { maxLength: 120, help: say("Leave these empty to get the gift card yourself.", "নিজের জন্য হলে খালি রাখুন।") })).concat(field("_gc_message", "textarea", "message", { maxLength: 200 }));
  switch (good.fields) {
    case "text": return [text];
    case "date": return [date];
    case "checkbox": return [wrap];
    case "all": return [text, fit, date, wrap];
    default: return [];
  }
}

const TABLE = "<table><thead><tr><th>Size</th><th>Chest</th><th>Length</th><th>Sleeve</th><th>Shoulder</th></tr></thead><tbody><tr><td>S</td><td>38 in</td><td>40 in</td><td>23 in</td><td>17 in</td></tr><tr><td>M</td><td>40 in</td><td>41 in</td><td>23.5 in</td><td>17.5 in</td></tr><tr><td>L</td><td>42 in</td><td>42 in</td><td>24 in</td><td>18 in</td></tr></tbody></table>";
const PARAGRAPH = "<p>Woven on a pit loom in Narayanganj from a cotton and silk blend, chosen for its soft drape. The motifs are laid in by hand, a few threads at a time, so no two pieces are exactly alike and the back is as clean as the front.</p>";

/** The product read's own fields of a good, over the ordinary product's. */
export function goodProduct(index: number, bangla: boolean) {
  const good = goodOf(index)!;
  const fields = questions(good, bangla);
  return {
    description: good.story === "none" ? null : good.story === "table" ? `${PARAGRAPH}${TABLE}` : `<h2>How it is made</h2>${PARAGRAPH.repeat(12)}<ul><li>Dry clean only</li><li>Blouse piece included</li></ul>`,
    features: good.story === "none" ? [] : ["Made in Bangladesh", "Cash on delivery across 64 districts", "7-day easy return"],
    attributes: good.story === "none" ? [] : undefined,
    customization: fields.length ? { fields } : null,
    isGiftCard: good.kind === "gift-card",
    bundles: good.kind === "tiers" ? [{ quantity: 2, discountType: "percentage" as const, discountPercentage: 10, price: null, label: "Buy 2, save 10%", isActive: true }, { quantity: 3, discountType: "percentage" as const, discountPercentage: 15, price: null, label: "Buy 3, save 15%", isActive: true }] : [],
    video: good.photos === "video",
    /** Cash pays for neither a download nor a gift card. */
    online: good.kind === "digital" || good.kind === "gift-card",
    kit: good.kind === "set",
  };
}

/** What the store's apps add to a good's page: they are the store's, so the layout read names them. */
export function goodApps(index: number, bangla: boolean) {
  const good = goodOf(index)!;
  return {
    ...(good.kind === "subscription" ? { purchaseOptions: [
      { id: "acme.subscribe/monthly", title: bangla ? "প্রতি মাসে নিন" : "Deliver every month", description: bangla ? "যেকোনো সময় বন্ধ করা যায়।" : "Save 10%. Pause or stop at any time.", appName: "Acme Subscribe" },
      { id: "acme.subscribe/quarterly", title: bangla ? "প্রতি তিন মাসে নিন" : "Deliver every three months", description: null, appName: "Acme Subscribe" },
    ] } : {}),
    ...(good.fields === "file" || good.fields === "all" ? { lineInputs: [{ appId: "acme.print", inputs: [{ key: "photo", label: bangla ? "প্রিন্টের ছবি" : "Photo to print", type: "file" as const, help: bangla ? "JPG বা PNG, সর্বোচ্চ ৫ মেগাবাইট।" : "A JPG or PNG of at most 5 MB, sharp enough to read from an arm's length.", accept: ["image/jpeg", "image/png"], maxBytes: 5_000_000, maxFiles: 2 }] }] } : {}),
  };
}

/** One second of one colour (WebM): what the video of a good plays. */
export const TINY_VIDEO = "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAJjEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggJN7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjIuMy4xMDBXQYxMYXZmNjIuMy4xMDBEiYhAj0AAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIpgHUsNAaKiKcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QL68IA4JCwgUC6gUCagQJVsIRVuYEBElTDZ/tzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYyLjMuMTAwc3PWY8CLY8WIpgHUsNAaKiJnyKFFo4dFTkNPREVSRIeUTGF2YzYyLjExLjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QKTngQCjv4EAAIBQAwCdASpAAEAAAEcIhYWIhYSIAgICdaoCBsZBXDHSEwBVWAD+/oqsfjebzWtb/+QH/+QH/+QH/8eQAKOWgQDIANEBAAcQ5AAYABhYL/QACI6AAKOWgQGQANEBAAcQEAAYABhYL/QACI6AAKOWgQJYANEBAAcQEAAYABhYL/QACI6AAKOWgQMgANEBAAcQEAAYABhYL/QACI6AABxTu2uRu4+zgQC3iveBAfGCAaPwgQM=";
