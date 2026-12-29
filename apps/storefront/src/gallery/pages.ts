/**
 * What the store answers for the pages beside the shelves: the comparison,
 * the journal, a gift card's balance, the page an order is paid on, and the
 * sets and other offers a product page sells with its own (`offers`).
 */
import type { StorefrontPlacedOffer } from "@/lib/api/types";
import { BANGLA_LONG, cardProduct, EXTREME_PRODUCT_INDEXES, fixturePage, fixtureProductIndexOf, imageUrl, productDetail } from "./fixtures";
import type { GalleryScenario } from "./entries";

/** What a gallery entry of these pages shows. */
export const COMPARED = ["two", "four", "extremes", "none"] as const;
export const JOURNALS = ["full", "one", "none"] as const;
export const GIFT_CARDS = ["form", "active", "spent", "refused"] as const;
export const PAYMENTS = ["choice", "deposit", "expired"] as const;
export const OFFERS = ["none", "sets", "own-set"] as const;

// ─── The comparison ───────────────────────────────────────────────────────

const COMPARED_PRODUCTS: Record<(typeof COMPARED)[number], number[]> = { two: [3, 4], four: [3, 4, 5, 7], extremes: [...EXTREME_PRODUCT_INDEXES], none: [] };

export const galleryComparePath = (scenario: GalleryScenario) => {
  const ids = COMPARED_PRODUCTS[scenario.compared ?? "two"].map((index) => `prod_${index}`);
  return ids.length ? `/compare?ids=${ids.join(",")}` : "/compare";
};

/** The products side by side, each specification a row under its group; a value a product does not have is null. */
export function galleryComparison(ids: string[], bangla: boolean) {
  const products = ids.flatMap((id) => {
    const index = Number(/^prod_(\d+)$/.exec(id)?.[1] ?? Number.NaN);
    return Number.isSafeInteger(index) ? [{ index, card: cardProduct(index, { bangla }), attributes: productDetail(index).product.attributes }] : [];
  });
  const rows = new Map<string, { group: string; name: string }>();
  for (const { attributes } of products) for (const { group, name } of attributes) rows.set(`${group}|${name}`, { group, name });
  const groups = Map.groupBy(rows.values(), (row) => row.group);
  return {
    products: products.map(({ card }) => ({
      id: card.id, name: card.name, slug: card.slug, price: card.price, discountedPrice: card.discountedPrice, priceVaries: card.priceVaries, hasVariants: card.hasVariants,
      availableForSale: card.availableForSale, brand: card.cardFacts.brand ? { id: `brd_${card.cardFacts.brand.slug}`, ...card.cardFacts.brand } : null, imageUrl: card.imageUrl, imageAlt: card.imageAlt,
    })),
    groups: [...groups].map(([name, own]) => ({
      id: name, name, rows: own.map((row) => ({ attributeId: row.name, name: row.name, values: products.map(({ attributes }) => attributes.find((each) => each.name === row.name && each.group === name)?.value ?? null) })),
    })),
  };
}

// ─── The journal ──────────────────────────────────────────────────────────

const ARTICLES = [
  { slug: "how-jamdani-is-woven", title: "How a jamdani is woven, from the first thread to the last motif", bangla: "জামদানি যেভাবে বোনা হয়: প্রথম সুতা থেকে শেষ নকশা পর্যন্ত", author: "Farhana Rahman", image: "wide-loom", tags: ["Craft", "Sarees"] },
  { slug: "care-for-silk", title: "Caring for silk", bangla: "সিল্কের যত্ন", author: null, image: null, tags: ["Care"] },
  { slug: "choose-a-phone", title: "Which phone lasts a day of videos? Four we tried in Dhaka traffic", bangla: "সারা দিন ভিডিও দেখলে কোন ফোনের চার্জ থাকে? ঢাকার যানজটে চারটি ফোন", author: "Tanvir Ahmed", image: "tall-phones", tags: ["Phones", "Guides"] },
  { slug: "eid-opening-hours", title: "Eid opening hours", bangla: "ঈদে কখন খোলা", author: "Nakshi Bazar", image: "square-shop", tags: ["News"] },
  { slug: "natural-dyes", title: "Indigo, turmeric and lac: the colours our weavers make themselves", bangla: "নীল, হলুদ আর লাক্ষা: যে রং তাঁতিরা নিজেরাই বানান", author: "Farhana Rahman", image: "wide-dyes", tags: ["Craft"] },
] as const;

