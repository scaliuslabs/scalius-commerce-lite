/**
 * What the product card shows, computed once: the prices, the discount
 * badge, the photo or its placeholder, the buy action and the facts. Facts
 * come from the listing's `cardFacts` (core catalog/card-facts.ts: key
 * specs, options, pack size, delivery) and render nothing when the data is
 * missing: a card never shows "(0) reviews" or a guessed colour.
 */
import type { Product } from "@/lib/api";
import { formatMoney } from "@/lib/currency";
import { formatDiscountBadge } from "@/components/product/lib/pricing-engine";
import { getProductImageSrcSet, getProductImageUrl, hasProductImage, resolveProductImageUrl } from "@/lib/product-media";
import { isUnrenderedMediaOriginal } from "@scalius/shared/media-variants";
import { CARD_KEY_SPECS_MAX } from "@scalius/shared/card-facts";
import { productHref } from "@/lib/product-link";
import { getRuntimePresence } from "@/lib/api/runtime";
import { priceLineClaim } from "@scalius/shared/money";
import { capImageSrcSet } from "@/lib/responsive-image";
import type { ProductCondition } from "@scalius/shared/product-condition";
import { storefrontCopy, storefrontLanguage } from "@/lib/storefront-copy";
import { pageLanguage } from "@/lib/store-time-zone";
import type { StorefrontPhotoFrame } from "@scalius/shared/storefront-theme";
import { mediaGroundOf, type MediaGround } from "@scalius/shared/media-variants";
import { photoAt } from "@/lib/photo-ground";

export type ProductCardProduct = Product & { secondaryImageUrl?: string | null; imageAspect?: number | null; chosenVariantId?: string; chosenValue?: string };

/** Colour swatches a card draws before "+N". */
const SWATCHES_MAX = 4;

/** Intrinsic `width`/`height` per photo frame (the box's CSS ratio). */
export const CARD_IMAGE_DIMENSIONS = {
  square: { width: 400, height: 400 },
  tall: { width: 400, height: 533 },
  wide: { width: 400, height: 300 },
} as const satisfies Record<StorefrontPhotoFrame, { width: number; height: number }>;

interface ProductCardFactValues {
  /** At most CARD_KEY_SPECS_MAX key specs: the attribute's handle and name, display value and unit. */
  keySpecRows: Array<{ key: string; label: string; value: string; unit: string | null; number: number | null }>;
  /** The average (0-5) and the count of published reviews. */
  rating: { average: number; count: number } | null;
  packSize: string | null;
  /** "Free delivery", or the cheapest rate ("৳60"). */
  delivery: { free: true } | { free: false; fee: string } | null;
  /** The colour axis's values with the merchant's swatch colour (the value's own, else its swatch facet's), and how many more it has; a value without one is never guessed from its name. */
  swatches: { items: Array<{ label: string; colour: string }>; more: number };
}

export interface ProductCardModel {
  name: string;
  /** The first words of its description, as plain text. */
  words: string | null;
  condition: string | null;
  href: string;
  soldOut: boolean;
  /** Null when the product has no photo. `original`: it has no smaller copies yet. */
  image: { src: string; srcset: string | undefined; alt: string; original: boolean; /** What lies behind the thing on it, once measured. */ ground: MediaGround | undefined; /** Its focus point, for a frame that cuts it (photoAt). */ at: string | undefined } | null;
  /**
   * The hover photo's CDN URL and the card's `srcset` cap: the card names it
   * once and its intent script derives the same `src` (480px) and capped
   * `srcset` the photo has (hoverImageSources).
   */
  hoverImage: { url: string; maxWidth: number | undefined } | null;
  price: {
    current: string;
    /** The struck regular price of the SKU whose price this is, while it is discounted (priceLineClaim). */
    regular: string | null;
    /** The price varies by option ("From ৳2,450"). */
    from: boolean;
  };
  /** The sale badge ("-20%") of the SKU whose price the card shows, or null without a discount. */
  percentOff: string | null;
  /** The product can be added from the card: in stock, a simple product, no buyer inputs, a real price. */
  quickAddEligible: boolean;
  /** The product has options, so the card's action is "Choose options" on the product page. */
  needsOptions: boolean;
  facts: ProductCardFactValues;
}

/** A fact stands on the cards of a list once this many of its goods have it. */
const FACT_SHARE = 0.6;

/** A fact as a list names it. */
export interface CardFactName {
  key: string;
  label: string;
}

/**
 * The facts every card of a list shows: the same ones in the same order on
 * each, so the eye runs down a column. A product without one says so ("RAM –")
 * and its other facts do not move into the place.
 */
export function cardFactNames(products: readonly Pick<ProductCardProduct, "cardFacts">[]): CardFactName[] {
  const seen = new Map<string, { label: string; count: number; rank: number }>();
  for (const { cardFacts } of products) {
    (cardFacts?.keySpecRows ?? []).forEach(({ key, label }, rank) => {
      const entry = seen.get(key);
      seen.set(key, { label: entry?.label ?? label, count: (entry?.count ?? 0) + 1, rank: (entry?.rank ?? 0) + rank });
    });
  }
  return [...seen]
    .filter(([, { count }]) => count >= products.length * FACT_SHARE)
    .sort(([, left], [, right]) => left.rank / left.count - right.rank / right.count)
    .slice(0, CARD_KEY_SPECS_MAX)
    .map(([key, { label }]) => ({ key, label }));
}

/** What the add button says is written once a page, beside the first card that has one. */
export function cardWordsOnce(locals: object): boolean {
  const store = locals as { cardWords?: true };
  if (store.cardWords) return false;
  store.cardWords = true;
  return true;
}

