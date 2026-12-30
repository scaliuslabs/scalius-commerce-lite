// src/lib/api/types.ts
//
// Centralized type definitions for the Scalius Commerce storefront.
//
// SDK response types are re-exported with short aliases from @scalius/api-client.
// Domain interfaces (Product, Category, etc.) are kept locally because the SDK
// exports per-endpoint response wrappers, not standalone domain types.

// ---------------------------------------------------------------------------
// SDK Re-exports (response types, aliased for brevity)
// ---------------------------------------------------------------------------

import type { DeliveryDays, DeliveryPromise } from "@scalius/shared/delivery-promise";
import type { PostApiV1StorefrontAgentContextsByContextIdCheckoutSubmitData, PutApiV1StorefrontAgentContextsByContextIdStateData } from "@scalius/api-client/types";
import type { SeoDiscoverySettings } from "@scalius/shared/seo-discovery";
import type { StorefrontSearchSort } from "@scalius/shared/listing-sorts";
import type { ProductCondition } from "@scalius/shared/product-condition";
import type {
  DeliveryMethodKind,
  FulfillmentKind,
  FulfillmentType,
} from "@scalius/shared/fulfilment";
import type { LineAnswerType } from "@scalius/shared/line-properties";
import type { BuyerUploadType } from "@scalius/shared/buyer-upload-value";
import type { CustomerOrderProgress, CustomerOrderTimelineEvent } from "./customer-auth";
import type { OrderLineExtras } from "../order-line-extras";

/**
 * The order request the storefront's checkout builds: the buyer's submit
 * (the storefront context's `checkout/submit` body) beside the cart, delivery
 * selection, codes and presence the quote put in the context
 * (`storefront-context-checkout.ts` splits them), keyed by its checkout id.
 */
type OrderPostRequest =
  & Omit<NonNullable<PostApiV1StorefrontAgentContextsByContextIdCheckoutSubmitData["body"]>, "expectedRevision" | "idempotencyKey">
  & NonNullable<PutApiV1StorefrontAgentContextsByContextIdStateData["body"]>
  & {
    checkoutRequestId: string;
    shippingCharge?: number;
    /** The buyer's consent and tracking ids, set by the checkout proxy; they travel beside the order (a header), never in it. */
    trackingSignals?: object | null;
    /** Set by `createOrder` from the buyer's cookies: where the visit came from. */
    visit?: string | null;
  };

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    /** `total` is a lower bound (the API counts to a cap): show "1,000+". */
    totalIsCapped?: boolean;
    /** False where only the first matches were looked through: a filter may then find fewer than the shop sells. */
    coversEveryMatch?: boolean;
  };
  priceRange?: BuyerPriceRange;
  facets?: ProductFacet[];
  /** "N★ & up" rows of the listing's scope (empty when nothing in scope has a review). */
  ratingFacet?: RatingFacetValue[];
  /** Set when the search matched nothing and these results are for this corrected query. */
  correctedQuery?: string | null;
  /** The order the listing was read in (the response's `sort`): the store's default when the URL named none. */
  sort?: StorefrontSearchSort;
  /** The order this search began with: every later page, sort and filter of the same words sends it back. */
  rankingId?: string;
}

/** One "N★ & up" row of a listing: products averaging at least `min` stars. */
export interface RatingFacetValue {
  min: number;
  count: number;
}

/** A card's published-review average and count; null without a published review. */
interface ProductCardRating {
  average: number;
  count: number;
}

/** Published-review aggregates of one product (5★ first in the histogram). */
export interface ProductReviewSummary {
  average: number;
  count: number;
  histogram: Array<{ rating: number; count: number }>;
}

/** One published review, as the product page and the public list send it. */
export interface PublicProductReview {
  id: string;
  rating: number;
  title: string | null;
  body: string | null;
  authorName: string;
  variantLabel: string | null;
  /** On a delivered order line ("Verified purchase"); false for a review an app imported without one. */
  verifiedPurchase: boolean;
  publishedAt: string;
  editedAt: string | null;
  reply: { body: string; repliedAt: string } | null;
}

/** The product page's `reviews`: the summary and the first page (null when the store's reviews are off). */
export interface ProductReviews {
  summary: ProductReviewSummary;
  items: PublicProductReview[];
  nextCursor: string | null;
}

export interface BuyerPriceRange {
  min: number;
  max: number;
}

/**
 * Where a listing facet comes from: a typed attribute, a merchant option axis,
 * the brand, or the category tree (values are category slugs to link to).
 */