const EN_STORY = [
  "<p>Every jamdani starts as plain cotton. Two weavers sit side by side at a pit loom in Narayanganj, and for the next six weeks they draw nothing and count everything.</p>",
  "<h2>The loom has no pattern</h2><p>The motif is never printed or drawn on the cloth. The weavers know it by heart and lay each coloured thread in by hand, a few threads at a time, with a small bamboo needle.</p>",
  "<ul><li>A simple border takes about a week.</li><li>A full body of flowers takes six weeks or more.</li><li>No two pieces are exactly alike.</li></ul>",
  "<blockquote><p>You hear a mistake before you see it. The loom sounds wrong.</p></blockquote>",
  `<figure><img src="${"{image}"}" alt="Two weavers at a pit loom" width="2400" height="1350"><figcaption>The workshop in Rupganj, in the dry season.</figcaption></figure>`,
  "<h3>What to look for</h3><p>Turn the cloth over. On a woven piece the back is as clean as the front, and the motif has no loose threads. <a href=\"/categories/women\">See the sarees we have now</a>.</p>",
  "<table><thead><tr><th>Thread count</th><th>Feels like</th><th>Weeks on the loom</th></tr></thead><tbody><tr><td>40</td><td>Light cotton</td><td>1 to 2</td></tr><tr><td>84</td><td>Muslin</td><td>6 to 10</td></tr></tbody></table>",
].join("");
const BN_STORY = [
  "<p>প্রতিটি জামদানির শুরু সাদা সুতায়। নারায়ণগঞ্জের গর্ত তাঁতে দুজন তাঁতি পাশাপাশি বসেন, আর ছয় সপ্তাহ ধরে তাঁরা কিছু আঁকেন না, শুধু গোনেন।</p>",
  "<h2>তাঁতে কোনো নকশা আঁকা থাকে না</h2><p>নকশা কাপড়ে ছাপা বা আঁকা হয় না। তাঁতিদের মুখস্থ থাকে; ছোট বাঁশের কাঠি দিয়ে প্রতিটি রঙিন সুতা হাতে বসানো হয়।</p>",
  "<ul><li>সাধারণ পাড়ে লাগে প্রায় এক সপ্তাহ।</li><li>পুরো জমিনে ফুল তুলতে ছয় সপ্তাহ বা তার বেশি।</li><li>দুটি শাড়ি কখনো হুবহু এক হয় না।</li></ul>",
  "<blockquote><p>ভুল চোখে পড়ার আগে কানে আসে। তাঁতের শব্দ বদলে যায়।</p></blockquote>",
  `<figure><img src="${"{image}"}" alt="গর্ত তাঁতে দুজন তাঁতি" width="2400" height="1350"><figcaption>রূপগঞ্জের কারখানা, শুকনো মৌসুমে।</figcaption></figure>`,
  "<h3>কী দেখে কিনবেন</h3><p>কাপড় উল্টে দেখুন। হাতে বোনা শাড়ির উল্টো পিঠ সামনের মতোই পরিষ্কার। <a href=\"/categories/women\">এখন যে শাড়িগুলো আছে দেখুন</a>।</p>",
].join("");

export const GALLERY_ARTICLE_SLUG = ARTICLES[0].slug;

function article(index: number, bangla: boolean) {
  const seed = ARTICLES[index % ARTICLES.length]!;
  const story = (bangla ? BN_STORY : EN_STORY).replace("{image}", imageUrl("wide-workshop"));
  return {
    ...fixturePage(seed.slug, bangla),
    contentType: "article",
    title: bangla ? seed.bangla : seed.title,
    excerpt: index % 2 === 0 ? (bangla ? BANGLA_LONG : "Six weeks, two weavers and no drawing: what happens on the loom before a saree reaches our shelf.") : null,
    author: seed.author,
    tags: [...seed.tags],
    content: story,
    featuredImage: seed.image ? { id: seed.image, url: imageUrl(seed.image), altText: seed.title, filename: `${seed.image}.jpg` } : null,
    publishedAt: 1_756_684_800 - index * 604_800,
    updatedAt: 1_756_684_800,
  };
}