function nonEmpty(value: string | null | undefined): string | null {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text || null;
}

const cardPhoto = (url: string | null | undefined): string | null => (hasProductImage(url) ? url!.trim() : null);

function cardFactValues(product: ProductCardProduct, money: (amount: number) => string, ratings: boolean): ProductCardFactValues {
  const facts = product.cardFacts;
  const rating = ratings ? product.rating : null;
  const colourAxis = (facts?.options ?? []).find((option) => option.kind === "color");
  const stored = facts?.delivery ?? null;
  const delivery = product.freeDelivery || stored?.free === true
    ? { free: true as const }
    : stored && stored.free === false && stored.feeFrom > 0
      ? { free: false as const, fee: money(stored.feeFrom) }
      : null;
  const known = (colourAxis?.swatches ?? []).flatMap((swatch) => {
    const label = nonEmpty(swatch.label);
    const colour = swatch.hex && /^#[0-9a-f]{6}$/i.test(swatch.hex) ? swatch.hex : null;
    return label && colour ? [{ label, colour }] : [];
  });
  const items = known.slice(0, SWATCHES_MAX);
  const keySpecRows = (facts?.keySpecRows ?? []).flatMap((spec) => {
    const label = nonEmpty(spec.label);
    const value = nonEmpty(spec.value);
    return label && value ? [{ key: spec.key, label, value, unit: nonEmpty(spec.unit), number: typeof spec.number === "number" ? spec.number : null }] : [];
  }).slice(0, CARD_KEY_SPECS_MAX);
  return {
    keySpecRows,
    rating: rating && rating.count > 0 && rating.average > 0 ? { average: rating.average, count: rating.count } : null,
    packSize: nonEmpty(facts?.packSize),
    delivery,
    // "+N" counts every other colour, those without a known colour included.
    swatches: { items, more: items.length > 0 ? Math.max(0, (colourAxis?.count ?? items.length) - items.length) : 0 },
  };
}

/**
 * Whether a card states the product's condition: only a used or refurbished
 * one. "New" is the default of every new product, and on a card it reads as
 * a new-arrival badge.
 */
export function cardCondition(condition: ProductCondition | null | undefined): condition is "used" | "refurbished" {
  return condition === "used" || condition === "refurbished";
}

/** The description's first words; cut in the middle of a sentence they say so, without a comma or a dash hanging at their end. */
function firstWords(words: string | null | undefined): string | null {
  const text = nonEmpty(words);
  if (!text) return null;
  return /[.!?।…:]$/u.test(text) ? text : `${text.replace(/[\s,;–—-]+$/u, "")}…`;
}

export function productCardModel(
  product: ProductCardProduct,
  options: {
    currencySymbol: string;
    currencyCode: string;
    /** Largest rendered image width at the supported screen densities. */
    imageMaxWidth?: number;
    /** False while the store has no published review or reviews are off (`hasReviews`): no card shows a rating. */
    ratings?: boolean;
    /** Values the list was cut down to, one an option ("42"): the card opens on them. */
    choose?: readonly string[];
    /** The request's language, so prices and the sale badge read in its digits wherever the card renders. */
    language?: string;
  },
): ProductCardModel {
  const money = (amount: number) => formatMoney(amount, { symbol: options.currencySymbol, code: options.currencyCode });
  const from = product.priceVaries === true;
  // One rule with the product page: the old price and percent are the card SKU's own (the API's pair).
  const claim = priceLineClaim({ current: product.discountedPrice, regular: product.price });
  const soldOut = product.availableForSale === false;
  const photo = cardPhoto(product.imageUrl);
  // The second photo is a pleasure, not the product: one without smaller copies (up to 2400 px) is not fetched for it.
  const hoverPhoto = photo && !isUnrenderedMediaOriginal(product.secondaryImageUrl) ? cardPhoto(product.secondaryImageUrl) : null;
  const quickAddEligible = product.quickAddEligible === true && !soldOut && !product.hasVariants &&
    product.priceVaries !== true && product.discountedPrice > 0 &&
    !product.isGiftCard && !product.requiresCustomization && !product.customizationUnavailable &&
    (product.customization?.fields.length ?? 0) === 0;
  return {
    name: product.name,
    words: firstWords(product.cardFacts?.words),
    condition: cardCondition(product.productCondition) ? storefrontCopy(storefrontLanguage(pageLanguage())).card.condition[product.productCondition!] : null,
    href: productHref(product, getRuntimePresence(), options.choose),
    soldOut,
    image: photo
      ? {
          src: getProductImageUrl(photo, 480),
          srcset: options.imageMaxWidth
            ? capImageSrcSet(getProductImageSrcSet(photo), options.imageMaxWidth)
            : getProductImageSrcSet(photo),
          alt: product.imageAlt || product.name,
          // Until its smaller copies are made a photo shows as it was uploaded, and waits for its turn.
          original: isUnrenderedMediaOriginal(photo),
          ground: mediaGroundOf(photo) ?? undefined,
          at: photoAt(photo),
        }
      : null,
    hoverImage: hoverPhoto
      ? { url: resolveProductImageUrl(hoverPhoto), maxWidth: options.imageMaxWidth }
      : null,
    price: {
      current: money(product.discountedPrice),
      regular: claim.compareAt === null ? null : money(claim.compareAt),
      from,
    },
    percentOff: claim.percentOff !== null ? formatDiscountBadge(product.price, product.discountedPrice, options.language) : null,
    quickAddEligible,
    needsOptions: !soldOut && product.hasVariants,
    facts: cardFactValues(product, money, options.ratings !== false),
  };
}