export type ProductFacetKind = "attribute" | "option" | "brand" | "category";
/** How a facet renders. Authoritative for attributes (merchant-chosen); options and brand send "checkbox". */
export type ProductFacetDisplay = "checkbox" | "range" | "swatch" | "search_list";

export interface ProductFacetValue {
  /**
   * The URL value: submitted as `?<facet.slug>=<value>` (repeatable; OR within
   * a facet, AND across facets). Normalised: lowercased text, a canonical
   * number ("15.6"), "1"/"0" for yes/no, a brand slug.
   */
  value: string;
  /** What the buyer reads ("Samsung", "15.6 in", "Yes"). */
  label: string;
  /** Products matching every other facet's selection plus this value; 0 renders disabled unless selected. */
  count: number;
  /** "#rrggbb" for swatch facets (the merchant's colour of the value), else null. */
  swatch: string | null;
}

export interface ProductFacet {
  /** Attribute id, "option.<axis>" or "brand". */
  id: string;
  name: string;
  /** Query key: attribute slug, "option.<axis>" or "brand". A range facet filters with `<slug>.min` and `<slug>.max`. */
  slug: string;
  kind: ProductFacetKind;
  display: ProductFacetDisplay;
  /** Unit of a number attribute ("in", "GB"). */
  unit: string | null;
  /** At most 100 values (500 brands; top by count, selected ones kept), in display order; empty for a range facet. */
  values: ProductFacetValue[];
  /** A range facet's bounds over the products matching the other facets' selections; null otherwise. */
  range: { min: number; max: number } | null;
}

// ---------------------------------------------------------------------------
// Product & Category Types (local domain types — SDK only has response wrappers)
// ---------------------------------------------------------------------------

interface ProductRichContent {
  id: string;
  title: string;
  content: string;
}

type ProductOptionStandardMapping =
  "size" | "color" | "material" | "pattern" | "none";

export interface ProductOptionDefinition {
  id: string;
  name: string;
  position: number;
  standardMapping: ProductOptionStandardMapping;
  values: Array<{ id: string; value: string; position: number; swatch?: ProductOptionValueSwatch | null }>;
}

/** An option value's swatch (Products: a colour and/or an image from Files); `imageUrl` null while the file is not shown. */
interface ProductOptionValueSwatch {
  color: string | null;
  mediaId?: string | null;
  imageUrl: string | null;
}

interface SelectedProductOption {
  optionDefinitionId: string;
  optionValueId: string;
  name: string;
  value: string;
  position: number;
  valuePosition: number;
  standardMapping: ProductOptionStandardMapping;
}

/**
 * What a card can say beyond title, price and photo, all from stored data
 * (`cardFacts` on listing and homepage products; the API's ProductCardFacts).
 */
interface ProductCardFacts {
  brand: { name: string; slug: string } | null;
  /** Up to CARD_KEY_SPECS_MAX key specs in spec-table order: name, display value (a number carries its unit) and unit. */
  keySpecRows: Array<{ key: string; label: string; value: string; unit: string | null; number?: number | null }>;
  /** Option axes with two or more values sold on a live SKU. */
  options: Array<{
    name: string;
    kind: "color" | "size" | "other";
    count: number;
    swatches: Array<{ label: string; hex: string | null }>;
  }>;
  /** Units sold in the last 30 days; null below 10. */
  soldLast30Days: number | null;
  packSize: string | null;
  /** The first words of its description, in the shop's own language only. */
  words: string | null;
  delivery: { free: true } | { free: false; feeFrom: number } | null;
}

/**
 * A storefront-visible custom field: `namespace.key` is the
 * stable binding; `value` is JSON per `type` (money in decimal major units).
 */
export interface StorefrontCustomField {
  namespace: string;
  key: string;
  name: string;
  type: string;
  value: unknown;
  reference?: { id: string; url: string; alt?: string | null; width?: number | null; height?: number | null };
}