/** A page of the journal: two pages of twelve, one article, or none yet. */
export function galleryArticles(scenario: GalleryScenario, page: number, limit: number) {
  const total = scenario.journal === "none" ? 0 : scenario.journal === "one" ? 1 : 17;
  const count = Math.min(limit, Math.max(0, total - (page - 1) * limit));
  const articles = Array.from({ length: count }, (_, index) => ({ ...article((page - 1) * limit + index, scenario.locale === "bn"), id: `art_${(page - 1) * limit + index}` }));
  return { articles, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

/** One article: with its photo, or (`journal: "one"`) without. */
export function galleryArticle(scenario: GalleryScenario) {
  return { article: { ...article(0, scenario.locale === "bn"), ...(scenario.journal === "one" ? { featuredImage: null, excerpt: null } : {}) } };
}

// ─── A gift card's balance ────────────────────────────────────────────────

/** The form a buyer posts, or null while the page is only opened. */
export const galleryGiftCardForm = (scenario: GalleryScenario) => (scenario.giftCard && scenario.giftCard !== "form" ? "code=ABCD-EFGH-JKMN-7K2Q" : null);

/** The API's answer to it; null for a code it does not know. */
export function galleryGiftCardBalance(scenario: GalleryScenario) {
  if (scenario.giftCard === "refused") return null;
  const spent = scenario.giftCard === "spent";
  return { last4: "7K2Q", balance: spent ? 0 : 12_500, balanceMinor: spent ? 0 : 1_250_000, currencyCode: "BDT", expiresAt: spent ? null : "2027-03-31T18:00:00.000Z", status: "active" };
}

// ─── The page an order is paid on ─────────────────────────────────────────

export const GALLERY_PAY_ORDER_ID = "ord_gallery_pay1";

export function galleryPaymentView(scenario: GalleryScenario) {
  if (scenario.payment === "expired") return { link: "expired" };
  const bangla = scenario.locale === "bn";
  const deposit = scenario.payment === "deposit";
  const lines = [cardProduct(0, { bangla }), cardProduct(6, { bangla })];
  const subtotal = lines.reduce((sum, line) => sum + line.discountedPrice, 0);
  const total = subtotal + 120;
  const gateways = scenario.payment === "choice" ? ["sslcommerz", "bkash"] : ["sslcommerz"];
  return {
    link: "active",
    order: {
      id: GALLERY_PAY_ORDER_ID, orderNumber: 1042, firstName: bangla ? "ফারহানা" : "Farhana", status: "pending", paymentStatus: "unpaid", paymentMethod: "sslcommerz",
      address: bangla ? "বাড়ি ১২, রোড ৫, মিরপুর, ঢাকা" : "House 12, Road 5, Mirpur, Dhaka", phone: "01712345678", currencyCode: "BDT",
      subtotal, shipping: 120, discount: 0, charges: [], tax: 0, total, paid: 0, balanceDue: total,
      items: lines.map((line) => ({ productName: line.name, variantLabel: line.hasVariants ? "Bottle green" : null, quantity: 1, productImage: line.imageUrl })),
    },
    payment: { eligible: true, gateway: gateways[0], gateways, paymentType: deposit ? "deposit" : "full", amountDue: deposit ? 5000 : total, restDue: deposit ? "on_delivery" : null, refusal: null, requiresCardForm: false, hostedRedirect: true },
  };
}

/** The ways to pay a store lists that takes its orders online. */
export const GALLERY_ONLINE_GATEWAYS = [{ id: "sslcommerz", name: "SSLCommerz", countries: ["BD"] }, { id: "bkash", name: "bKash", countries: ["BD"] }];

// ─── Sets and other offers on a product page ──────────────────────────────

function kit(indexes: number[], bangla: boolean) {
  const items = indexes.map((index) => {
    const card = cardProduct(index, { bangla });
    return {
      variantId: `sku_${index}`, productId: card.id, productName: card.name, options: card.hasVariants ? [{ name: "Colour", value: "Bottle green" }] : [], quantity: index === 15 ? 2 : 1,
      imageUrl: card.imageUrl, imageMediaId: null, imageAlt: null, productSlug: card.slug, delivery: "physical" as const, price: card.discountedPrice,
    };
  });
  const compareAtPrice = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const price = Math.round(compareAtPrice * 0.88);
  return {
    components: items, componentCount: items.length, unavailableItems: 0, price, compareAtPrice, saving: compareAtPrice - price, savingPercent: 12, availabilityBand: "in_stock" as const, fulfillmentKind: "physical" as const, cashPayable: true,
  };
}

function placed(index: number, bangla: boolean, over: Partial<StorefrontPlacedOffer> = {}): StorefrontPlacedOffer {
  const card = cardProduct(index, { bangla });
  return {
    variantId: `sku_${index}`, productId: card.id, productName: card.name, productSlug: card.slug, sku: `NB-${index}`, options: [], imageUrl: card.imageUrl, imageMediaId: null, imageAlt: null,
    fulfillmentKind: "physical", cashPayable: true, price: card.discountedPrice, compareAtPrice: card.price > card.discountedPrice ? card.price : null,
    requiresCustomization: false, availabilityBand: "in_stock", kit: null, customFields: [], ...over,
  };
}

/** The product with the merchant's sets beside it (`sets`), or as a set itself (`own-set`). */
export function withGalleryOffers<Detail extends ReturnType<typeof productDetail>>(detail: Detail, scenario: GalleryScenario): Detail {
  const bangla = scenario.locale === "bn";
  const index = fixtureProductIndexOf(detail.product.slug) ?? 0;
  if (scenario.offers === "own-set") return { ...detail, variants: detail.variants.map((variant) => ({ ...variant, kit: kit([0, 9, 6, 15], bangla) })) };
  if (scenario.offers !== "sets") return detail;
  const set = kit([index, 6, 15], bangla);
  return { ...detail, product: { ...detail.product, placedOffers: [
    placed(9, bangla, { variantId: "sku_set", sku: "NB-SET", productName: bangla ? "উৎসবের সেট: শাড়ি, কুশন কভার ও গামছা" : "Festive set: the saree with a cushion cover and two gamchas", price: set.price, compareAtPrice: set.compareAtPrice, kit: set }),
    placed(8, bangla, { options: [{ name: "Size", value: "42" }, { name: "Colour", value: "Tan" }] }),
    placed(14, bangla, { requiresCustomization: true }),
  ] } };
}