export interface Product {
  fields?: Record<string, import("@scalius/shared/custom-fields").CustomFieldWireValue>;
  id: string;
  name: string;
  slug: string;
  description: string | null;
  price: number;
  discountType: "percentage" | "flat" | null;
  discountPercentage: number | null;
  discountAmount: number | null;
  discountedPrice: number;
  priceVaries?: boolean;
  freeDelivery: boolean;
  /** The product's shipping profile; null or absent: the default profile. */
  shippingProfileId?: string | null;
  isActive: boolean;
  metaTitle: string | null;
  metaDescription: string | null;
  canonicalPath?: string | null;
  productCondition?: ProductCondition | null;
  options?: ProductOptionDefinition[];
  noIndex?: boolean;
  features?: string[];
  additionalInfo?: ProductRichContent[];
  /** Specification rows, grouped and in the merchant's order. */
  attributes?: Array<{ name: string; value: string; slug: string; group: string | null; unit: string | null; keySpec: boolean; number?: number | null }>;
  /** The published brand record (product page, feeds); never a free-text attribute. */
  brand?: ProductBrand | null;
  categoryId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  imageUrl?: string | null;
  imageMediaId?: string | null;
  imageAlt?: string | null;
  /** Listing cards only: the next gallery photo, shown on hover. Never a video. */
  secondaryImageUrl?: string | null;
  /** Listing and homepage cards only: stored facts a card can show (core catalog/card-facts.ts). */
  cardFacts?: ProductCardFacts;
  /** Listing and homepage cards only: the published-review average and count; null without one. */
  rating?: ProductCardRating | null;
  /** Product page only: published reviews (null when the store's reviews are off). */
  reviews?: ProductReviews | null;
  category?: CategorySummary;
  hasVariants: boolean;
  availableForSale?: boolean;
  /** Public card projection: one priced, available SKU with no buyer choices or inputs. */
  quickAddEligible?: boolean;
  variants?: ProductVariant[];
  /** Automatic Buy X get Y discounts this product counts toward (product page only). */
  offers?: ProductBuyGetOffer[];
  /** Gift-card product (product page only): every SKU is a denomination. */
  isGiftCard?: boolean;
  /** Buyer inputs asked above Add to cart (product page only); null when none. */
  customization?: ProductCustomization | null;
  /** Some buyer input is required: quick-buy must send the buyer to the product page. */
  requiresCustomization?: boolean;
  /** The store's buyer-input setup is unreadable: the product can't be bought. */
  customizationUnavailable?: boolean;
  /** Product page only: the layout it names; null follows its category. */
  layout?: string | null;
  /** Product page only: the layouts its categories name for their products, the nearest first. */
  categoryLayouts?: string[];
  /** Product page only: active quantity tiers, priced by checkout exactly as listed. */
  bundles?: ProductBundleTier[];
  /** Product page only: "EMI on card payment, from X/month"; null when it must not show. */
  emi?: ProductEmiOffer | null;
  /** Product page only: content blocks other than the tabs, in placement then page order. */
  contentBlocks?: ProductPageContentBlock[];
  /** Product page only: the ready files those blocks name (a missing file is absent). */
  contentBlockMedia?: ProductPageBlockMedia[];
  /** Product page only: every warranty a SKU of the page has, each once (a variant's `warrantyId`). */
  warranties?: Array<ProductWarranty & { id: string }>;
  /** Product page only: storefront-visible custom fields, in the merchant's order. */
  customFields?: StorefrontCustomField[];
  /**
   * Product page only: other products' SKUs placed under this page's own
   * offers, in order (a kit, a cross-sold SKU); one that cannot be bought now is left out.
   */
  placedOffers?: StorefrontPlacedOffer[];
}

/** A SKU made of other SKUs, as the product read gives it (`variants[].kit`). */
export type StorefrontKit = import("@scalius/api-client/types").StorefrontKit;
/** Another product's SKU placed under a page's own offers (`product.placedOffers`). */
export type StorefrontPlacedOffer = import("@scalius/api-client/types").StorefrontPlacedOffer;

export type ProductPageContentBlock = import("@scalius/api-client/types").ProductPageContentBlock;

export interface ProductPageBlockMedia {
  id: string;
  kind: "image" | "video";
  url: string;
  altText: string | null;
  width: number | null;
  height: number | null;
  posterUrl: string | null;
}

interface ProductWarranty {
  name: string;
  provider: "brand" | "store";
  duration: { value: number; unit: "days" | "months" | "years" };
  replacementDays: number | null;
  terms: string | null;
}

/** A quantity tier ("2 for 10% off", "3 for ৳900") in major units. */
export interface ProductBundleTier {
  quantity: number;
  discountType: "percentage" | "fixed_price";
  discountPercentage: number | null;
  /** The price of the whole set for `fixed_price`. */
  price: number | null;
  label: string | null;
  isActive: boolean;
}

/** The lowest monthly amount of the store's EMI plans for a product. Informational only. */
interface ProductEmiOffer {
  provider: string;
  months: number;
  monthly: number;
  monthlyMinor: number;
}

/** One buyer input as the product page renders it (schema order). */
export interface ProductCustomizationField {
  key: string;
  label: string;
  /** `file` only for an app's line input (buyer uploads). */
  type: LineAnswerType;
  required: boolean;
  help: string | null;
  /** text/textarea only. */
  maxLength: number | null;
  /** text only: numbers and nothing else. */
  digits?: true;
  /** date only: which days and times can be chosen, on the store's clock. */
  date?: import("@scalius/shared/line-date-input").DateInputRules;
  /** `file` only: the types, largest file and most files it takes (bounded by the store). */
  accept?: BuyerUploadType[];
  maxBytes?: number;
  maxFiles?: number;
  /** text/textarea/checkbox surcharge per unit, in major units; 0 for selects. */
  price: number;
  priceMinor: number;
  options: Array<{ value: string; label: string; price: number; priceMinor: number }>;
  /**
   * The app that asks for it (an app's line input, manifest
   * `checkout.lineInputs`; its key is then `<app id>.<key>`). Absent for the
   * product's own inputs. The storefront adds these (`productBuyerInputFields`).
   */
  appId?: string;
  /**
   * The SKUs an app's input applies to (`checkout.lineInputs[].variants`):
   * the buy form shows and sends it only while one of them is chosen.
   * Absent: every SKU.
   */
  variantIds?: string[];
  /**
   * An app input whose words the merchant writes: the revision of the words
   * drawn. The buy form sends it back as the answer's `revision`.
   */
  textRevision?: string;
}

export interface ProductCustomization {
  fields: ProductCustomizationField[];
}

/**
 * What a recommendation list mostly is, so its title stays honest:
 * "Customers also bought" only for `also_bought` (real co-purchases by two or
 * more buyers), "You might also like" for `similar`, "Popular right now" and
 * "New arrivals" for lists without source products.
 */
export type ProductRecommendationReason = "also_bought" | "similar" | "popular" | "new_arrivals";

export interface ProductRecommendations {
  reason: ProductRecommendationReason;
  products: Product[];
}

export interface ProductBuyGetOffer {
  promotionId: string;
  title: string;
  /** "buy": `products` are what the buyer gets; "get": this product is given and `products` are what to buy. */
  role: "buy" | "get";
  buyQuantity: number | null;
  buyAmount: number | null;
  getQuantity: number;
  /** 100 means the items to get are free. */
  percentOff: number;
  endsAtEpochSeconds: number | null;
  products: Array<{ id: string; slug: string; name: string; variantId: string | null; price: number | null }>;
}

/** What one unit costs from `minQuantity` units of the SKU in the cart on, in the page's currency. */
export interface QuantityPrice {
  minQuantity: number;
  price: number;
}

export interface ProductVariant {
  id: string;
  /** Product page only: this SKU's storefront-visible custom fields. */
  customFields?: StorefrontCustomField[];
  productId: string;
  optionCombinationKey: string | null;
  imageId: string | null;
  imageMediaId?: string | null;
  imageUrl?: string | null;
  selectedOptions: SelectedProductOption[];
  weight: number | null;
  sku: string;
  price: number;
  /**
   * Product page only: the unit price from more units on, as the cart charges
   * it, each quantity where it changes, fewest first; empty when the quantity
   * changes nothing. Below the first, the SKU's own price holds.
   */
  quantityPrices?: QuantityPrice[];
  stock: number;
  reservedStock?: number;
  availabilityBand?: import("@scalius/shared/buyer-availability").BuyerAvailabilityBand;
  isDefault?: boolean;
  trackInventory?: boolean;
  lowStockThreshold?: number | null;
  barcode?: string | null;
  barcodeType?: "ean13" | "upc" | "isbn" | "gtin" | "custom" | string | null;
  discountType: "percentage" | "flat" | null;
  discountPercentage: number | null;
  discountAmount: number | null;
  /** physical (shipped or picked up), digital, or service (performed, no delivery); a kit's from its items. */
  fulfillmentKind?: FulfillmentKind;
  /** Product page only: cash may pay for it (false for a key, a download, a gift card, or a kit holding one). */
  cashPayable?: boolean;
  /** Product page only: this SKU's warranty, an id in the product's `warranties`; null without one. */
  warrantyId?: string | null;
  /** Product page only: its contents, price against them and band when it is a kit; null otherwise. */
  kit?: StorefrontKit | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface ProductMedia {
  id: string;
  mediaId: string;
  kind: "image" | "video";
  url: string;
  posterMediaId: string | null;
  posterUrl: string | null;
  altText: string;
  caption: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  isPrimary: boolean;
  sortOrder: number;
  status: "ready" | "trashed";
}

export interface Category {
  id: string;
  /** Category page only: storefront-visible custom fields. */
  customFields?: StorefrontCustomField[];
  name: string;
  slug: string;
  description: string | null;
  /** Available on category detail responses; omitted from list responses. */
  content?: string | null;
  imageUrl: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  canonicalPath?: string | null;
  noIndex?: boolean;
  excludeFromSitemap?: boolean;
  /** Tree placement (catalogue 1a): the parent category and the 0-3 depth. */
  parentId?: string | null;
  depth?: number;
  /** Category detail only: a theme listing template id, or null for the theme default. */
  layout?: string | null;
  /** Category detail only: published sub-categories (sub-category pills and shelves). */
  children?: CategoryTreeLink[];
  /** Category detail only: published ancestors, root first, ending with this category. */
  breadcrumb?: Array<CategoryTreeLink & { depth: number }>;
  createdAt: string | null;
  updatedAt?: string | null;
}

interface CategoryTreeLink {
  id: string;
  name: string;
  slug: string;
  canonicalPath: string | null;
  imageUrl?: string | null;
}

interface ProductBrand {
  id: string;
  name: string;
  slug: string;
  canonicalPath?: string | null;
}

interface BrandLogo {
  mediaId: string;
  url: string;
  alt: string;
  width: number | null;
  height: number | null;
}

/** A published brand (`/brands/<slug>`). */
export interface Brand extends ProductBrand {
  canonicalPath: string | null;
  /** Brand page only: storefront-visible custom fields. */
  customFields?: StorefrontCustomField[];
  logo: BrandLogo | null;
  description: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  noIndex: boolean;
  excludeFromSitemap: boolean;
  layout: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface BrandProductsResponse extends PaginatedResponse<Product> {
  brand: Brand | null;
  brandNotFound?: boolean;
}

export interface CategorySummary {
  id: string;
  name: string;
  slug: string;
  canonicalPath?: string | null;
}

export interface CategoryProductsResponse extends PaginatedResponse<Product> {
  category: Category | null;
  /** Bounded child samples for a category shelf landing; empty on refined views. */
  shelfProducts?: Product[];
  categoryNotFound?: boolean;
}

// ---------------------------------------------------------------------------
// Collection Types (local domain types — SDK only has response wrappers)
// ---------------------------------------------------------------------------

interface CollectionConfig {
  maxProducts?: number;
  title?: string;
  subtitle?: string;
}

export interface Collection {
  id: string;
  name: string;
  presentation: "grid" | "carousel";
  config: CollectionConfig;
  sortOrder: number;
  isActive: boolean;
  canonicalPath?: string | null;
  noIndex?: boolean;
  excludeFromSitemap?: boolean;
  /** Collection detail: a theme listing template id, or null for the theme default. */
  layout?: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface CollectionWithProducts extends Collection {
  description: string | null;
  /** Storefront-visible custom fields. */
  customFields?: StorefrontCustomField[];
  content: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  categories?: CategorySummary[];
  products?: Product[];
  featuredProduct?: Product | null;
  pagination: PaginatedResponse<Product>["pagination"];
  priceRange?: BuyerPriceRange;
  facets?: ProductFacet[];
  ratingFacet?: RatingFacetValue[];
  /** The order the listing was read in (its own when it has picked products, else the store's default). */
  sort?: StorefrontSearchSort;
  /** The order a search in it began with. */
  rankingId?: string;
}

// ---------------------------------------------------------------------------
// Page & Site Settings Types (local domain types — SDK only has response wrappers)
// ---------------------------------------------------------------------------

interface PageFeaturedImage {
  id: string;
  url: string;
  filename: string;
  size: number;
  mimeType?: string;
  altText?: string | null;
  width?: number | null;
  height?: number | null;
  folderId?: string | null;
  createdAt?: string | number;
  updatedAt?: string | number;
}

export interface Page {
  id: string;
  /** CMS page detail only: storefront-visible custom fields. */
  customFields?: StorefrontCustomField[];
  contentType: "page" | "article";
  title: string;
  slug: string;
  content: string;
  excerpt: string | null;
  author: string | null;
  tags: string[];
  metaTitle: string | null;
  metaDescription: string | null;
  canonicalPath?: string | null;
  noIndex?: boolean;
  excludeFromSitemap?: boolean;
  isPublished: boolean;
  hideHeader: boolean;
  hideFooter: boolean;
  hideTitle: boolean;
  /** The layout it names; null is the theme's default. */
  layout?: string | null;
  featuredImage?: PageFeaturedImage | null;
  publishedAt: number | null;
  sortOrder: number;
  createdAt: number;
  /** Articles only: CMS page reads leave it out. */
  updatedAt?: number;
  deletedAt: number | null;
}

// Recursive Navigation Item - supports unlimited nesting depth
export interface NavigationItem {
  id?: string;
  title: string;
  href?: string;
  openInNewTab?: boolean;
  /** The linked category's photo, when the item links a category that has one. */
  imageUrl?: string;
  subMenu?: NavigationItem[];
}

/** A footer menu link (a navigation item: nested links in `subMenu`). */
export type FooterMenuLink = NavigationItem;

/** A footer menu (Online store -> Navigation), as the layout read's `footerMenus` carries it. */
export interface FooterMenu {
  id: string;
  title: string;
  links: FooterMenuLink[];
}

/** A social profile from Settings -> Store (Business settings own them). */
export interface SocialLink {
  id: string;
  label: string;
  url: string;
  iconUrl?: string;
}

export interface SeoSettings {
  homepageTitle: string;
  homepageMetaDescription: string;
  socialImage: string;
  discovery: SeoDiscoverySettings;
}

// ---------------------------------------------------------------------------
// Order & Cart Types (local domain types — SDK only has response wrappers)
// ---------------------------------------------------------------------------

/** A buyer input frozen on an order line ("Engraving: Anika (+৳200)"). */
export interface OrderLineProperty {
  key: string;
  type: LineAnswerType;
  label: string;
  value: string;
  /** The choice label for selects, "Yes" for ticked boxes, the text otherwise. */
  displayValue: string;
  /** Surcharge per unit, in major units. */
  price: number;
  priceMinor: number;
  /** The app the entry belongs to (an app's input or add-on); absent for the product's own. */
  appId?: string;
  /** An app input whose words the merchant writes (or with a choice that needs confirmation): the revision of the words frozen in `label`. */
  textRevision?: string;
  /** The revision of the words the buyer answered (absent: none named). */
  revision?: string;
  /** A choice that needs confirmation: the agreement the buyer accepted. */
  confirmation?: { text: string };
  /** A choice its app draws itself: printed only where the row holds no add-on of that app (`printedLineAnswers`). */
  appDrawnChoice?: true;
}

/** How an order line reaches the buyer and what it carries (Wave A). */
export interface OrderLineFulfilmentFacts {
  fulfillmentType?: FulfillmentType;
  /** Units handed over so far (sent, picked up, performed). */
  fulfilledQuantity?: number;
  /** Units still to come: never one refunded instead of sent. */
  fulfillableQuantity?: number;
  properties?: OrderLineProperty[];
  propertiesPrice?: number;
  propertiesPriceMinor?: number;
  baseUnitPriceMinor?: number | null;
  /** The bundle the line was bought in: `parent` is the kit's or bundle's own SKU and product; null for a plain line. */
  bundle?: OrderLineBundleFacts | null;
}

interface OrderLineBundleFacts {
  id: string;
  /** The bundle's title as the order froze it: a kit's own name. */
  title?: string;
  kind: "expand" | "merge" | "kit";
  parent: { variantId: string; productId: string } | null;
  anchor: boolean;
  /** Bundles bought; null when the line's quantity no longer reads as whole bundles. */
  units: number | null;
  perUnit: number | null;
}

export interface OrderPickup {
  address: string | null;
  hours: string | null;
  /** When the store marked the order ready to collect; null until then. */
  readyAt: string | null;
}

/** One handed-over action as the buyer sees it: a parcel sent, a pickup, a performed service. */
export interface BuyerOrderFulfilment {
  id: string;
  kind: FulfillmentType;
  createdAt: string | null;
  lines: Array<{ orderItemId: string; quantity: number }>;
  tracking: {
    shipmentId: string;
    courierName: string | null;
    trackingId: string | null;
    trackingUrl: string | null;
    status: string;
  } | null;
}

/** Order-level delivery facts every buyer order projection carries (Wave A). */
export interface OrderFulfilmentFacts {
  /** Some line ships, so the order has a delivery address. */
  requiresShipping?: boolean;
  /** The order's one delivery method; null when nothing physical was bought. */
  shippingMethodKind?: DeliveryMethodKind | null;
  pickup?: OrderPickup | null;
}

export interface OrderItem extends OrderLineFulfilmentFacts {
  id: string;
  productId: string;
  variantId: string | null;
  quantity: number;
  price: number;
  productName: string | null;
  productImage: string | null;
  variantLabel: string | null;
  unitPriceMinor?: number | null;
  lineSubtotalMinor?: number | null;
  discountAmountMinor?: number | null;
  taxableAmountMinor?: number | null;
  taxAmountMinor?: number;
  /** Facts about the line (review, downloads, gift cards, warranty); absent when it has none. */
  extras?: OrderLineExtras | null;
}

export type OrderReceiptSupportRequestType =
  "cancel_pre_shipment" | "return" | "refund";

export interface OrderReceiptSupportRequest {
  id: string;
  orderId: string;
  customerId: string | null;
  type: OrderReceiptSupportRequestType;
  status: string;
  active: boolean;
  severity: "info" | "success" | "warning" | "danger";
  label: string;
  actionLabel: string;
  reason: string;
  /** An accepted return whose goods have not all come back. */
  goodsAwaited?: boolean;
  submittedAt: string | null;
  resolvedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** A delivered line a return may name, with the units that reached the buyer. */
export interface ReturnableOrderLine {
  orderItemId: string;
  productName: string;
  variantLabel: string | null;
  quantity: number;
}

export interface OrderReceiptSupportRequestAction {
  type: OrderReceiptSupportRequestType;
  label: string;
  description: string;
  eligible: boolean;
  disabledReason: string | null;
  /** A return: the delivered lines to choose from. */
  returnableItems?: ReturnableOrderLine[];
}

export interface OrderReceiptDiscount {
  /** Null for a discount a store app gave (`appId` names the app). */
  promotionId: string | null;
  appId?: string | null;
  title: string;
  code: string | null;
  /** The discount's main effect; delivery savings are in `shippingAmount` whatever the kind. */
  kind: "buy_x_get_y" | "product" | "order" | "shipping";
  amount: number;
  shippingAmount: number;
}

export interface OrderReceipt extends OrderFulfilmentFacts {
  id: string;
  /** The apps' checkout answers the buyer gave (`<app id>.<key>`), worded with `attributeApps`. */
  appAnswers?: Record<string, string>;
  attributeApps?: import("@scalius/shared/plugins/checkout-attribute-text").CheckoutAttributeApp[];
  /** Short per-store number ("#1001"); absent until every order has one. */
  orderNumber?: number | null;
  customerName: string;
  /** The phone the courier calls (null: placed without one); the receipt is proof-gated to its buyer. */
  customerPhone: string | null;
  customerEmail: string | null;
  /** True when the order is saved to a customer account. */
  accountLinked: boolean;
  /** Null when nothing ships (pickup, service-only or digital orders). */
  shippingAddress: string | null;
  /** The rest of the shipping snapshot (MARKETS-DESIGN D7); a Bangladesh order adds City/Thana/Area. */
  shippingCountryCode?: string | null;
  shippingAddressLine2?: string | null;
  shippingDependentLocality?: string | null;
  shippingLocality?: string | null;
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  totalAmount: number;
  shippingCharge: number;
  discountAmount: number | null;
  currencyCode?: string | null;
  currencyDecimalPlaces: number;
  subtotalAmountMinor?: number | null;
  shippingAmountMinor?: number | null;
  shippingMethodId?: string | null;
  shippingMethodName?: string | null;
  shippingMethodDescription?: string | null;
  /** The delivery days promised when the order got its delivery method. */
  expectedDelivery?: DeliveryPromise | null;
  shippingMethodBaseAmountMinor?: number | null;
  shippingFeeWaived?: boolean | null;
  discountAmountMinor?: number | null;
  /** Each discount used: `amount` off the items, `shippingAmount` off delivery. */
  discounts?: OrderReceiptDiscount[];
  /** The charges apps added to the order (a cash fee, a gift box). */
  charges?: Array<{ title: string; amountMinor: number }>;
  /** The buyer's order note. */
  notes?: string | null;
  taxAmountMinor?: number;
  totalAmountMinor?: number | null;
  taxLabel?: string | null;
  pricesIncludeTax?: boolean;
  /** Null when nothing ships (pickup, service-only or digital orders). */
  city: string | null;
  zone: string | null;
  area: string | null;
  cityName: string | null;
  zoneName: string | null;
  areaName: string | null;
  status: string;
  paymentMethod: string | null;
  paymentStatus: string;
  /** An invoice's terms: paid later by `dueAt`; null or absent when the order is not paid by invoice. */
  paymentTerms?: { kind: "net"; days: number; dueAt: string; overdue: boolean } | null;
  paidAmount: number;
  balanceDue: number;
  /** Items that came back before they were paid for: the total less this is what the order costs. */
  returnedNotCharged?: number;
  refundedAmount?: number;
  createdAt: string | null;
  updatedAt: string | null;
  items: OrderItem[];
  supportRequests: OrderReceiptSupportRequest[];
  supportRequestActions: OrderReceiptSupportRequestAction[];
  supportRequestIntro: string;
  /** Where the order is: the same tracker and dated updates as the account order page. */
  tracking?: OrderReceiptTracking | null;
  /** Each handed-over action: a parcel sent, a pickup, a performed service. */
  fulfillments?: BuyerOrderFulfilment[];
  /** The order thread, once the buyer or the store has written on it. */
  conversationId?: string | null;
  /** What the buyer is shown of the order, decided by the API: the account order page sends the same. */
  buyerView: import("@scalius/shared/buyer-order-view").BuyerOrderDetailView;
  /** The payment the buyer may make, or why none would start; null when the read omitted it (the status poll). */
  paymentRecovery: import("./customer-auth").CustomerPaymentRecovery | null;
}

export interface OrderReceiptTracking {
  progress: CustomerOrderProgress;
  timeline: CustomerOrderTimelineEvent[];
  shipments: Array<{
    /** The state key the page words (presentOrderTracking); absent from an older API. */
    status?: string;
    statusLabel: string;
    courierName: string | null;
    trackingId: string | null;
    trackingUrl: string | null;
    items?: Array<{ name: string | null; variantLabel: string | null; quantity: number }>;
  }>;
}

export type CreateOrderPayload = OrderPostRequest & { attributes?: Record<string, string>; shippingRateToken?: string };

// ---------------------------------------------------------------------------
// Other Types (local domain types — SDK only has response wrappers)
// ---------------------------------------------------------------------------

export interface LocationData {
  id: string;
  name: string;
  type: "city" | "zone" | "area";
  parentId: string | null;
  isActive: boolean;
  sortOrder: number;
}

export interface ShippingMethod {
  id: string;
  name: string;
  fee: number;
  /** The currency of every amount here. Absent from older APIs: the page's. */
  currencyCode?: string;
  /** Calculated courier fees become known only after a checkout quote. */
  rateSource?: string;
  /** Delivery is free once the items subtotal (before discounts) reaches this. */
  freeOver?: number | null;
  description: string | null;
  /** Pickup rates name the place the buyer collects from. */
  kind?: "delivery" | "pickup";
  /**
   * The countries the rate's shipping zone serves, `entire` when every
   * address there gets this zone (none for local pickup).
   */
  countries?: Array<{ code: string; entire: boolean }>;
  pickupAddress?: string | null;
  pickupHours?: string | null;
  /** How many days the delivery takes; null or absent: nothing is promised. */
  deliveryDays?: DeliveryDays | null;
  /** The same as dates, for an order placed today (`deliveryDayText` words them). */
  expectedDelivery?: DeliveryPromise | null;
  isActive: boolean;
  sortOrder: number;
  createdAt: string | null;
  /**
   * Shipping profiles' own rates behind this option: a product of
   * `profileId` pays one of these instead of `fee` (absent or empty: every
   * product pays `fee`). Read with `shippingMethodsForProfile`.
   */
  profileRates?: ShippingProfileRate[];
}

interface ShippingProfileRate {
  profileId: string;
  fee: number;
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
  minSubtotal: number | null;
  maxSubtotal: number | null;
  freeOver: number | null;
}

export interface AnalyticsConfig {
  id: string;
  type: string;
  usePartytown: boolean;
  config: string;
  location: string;
  /** Custom code: what the merchant says it is for; without one it waits as marketing. */
  consentType?: string | null;
}

// ---------------------------------------------------------------------------
// Checkout Language Types (local domain type — SDK only has response wrappers)
// ---------------------------------------------------------------------------

import type { CheckoutLanguageData as CheckoutLanguageStrings } from "@scalius/shared/checkout-language";

export interface CheckoutLanguageData {
  id: string;
  name: string;
  code: string;
  languageData: CheckoutLanguageStrings;
  fieldVisibility: {
    showOrderNotesField: boolean;
    showAreaField: boolean;
  };
  isActive: boolean;
  isDefault: boolean;
}
