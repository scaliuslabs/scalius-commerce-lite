// What app components get, built from what the page already holds: the
// header and footer data from the layout read and the theme, a card from the
// same card model the core card uses, a component section's settings from
// the page's section data. The shapes are the versioned contract
// (@scalius/shared/plugins/storefront-protocol): additive only.

import { priceLineClaim } from "@scalius/shared/money";
import type {
  StorefrontFieldValues,
  StorefrontFooterData,
  StorefrontHeaderData,
  StorefrontImage,
  StorefrontKit,
  StorefrontLink,
  StorefrontListingPage,
  StorefrontMenuItem,
  StorefrontMoney,
  StorefrontPlacedOffer,
  StorefrontProductCard,
  StorefrontProductMedia,
  StorefrontProductPage,
  StorefrontRenderJob,
  StorefrontResolvedSettings,
  StorefrontSectionSkinData,
  StorefrontSectionSkinSettings,
  StorefrontSkinnableSection,
  StorefrontTile,
  StorefrontWarranty,
} from "@scalius/shared/plugins/storefront-protocol";
import { STOREFRONT_COMPONENT_LIMITS, STOREFRONT_PLACED_KIT_ITEMS_MAX, STOREFRONT_SECTION_SKIN_PROJECTIONS } from "@scalius/shared/plugins/storefront-protocol";
import { STOREFRONT_SEARCH_SCOPE_PARAM as SEARCH_SCOPE_PARAM, storefrontThemeRoutes } from "@scalius/shared/storefront-routes";
import {
  HOME_OPENING_PRODUCTS,
  HOME_PRODUCT_LIST_LIMIT,
  coreSectionSkinSettings,
  homeSectionProductLists,
  storefrontProductSourceKey,
  storefrontVisibleSection,
  type StorefrontSectionOf,
  type StorefrontSection,
} from "@scalius/shared/storefront-theme";
import { resolveBuyerAvailabilityBand, type BuyerAvailabilityBand } from "@scalius/shared/buyer-availability";
import { isCustomFieldMoney, type CustomFieldMoney } from "@scalius/shared/custom-fields";
import { toMinor } from "@scalius/shared/money";
import { formatMinorMoney, getDecimalPlaces } from "@/lib/currency";
import { sanitizeHtml } from "@scalius/shared/html-sanitize";
import { resolveStorefrontSettings, type StorefrontExtension } from "@scalius/shared/plugins/storefront-components";
import type { PluginSettingsSchema } from "@scalius/shared/plugins/settings-schema";
import { parsePluginSurfaceKey } from "@scalius/shared/plugins/storefront";
import type { StorefrontIcon } from "@scalius/shared/plugins/storefront-protocol";
import { storefrontIconView, storefrontNamedIcon } from "@scalius/shared/storefront-theme/icon-view";
import { STOREFRONT_FACT_ICONS, type StorefrontFactKind, type StorefrontIconValue } from "@scalius/shared/storefront-theme/icons";
import { mediaFocusOf, mediaImageSrcSet, mediaImageUrl } from "@scalius/shared/media-variants";
import { resolveMediaUrl } from "../media-url";
import type {
  CategoryNavigationNode,
  FooterMenu,
  NavigationItem,
  Product,
  ProductCustomizationField,
  ProductMedia,
  ProductOptionDefinition,
  ProductVariant,
  SocialLink,
  StorefrontCustomField,
} from "@/lib/api";
import type { StorefrontKit as ProductKit, StorefrontPlacedOffer as ProductPlacedOffer } from "@/lib/api/types";
import type { StorefrontBusinessInfo } from "@/lib/commerce-structured-data";
import { productCardModel, type ProductCardModel, type ProductCardProduct } from "@/components/cards/card-model";
import { specificationText } from "@/lib/specification-text";
import { socialProfileIconUrl } from "@/components/footer/footer-model";
import { skuWarranties, warrantyTerms } from "@/components/product/sku-warranties";
import { pickWarrantyCopy, warrantySummaryText } from "@/lib/account-warranties";
import { newsletterCopy } from "@/lib/newsletter-copy";
import { storefrontCopy, storefrontLanguage } from "@/lib/storefront-copy";
import { pageLanguage } from "@/lib/store-time-zone";
import { ENGLISH_CHECKOUT_LANGUAGE_DATA, type CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { getProductImageSrcSet, getProductImageUrl } from "@/lib/product-media";
import { productGalleryItems } from "@/components/product/lib/gallery-media";
import { publicSpecificationRows } from "@/components/product/lib/product-page-modules";
import { objectFieldViews } from "@/lib/object-fields";
import type { DeliveryFactOption } from "@/lib/delivery-facts";
import { deliveryDayText } from "@/lib/delivery-promise";
import { isVariantAvailable } from "@/lib/product-sellable-variants";
import { MAX_PRODUCT_OPTION_COMBINATIONS } from "@scalius/shared/product-options";
import { navigationFromCategoryTree, pruneNavigation, sourceNavigation } from "@/components/header/nav-tree";
import { phoneNavigation } from "@/components/header/phone-navigation";
import { hasSeveralMarkets, languageChoice, marketCountryOptions, returnPath, selectedMarketCountry } from "@/lib/market-selector";
import { MARKET_SELECTION_PATH, type MarketMatrix } from "@scalius/shared/markets";
import type { RequestTheme } from "@/lib/storefront-theme-context";
import {
  collectionShowsProducts,
  homepageCategoryTiles,
  homepageBrandHref,
  homepageCollectionsFallback,
  homepageMedia,
  homepagePickedProduct,
  homepageSourceProducts,
  type HomepageContent,
  type HomepageHeaderLead,
} from "@/lib/homepage-sections";

/** Three levels at most, store paths or https links only. */
function skinNavigation(items: readonly NavigationItem[] | undefined, depth = 1): NavigationItem[] {
  if (!items || depth > 3) return [];
  return items.flatMap((item) => {
    const url = item.href?.trim() ?? "";
    if (!item.title?.trim() || (url && !/^(?:\/(?!\/)|https:\/\/)/.test(url))) return [];
    const children = skinNavigation(item.subMenu, depth + 1);
    return [{ ...item, title: item.title.trim(), href: url || undefined, subMenu: children.length > 0 ? children : undefined }];
  });
}

/**
 * A menu as a skin gets it: the tree within `menuItems` (headings count: a
 * skin draws them too), cut top levels first like the store's own header
 * (`pruneNavigation`), so a header that
 * draws it on computers and again in its phone drawer always renders within
 * the render bounds, and every level stays reachable. A linked category's
 * photo is the item's image.
 */
function menuItems(items: readonly NavigationItem[]): StorefrontMenuItem[] {
  const convert = (list: readonly NavigationItem[]): StorefrontMenuItem[] => list.map((item) => ({
    title: item.title,
    url: item.href || "#",
    children: convert(item.subMenu ?? []),
    image: item.imageUrl ? storefrontImageOf({ url: item.imageUrl, alt: item.title }) : null,
  }));
  return convert(pruneNavigation(skinNavigation(items), STOREFRONT_COMPONENT_LIMITS.menuItems, { headings: true }));
}

/** The header's market facts (`StorefrontHeaderData.market`), from the layout read the page already has. */
export type StorefrontHeaderMarket = NonNullable<StorefrontHeaderData["market"]>;

export function headerMarket(input: {
  matrix: MarketMatrix | null | undefined;
  /** The page's presence (null at the root). */
  presence: string | null;
  /** The page market's currency, and the shop's (a market without its own sells in it). */
  currency: string;
  shopCurrency: string;
  language: string;
  /** The page's path (its query is left out: the header is shared by a listing's every filter). */
  pathname: string;
}): StorefrontHeaderMarket {
  const matrix = input.matrix ?? { markets: [] };
  const languages = languageChoice(matrix, input.presence, input.pathname);
  return {
    country: selectedMarketCountry(matrix, input.presence),
    currency: input.currency,
    language: input.language,
    selection: hasSeveralMarkets(matrix)
      ? {
        action: MARKET_SELECTION_PATH,
        returnTo: returnPath(input.presence, input.pathname),
        countries: marketCountryOptions(matrix, input.language, input.shopCurrency)
          .map((option) => ({ code: option.code, name: option.name, currency: option.currencyCode ?? input.shopCurrency })),
      }
      : null,
    languages: languages ? { action: MARKET_SELECTION_PATH, ...languages } : null,
  };
}

/** An image from the media library: its URL, renditions and size. */
export function storefrontImageOf(asset: { url: string; alt?: string | null; width?: number | null; height?: number | null } | null | undefined): StorefrontImage | null {
  // The store's own sections and its apps name one photo by one address.
  const url = resolveMediaUrl(asset?.url);
  if (!asset || !url) return null;
  const srcset = mediaImageSrcSet(url) || null;
  return {
    url: srcset ? mediaImageUrl(url, 1200) || url : url,
    srcset,
    width: asset.width ?? null,
    height: asset.height ?? null,
    alt: asset.alt?.trim() ?? "",
  };
}

/** A picture the merchant placed, with the photo's own point to keep in view: what the customizer's preview shows until he sets one. */
export function placedImageOf(asset: Parameters<typeof storefrontImageOf>[0]): StorefrontImage | null {
  const image = storefrontImageOf(asset);
  const focalPoint = image && mediaFocusOf(asset?.url);
  return focalPoint ? { ...image, focalPoint } : image;
}

/** A store logo as apps get it (header, footer and the render context): no alt text of its own is the store's name. */
export function storeLogo(theme: Pick<RequestTheme, "brand">, storeName: string | null, which: "logo" | "darkLogo" | "footerLogo" = "logo"): StorefrontImage | null {
  // `footerLogo` is the merchant's own footer logo or null: a footer skin falls back to `logo`
  // itself, so it can tell a dedicated footer logo from the header's.
  const logo = theme.brand[which];
  return storefrontImageOf(logo ? { ...logo, alt: logo.alt || storeName } : null);
}

/** A header's search scopes at most (a department select). */
const HEADER_SEARCH_SCOPES_MAX = 40;

export function headerData(input: {
  theme: RequestTheme;
  storeName: string | null;
  navigation: readonly NavigationItem[];
  categoryTree: { nodes: CategoryNavigationNode[] } | null | undefined;
  page?: StorefrontHeaderData["page"];
  market?: StorefrontHeaderMarket;
  /** Whether the store's tabs stand under it on this page (the theme's choice by default): without them the skin keeps its own cart and account. */
  tabBar?: boolean;
}): StorefrontHeaderData {
  const { resolved } = input.theme;
  const nodes = input.categoryTree?.nodes ?? [];
  const topBar = resolved.blocks.topBar;
  const settings = topBar.settings as { text?: unknown; link?: unknown; icon?: StorefrontIconValue };
  const themeIcon = (icon: StorefrontIconValue) => storefrontIconView(icon, (id) => storefrontImageOf(input.theme.skinMedia.get(id)));
  const text = topBar.variant !== "none" && typeof settings.text === "string" ? settings.text.trim() : "";
  // Search within a category: the top published categories (the tree holds published ones only).
  const searchScopes = nodes.filter((node) => node.parentId === null && node.slug)
    .slice(0, HEADER_SEARCH_SCOPES_MAX)
    .map((node) => ({ title: node.name, value: node.slug }));
  return {
    store: {
      name: input.storeName?.trim() || "Store",
      url: "/",
      logo: storeLogo(input.theme, input.storeName),
      darkLogo: storeLogo(input.theme, input.storeName, "darkLogo"),
      logoWidth: resolved.brand.logoWidth,
    },
    menu: menuItems(sourceNavigation(resolved.blocks.navigation.source, input.navigation, nodes)),
    categories: menuItems(navigationFromCategoryTree(nodes)),
    announcement: text ? { text, url: typeof settings.link === "string" && settings.link ? settings.link : null, icon: settings.icon ? themeIcon(settings.icon) : null } : null,
    cartIcon: storefrontNamedIcon(input.theme.theme.tokens.cartSign ?? "bag"),
    routes: storefrontThemeRoutes(),
    searchParam: "q",
    searchScopes,
    searchScopeParam: SEARCH_SCOPE_PARAM,
    ...(input.market ? { market: input.market } : {}),
    phoneNavigation: (({ menu, tabBar }) => ({ menu, tabBar: input.tabBar ?? tabBar }))(phoneNavigation(resolved.blocks)),
    ...(input.page !== undefined ? { page: input.page } : {}),
  };
}

/** No reads: a header sees only its own lead section's normalized settings and resolved media. */
export function headerPageData(lead: HomepageHeaderLead, extension: StorefrontExtension): NonNullable<StorefrontHeaderData["page"]> {
  if (!lead) return { lead };
  if (lead.kind === "core") {
    // The header sees its own app's skin of that section, never another app's.
    const key = lead.skin ? parsePluginSurfaceKey(lead.skin.app) : null;
    const skin = key?.pluginId === extension.pluginId ? extension.skins.find((entry) => entry.id === key.type) : undefined;
    return {
      lead: {
        kind: "core",
        type: lead.type,
        ...(skin && lead.skin ? { skin: { id: skin.id, settings: componentSectionSettings(skin.settings, lead.skin.values, new Map(), new Map()) } } : {}),
      },
    };
  }
  const { pluginId, type, instanceId } = lead;
  const schema = pluginId === extension.pluginId && extension.sections.includes(type)
    ? extension.sectionSettings[type]
    : undefined;
  const media = new Map(lead.media.flatMap((asset) => {
    const image = placedImageOf(asset);
    return image ? [[asset.id, image] as const] : [];
  }));
  return {
    lead: {
      kind: "app", pluginId, type, instanceId,
      ...(schema ? { settings: componentSectionSettings(schema, lead.values, media, new Map()) } : {}),
    },
  };
}

/** Each network by its profile hosts, in this order (a host matches itself or a subdomain). */
const SOCIAL_NETWORK_HOSTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["facebook", ["facebook.com", "fb.com", "fb.me"]],
  ["messenger", ["m.me", "messenger.com"]],
  ["instagram", ["instagram.com"]],
  ["threads", ["threads.net", "threads.com"]],
  ["youtube", ["youtube.com", "youtu.be"]],
  ["tiktok", ["tiktok.com"]],
  ["x", ["x.com"]],
  ["twitter", ["twitter.com"]],
  ["linkedin", ["linkedin.com"]],
  ["pinterest", ["pinterest.com", "pin.it"]],
  ["whatsapp", ["whatsapp.com", "wa.me"]],
  ["telegram", ["telegram.org", "telegram.me", "t.me"]],
];

/**
 * A profile's network, for a skin's own glyph: its host first, then a whole
 * word of its label (in the table's order), else the label as a slug, else
 * `link`. Never a word's letters: "Inbox" is not `x`.
 */
export function socialNetworkOf(url: string, label: string): string {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    host = "";
  }
  const byHost = SOCIAL_NETWORK_HOSTS.find(([, hosts]) => hosts.some((name) => host === name || host.endsWith(`.${name}`)));
  if (byHost) return byHost[0];
  const words = label.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const byWord = SOCIAL_NETWORK_HOSTS.find(([name]) => words.includes(name));
  if (byWord) return byWord[0];
  return words.join("-").replace(/[^a-z0-9-]+/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "") || "link";
}

export function footerData(input: {
  theme: RequestTheme;
  storeName: string | null;
  storePhone: string | null;
  menus: readonly FooterMenu[];
  policies: ReadonlyArray<{ title: string; path: string }>;
  business: StorefrontBusinessInfo | null | undefined;
  social: ReadonlyArray<SocialLink>;
}): StorefrontFooterData {
  const { resolved } = input.theme;
  const business = input.business ?? {};
  const { about } = resolved.blocks.footer.settings;
  const address = [business.addressLine1, business.addressLine2, business.city, business.postalCode]
    .map((part) => part?.trim()).filter(Boolean).join(", ");
  return {
    store: {
      name: input.storeName?.trim() || "Store",
      url: "/",
      logo: storeLogo(input.theme, input.storeName),
      darkLogo: storeLogo(input.theme, input.storeName, "darkLogo"),
      logoWidth: resolved.brand.logoWidth,
      footerLogo: storeLogo(input.theme, input.storeName, "footerLogo"),
      phone: input.storePhone?.trim() || null,
      email: business.email?.trim() || null,
      address: address || null,
      tagline: null,
      about: typeof about === "string" && about ? about : null,
      copyright: null,
      social: input.social.flatMap((link) => {
        if (!/^https:\/\//.test(link.url)) return [];
        const network = socialNetworkOf(link.url, link.label);
        const iconUrl = socialProfileIconUrl(link.iconUrl);
        // The store's own footer image: its rendition as drawn, named by the merchant's label.
        const icon = iconUrl ? { url: iconUrl, srcset: null, width: null, height: null, alt: link.label } : null;
        return [{ network, url: link.url, id: link.id, label: link.label, icon }];
      }),
    },
    menus: input.menus.map((menu) => ({ title: menu.title, items: menuItems(menu.links) })).filter((menu) => menu.items.length > 0),
    policies: input.policies.filter((policy) => policy.path.startsWith("/")).map((policy) => ({ title: policy.title, url: policy.path })),
    newsletter: true,
    routes: { ...storefrontThemeRoutes(), newsletter: "/newsletter" },
    year: new Date().getUTCFullYear(),
  };
}

/** How the page writes money: its market's currency and the store's symbol for it. */
export interface StorefrontPageMoney {
  currencyCode: string;
  currencySymbol: string;
}

/** Wire money (`{ amountMinor, currency }`) as apps get it: with the store's text (its symbol for the page's currency). */
function storefrontMoneyOf(money: CustomFieldMoney, page: StorefrontPageMoney): StorefrontMoney {
  const symbol = money.currency === page.currencyCode ? { symbol: page.currencySymbol } : {};
  return { amountMinor: money.amountMinor, currency: money.currency, formatted: formatMinorMoney(money, symbol) };
}

/** A page-currency amount as the API reads it (decimal major units) as protocol money. */
function pageAmount(amount: number, page: StorefrontPageMoney): StorefrontMoney {
  return storefrontMoneyOf({ amountMinor: toMinor(Math.max(0, amount), getDecimalPlaces(page.currencyCode)), currency: page.currencyCode }, page);
}

/** A product page's own path from its handle. */
const productPath = (slug: string) => `/products/${encodeURIComponent(slug)}`;

/**
 * A kit as a skin gets it (`StorefrontKit`), from the product read's: its
 * items in the page's language with their pictures, its price, compare-at
 * and saving in the page's currency, and its band.
 */
function storefrontKitOf(kit: ProductKit, page: StorefrontPageMoney): StorefrontKit {
  return {
    components: kit.components.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      title: item.productName,
      url: item.productSlug ? productPath(item.productSlug) : null,
      image: item.imageUrl ? storefrontImageOf({ url: item.imageUrl, alt: item.imageAlt || item.productName }) : null,
      options: item.options.map(({ name, value }) => ({ name, value })),
      quantity: item.quantity,
      delivery: item.delivery,
      price: pageAmount(item.price, page),
    })),
    componentCount: kit.componentCount,
    unavailableItems: kit.unavailableItems,
    price: pageAmount(kit.price, page),
    compareAt: pageAmount(kit.compareAtPrice, page),
    saving: pageAmount(kit.saving, page),
    savingPercent: Math.max(0, Math.trunc(kit.savingPercent)),
    availability: kit.availabilityBand,
  };
}

/** A placed offer as a skin gets it (`StorefrontPlacedOffer`): what it is, its price and band, and its contents when a kit. */
/**
 * A placed offer as a theme gets it. `available` judges its buy action as its
 * own page does: in stock, and payable here: one cash can't pay for is off on
 * a store that lists no way to pay but cash and holds no live gift card
 * (`cashUnpayableHere` "stopped", `cashUnpayableOff`); and one that must be
 * brought to the buyer where the store delivers nothing (`noDelivery`).
 */
function storefrontPlacedOfferOf(offer: ProductPlacedOffer, page: StorefrontPageMoney, { cashUnpayableOff = false, noDelivery = false }: { cashUnpayableOff?: boolean; noDelivery?: boolean }): StorefrontPlacedOffer {
  // A host page's offer is a summary: its kit's first items (its own page lists them all).
  const kit = offer.kit ? storefrontKitOf({ ...offer.kit, components: offer.kit.components.slice(0, STOREFRONT_PLACED_KIT_ITEMS_MAX) }, page) : null;
  return {
    productId: offer.productId,
    variantId: offer.variantId,
    title: offer.productName,
    url: productPath(offer.productSlug),
    sku: offer.sku.trim() || null,
    options: offer.options.map(({ name, value }) => ({ name, value })),
    image: offer.imageUrl ? storefrontImageOf({ url: offer.imageUrl, alt: offer.imageAlt || offer.productName }) : null,
    price: pageAmount(offer.price, page),
    compareAt: offer.compareAtPrice !== null && offer.compareAtPrice > offer.price ? pageAmount(offer.compareAtPrice, page) : null,
    available: offer.availabilityBand !== "out_of_stock" && !(cashUnpayableOff && offer.cashPayable === false) && !(noDelivery && offer.fulfillmentKind === "physical"),
    needsChoices: offer.requiresCustomization,
    availability: offer.availabilityBand,
    kit,
  };
}

/** A custom field value as apps get it: money (and lists of it) with the store's text; anything else as the API sent it. */
function fieldValue(value: unknown, page: StorefrontPageMoney): unknown {
  if (isCustomFieldMoney(value)) return storefrontMoneyOf(value, page);
  return Array.isArray(value) && value.length > 0 && value.every(isCustomFieldMoney) ? value.map((item) => storefrontMoneyOf(item, page)) : value;
}

/** A product as an app card gets it, from the core card model (same prices, photo and quick-add rules). */
export function productCardData(product: ProductCardProduct, model: ProductCardModel, page: StorefrontPageMoney): StorefrontProductCard {
  // The core card's price rule (priceLineClaim), so a skin's "-13%" matches the store's own.
  const claim = priceLineClaim({ current: product.discountedPrice, regular: product.price });
  // The size of the 480px rendition its URL names, from the stored photo's proportions: a theme tells a wide photo from a tall one.
  const aspect = product.imageAspect && product.imageAspect > 0 ? product.imageAspect : null;
  const image = model.image
    ? { url: model.image.src, srcset: model.image.srcset ?? null, width: aspect && 480, height: aspect && Math.round(480 / aspect), alt: model.image.alt }
    : null;
  const hover = model.hoverImage
    ? { url: getProductImageUrl(model.hoverImage.url, 480), srcset: getProductImageSrcSet(model.hoverImage.url) ?? null, width: null, height: null, alt: "" }
    : null;
  const facts = [...model.facts.keySpecRows.map((spec) => `${spec.label}: ${specificationText(spec)}`), ...(model.facts.packSize ? [model.facts.packSize] : []), ...(model.condition ? [model.condition] : [])];
  // The facts beside the key specs, typed, in the core card's words.
  const delivery = model.facts.delivery;
  const words = delivery ? storefrontCopy(storefrontLanguage(pageLanguage())).card : null;
  const cardFacts: NonNullable<StorefrontProductCard["cardFacts"]> = [
    ...(model.facts.packSize ? [{ kind: "pack_size" as const, text: model.facts.packSize }] : []),
    ...(model.condition ? [{ kind: "condition" as const, text: model.condition }] : []),
    ...(delivery && words ? [{ kind: "delivery" as const, text: delivery.free ? words.freeDelivery : words.deliveryFrom(delivery.fee) }] : []),
  ];
  const card: StorefrontProductCard = {
    id: product.id,
    title: product.name,
    url: model.href,
    price: { ...pageAmount(product.discountedPrice, page), formatted: model.price.current },
    compareAt: claim.compareAt !== null && model.price.regular !== null ? { ...pageAmount(claim.compareAt, page), formatted: model.price.regular } : null,
    priceVaries: model.price.from,
    percentOff: claim.percentOff,
    image,
    hoverImage: hover,
    soldOut: model.soldOut,
    rating: model.facts.rating,
    quickAdd: model.quickAddEligible,
    needsOptions: model.needsOptions,
    // Canonical data, as the API sends it (the card's facts lines are what it shows).
    keySpecs: model.facts.keySpecRows.map(({ key, label, value, unit }) => ({ key, label, value, unit })),
    cardFacts,
    swatches: model.facts.swatches.items.length > 0
      ? { values: model.facts.swatches.items.map(({ label, colour }) => ({ label, swatch: colour })), more: model.facts.swatches.more }
      : null,
    fields: Object.fromEntries(Object.entries(product.fields ?? {}).map(([key, value]) => [key, fieldValue(value, page)])) as StorefrontProductCard["fields"],
  };
  // The facts as one text list, which the types no longer name: a released bundle is handed what it was handed.
  return { ...card, facts } as StorefrontProductCard;
}

type SectionObjects = NonNullable<Extract<StorefrontRenderJob, { kind: "section" }>["objects"]>;

/** A section's public object records as its component gets them: money fields with the store's text. */
export function sectionObjectsOf(objects: SectionObjects, page: StorefrontPageMoney): SectionObjects {
  return Object.fromEntries(Object.entries(objects).map(([type, { fields, records }]) => [type, {
    fields,
    records: records.map((record) => ({
      ...record,
      data: Object.fromEntries(Object.entries(record.data).map(([key, value]) => [key,
        fields[key] === "money" || fields[key] === "list.money" ? fieldValue(value, page) : value])),
    })),
  }]));
}

/** A component section's settings, from the section data the page read for it. */
export function componentSectionSettings(
  schema: PluginSettingsSchema,
  values: unknown,
  media: ReadonlyMap<string, StorefrontImage>,
  products: ReadonlyMap<string, StorefrontProductCard[]>,
): StorefrontResolvedSettings {
  return resolveStorefrontSettings(schema, values, {
    image: (id) => media.get(id) ?? null,
    products: (source) => products.get(source) ?? [],
  });
}

// ── Skins of the product page, listings and core sections ────────────────
//
// The projections a skin gets are built from exactly what the core renderer
// draws from: the page's batch data, the same card model and price engine.

/** Cards for a list of products, through the core card model (market prices, photo renditions, quick-add rules). */
export function productCardsOf(
  products: readonly ProductCardProduct[],
  options: { currencySymbol: string; currencyCode: string; ratings: boolean },
): StorefrontProductCard[] {
  return products.map((product) => productCardData(product, productCardModel(product, options), options));
}

/** A resource's storefront-visible custom fields by `<namespace>.<key>` (money with the store's text). */
export function storefrontFieldValues(fields: readonly StorefrontCustomField[] | null | undefined, page: StorefrontPageMoney): StorefrontFieldValues {
  const values: StorefrontFieldValues = {};
  for (const field of fields ?? []) {
    const money = field.type === "money" || field.type === "list.money";
    values[`${field.namespace}.${field.key}`] = money ? fieldValue(field.value, page) : field.value;
  }
  return values;
}

const BAND_ORDER: readonly BuyerAvailabilityBand[] = ["in_stock", "untracked", "low_stock"];
const PRODUCT_PAGE_MEDIA_MAX = 20;
// Every SKU the catalog allows, so a skin's SKU controls can cover each one.
const PRODUCT_PAGE_VARIANTS_MAX = MAX_PRODUCT_OPTION_COMBINATIONS;

/** The product page's projection (`StorefrontProductPage`): what a product_main skin and product blocks get. */
export function productPageData(input: {
  product: Product;
  media: readonly ProductMedia[];
  /** The buyer's SKUs (`resolveBuyerVariants`), sold-out ones included. */
  variants: readonly ProductVariant[];
  options: readonly ProductOptionDefinition[];
  url: string;
  breadcrumbs: StorefrontLink[];
  /** The price the buy form opens on: current, regular (discounted when higher) and whether options price differently. */
  price: { current: number; regular: number; from: boolean };
  /** One SKU's buyer price (the page's price engine). */
  variantPrice: (variant: ProductVariant) => number;
  page: StorefrontPageMoney;
  /** No way to pay for an offer cash can't pay for here (`cashUnpayableHere` "stopped"): such an offer is off. Default false. */
  cashUnpayableOff?: boolean;
  /** The store brings nothing to this page's buyers: a physical offer is off. Default false. */
  noDelivery?: boolean;
  /** The page's checkout-language copy: the warranty row's words (English without it). */
  warrantyCopy?: Partial<CheckoutLanguageData>;
  /** The buy form's buyer inputs (`productBuyerInputFields`: the product's, then the apps' line inputs); the product's own without it. */
  buyerInputs?: readonly ProductCustomizationField[];
  /** The page's delivery options (`DeliveryFact.options`); none when nothing is delivered. */
  delivery?: readonly DeliveryFactOption[];
}): StorefrontProductPage {
  const { product, page } = input;
  // Each SKU's effective warranty, as the buy form's warranty row reads it
  // (sku-warranties.ts): each policy once, the SKUs naming theirs by id.
  const perSku = skuWarranties(product, input.variants);
  const warrantyWords = pickWarrantyCopy(input.warrantyCopy, ENGLISH_CHECKOUT_LANGUAGE_DATA);
  const warranties = [...perSku.byId].map(([id, view]): StorefrontWarranty => ({
    id,
    name: view.name,
    provider: view.provider,
    // A lifetime warranty is `{ value: 0, unit: "lifetime" }` (the protocol's value is a number; a theme shows `summary` for a unit it does not know).
    duration: { value: view.duration.value ?? 0, unit: view.duration.unit },
    replacementDays: view.replacementDays,
    terms: view.terms,
    summary: warrantySummaryText(warrantyTerms(view), warrantyWords),
  }));
  const amount = (value: number): StorefrontMoney => pageAmount(value, page);
  const compare = (current: number, regular: number) => {
    const { compareAt } = priceLineClaim({ current, regular });
    return compareAt === null ? null : amount(compareAt);
  };
  // The gallery's items in its order: a photo, or a video's poster with its file (a video without a poster is left out).
  const media = productGalleryItems(product, input.media).flatMap((item): StorefrontProductMedia[] => {
    const url = item.kind === "video" ? item.posterUrl : item.url;
    const source = input.media.find((each) => each.id === item.id);
    const image = url ? storefrontImageOf({ url, alt: item.altText, width: source?.width ?? null, height: source?.height ?? null }) : null;
    if (!image) return [];
    return [{ ...image, kind: item.kind, video: item.kind === "video" ? { url: item.url, durationMs: source?.durationMs ?? null } : null }];
  }).slice(0, PRODUCT_PAGE_MEDIA_MAX);
  const bands = input.variants.map((variant) => variant.availabilityBand ?? resolveBuyerAvailabilityBand(variant));
  const availability = BAND_ORDER.find((band) => bands.includes(band)) ?? "out_of_stock";
  const summary = product.reviews?.summary;
  const brand = product.brand?.name?.trim();
  const emi = product.emi;
  // A product without options sells one SKU: its code is the product's.
  const only = input.options.length === 0 && input.variants.length === 1 ? input.variants[0] : undefined;
  const projection = {
    product: {
      id: product.id,
      title: product.name,
      url: input.url,
      brand: brand && product.brand ? { title: brand, url: `/brands/${encodeURIComponent(product.brand.slug)}` } : null,
      descriptionHtml: product.description ? sanitizeHtml(product.description) : "",
      media,
      price: amount(input.price.current),
      compareAt: compare(input.price.current, input.price.regular),
      priceVaries: input.price.from,
      sku: only?.sku?.trim() || null,
      installments: emi && emi.monthlyMinor > 0 && emi.months > 0
        ? { provider: emi.provider, months: emi.months, monthly: storefrontMoneyOf({ amountMinor: emi.monthlyMinor, currency: page.currencyCode }, page) }
        : null,
      availability,
      rating: summary && summary.count > 0 ? { average: summary.average, count: summary.count } : null,
      options: input.options.map((option) => ({
        name: option.name,
        values: option.values.map((value) => ({
          label: value.value,
          swatch: value.swatch?.color ?? null,
          swatchImage: value.swatch?.imageUrl ? storefrontImageOf({ url: value.swatch.imageUrl, alt: value.value }) : null,
        })),
      })),
      variants: input.variants.slice(0, PRODUCT_PAGE_VARIANTS_MAX).map((variant) => {
        const price = input.variantPrice(variant);
        const image = variant.imageUrl ? storefrontImageOf({ url: variant.imageUrl, alt: product.name }) : null;
        return {
          id: variant.id,
          sku: variant.sku?.trim() || null,
          title: variant.selectedOptions.map((option) => option.value).join(" / ") || product.name,
          options: input.options.map((option) => variant.selectedOptions.find((each) => each.optionDefinitionId === option.id)?.value ?? ""),
          price: amount(price),
          // The SKU's own price and regular price.
          compareAt: compare(price, variant.price ?? product.price),
          quantityPrices: (variant.quantityPrices ?? []).map((step) => ({ minQuantity: step.minQuantity, price: amount(step.price) })),
          available: isVariantAvailable(variant),
          image,
          warrantyId: perSku.byVariant[variant.id] ?? null,
          // The SKU's storefront-visible custom fields (an app's own per-SKU flag), from the product read already made.
          fields: storefrontFieldValues(variant.customFields, page),
          kit: variant.kit ? storefrontKitOf(variant.kit, page) : null,
        };
      }),
      placedOffers: (product.placedOffers ?? []).map((offer) => storefrontPlacedOfferOf(offer, page, input)),
      delivery: (input.delivery ?? []).map(({ id, name, price, promise }) => ({
        id, name, price, arrives: promise && { ...promise, text: deliveryDayText(promise, false) },
      })),
      warranties,
      fields: storefrontFieldValues(product.customFields, page),
      breadcrumbs: input.breadcrumbs,
      buyerInputs: (input.buyerInputs ?? product.customization?.fields ?? []).map((field) => ({
        key: field.key,
        type: field.type,
        label: field.label,
        required: field.required,
        maxLength: field.maxLength,
        options: field.options.map((option) => ({ value: option.value, label: option.label })),
      })),
      // The specification table's rows (its filter and order), unformatted.
      specifications: publicSpecificationRows(product.attributes ?? []).map((row) => ({
        key: row.slug,
        group: row.group,
        label: row.name,
        value: row.value,
        unit: row.unit,
        keySpec: row.keySpec,
      })),
    },
  } satisfies StorefrontProductPage as StorefrontProductPage;
  // The details tabs the store's description module draws, as data a skin builds one tab set from:
  // sanitized when a skin or an app first reads them (its job's JSON), never on a page only core draws,
  // whose description module sanitizes them itself.
  const tabs = product.additionalInfo ?? [];
  Object.defineProperty(projection.product, "tabs", {
    enumerable: true,
    configurable: true,
    get() {
      const value = tabs.flatMap((tab) => (tab.title.trim() && tab.content ? [{ title: tab.title.trim(), html: sanitizeHtml(tab.content) }] : []));
      Object.defineProperty(projection.product, "tabs", { value, enumerable: true, configurable: true, writable: true });
      return value;
    },
  });
  return projection;
}

/** A listing page's projection (`StorefrontListingPage`): what a listing_main skin gets. */
export function listingPageData(input: {
  kind: StorefrontListingPage["kind"];
  title: string;
  descriptionHtml: string | null;
  image: StorefrontImage | null;
  cards: StorefrontProductCard[];
  pagination: { page: number; totalPages: number; total: number; totalIsCapped?: boolean };
  breadcrumbs: ReadonlyArray<{ label: string; href: string }>;
  fields: StorefrontFieldValues;
  /** A category's published children (the category read's `children`). */
  children?: ReadonlyArray<{ name: string; slug: string; canonicalPath?: string | null; imageUrl?: string | null }>;
  /** Where the `filters` embed draws the filters (a drawer sits as a sidebar); null when it draws none. */
  filtersPlacement?: "sidebar" | "bar" | null;
}): StorefrontListingPage {
  return {
    kind: input.kind,
    title: input.title,
    descriptionHtml: input.descriptionHtml ? sanitizeHtml(input.descriptionHtml) : null,
    image: input.image,
    cards: input.cards,
    total: input.pagination.total,
    totalIsCapped: input.pagination.totalIsCapped === true,
    page: input.pagination.page,
    pageCount: input.pagination.totalPages,
    breadcrumbs: input.breadcrumbs.map((crumb) => ({ title: crumb.label, url: crumb.href })),
    fields: input.fields,
    children: (input.children ?? []).map((child) => ({
      title: child.name,
      url: child.canonicalPath?.startsWith("/") ? child.canonicalPath : `/categories/${encodeURIComponent(child.slug)}`,
      image: child.imageUrl ? storefrontImageOf({ url: child.imageUrl, alt: child.name }) : null,
    })),
    ...(input.filtersPlacement ? { filters: { placement: input.filtersPlacement } } : {}),
  };
}

/** The section with the store's own words where the merchant left its title blank, as core draws it ("Shop by category"). */
function sectionNamed<Section extends StorefrontSection>(section: Section, language: HomepageContent["language"] = "en"): Section {
  const copy = storefrontCopy(language).home;
  const named = section.type === "category_tiles" ? { title: section.settings.title.trim() || copy.shopByCategory }
    : section.type === "brand_wall" ? { title: section.settings.title.trim() || copy.shopByBrand }
      : section.type === "faq" ? { heading: section.settings.heading.trim() || copy.questions }
        : section.type === "newsletter" ? { heading: section.settings.heading.trim() || newsletterCopy(language).heading }
          : null;
  return named ? { ...section, settings: { ...section.settings, ...named } } as Section : section;
}

/**
 * A core section's projection (`StorefrontSectionSkinData`): its settings
 * with references resolved from the page's section data by the fixed rules
 * (`coreSectionSkinSettings`), each product source to as many cards as
 * the core section shows.
 */
export function coreSectionSkinData<Type extends StorefrontSkinnableSection>(
  section: StorefrontSectionOf<Type>,
  content: HomepageContent,
  money: { currencySymbol: string; currencyCode: string; ratings: boolean },
  aboveFold = false,
  /** The shop's icon for each thing it says of itself (`blocks.facts`). */
  factIcon: (kind: StorefrontFactKind) => StorefrontIcon | null = (kind) => storefrontNamedIcon(STOREFRONT_FACT_ICONS[kind]),
): StorefrontSectionSkinData<StorefrontSectionSkinSettings[Type]> {
  const shown = storefrontVisibleSection(section);
  const visible: StorefrontSection = shown;
  const cards = (products: readonly unknown[]) => productCardsOf(products as ProductCardProduct[], money);
  const limits = new Map(homeSectionProductLists(shown).map((list) => [storefrontProductSourceKey(list.source), list.limit]));
  const settings = coreSectionSkinSettings<Type>(sectionNamed(shown, content.language), {
    image: (id) => placedImageOf(homepageMedia(content, id)),
    icon: (value) => storefrontIconView(value, (id) => storefrontImageOf(homepageMedia(content, id))),
    products: (source) => {
      const found = homepageSourceProducts(source, limits.get(storefrontProductSourceKey(source)) ?? HOME_PRODUCT_LIST_LIMIT, content);
      // Only the newest products, as nothing is sold: the skin would draw them under the section's own title. Without them core draws the section, renamed.
      const list = found?.nothingSold ? null : found;
      return { title: list?.title ?? "", url: list?.href ?? null, cards: list ? cards(list.products) : [] };
    },
    tiles: (kind, ids) => kind === "category" ? homepageCategoryTiles(ids, content).map((category): StorefrontTile => ({
      id: category.id,
      title: category.name,
      url: category.canonicalPath || `/categories/${encodeURIComponent(category.slug)}`,
      image: category.imageUrl ? storefrontImageOf({ url: category.imageUrl, alt: category.name }) : null,
      cards: [],
    })) : ids.flatMap((id): StorefrontTile[] => {
      const collection = content.collections.get(id);
      return collection && collectionShowsProducts(collection) ? [{
        id,
        title: collection.name,
        url: collection.canonicalPath || `/collections/${encodeURIComponent(collection.id)}`,
        image: null,
        cards: cards(collection.products ?? []),
      }] : [];
    }),
    promotion: (id) => {
      const endsAt = content.promotionEnds.get(id);
      return endsAt && Date.parse(endsAt) > Date.now() ? { endsAt } : null;
    },
    deliveryFacts: () => content.deliveryFacts.map((fact) => ({ title: fact.title, detail: fact.detail, icon: factIcon(fact.kind) })),
    product: (productId) => {
      const product = homepagePickedProduct(content, productId);
      return product ? cards([product])[0] ?? null : null;
    },
    objectField: (qualifiedKey) => {
      const object = content.resourceFields?.find((field) => field.type === "object_reference"
        && `${field.namespace}.${field.key}` === qualifiedKey)?.object;
      return objectFieldViews(object?.fields ?? [], {
        ...money, media: content.media, language: content.language ?? "en",
      });
    },
  });
  return {
    type: visible.type,
    // The projection's own version: core may change its section's version without changing what skins get.
    version: STOREFRONT_SECTION_SKIN_PROJECTIONS[visible.type as StorefrontSkinnableSection],
    settings,
    tiles: visible.type === "brand_wall"
      ? content.brands.map((brand) => ({
        id: brand.id,
        title: brand.name,
        url: homepageBrandHref(brand),
        image: brand.logo ? storefrontImageOf({ ...brand.logo, alt: brand.logo.alt || brand.name }) : null,
        cards: [],
      }))
      : [],
    cards: visible.type === "collections" ? cards(homepageCollectionsFallback(visible, content))
      : visible.type === "hero" && visible.settings.slides.length === 0 ? cards((content.lists.get("newest")?.products ?? []).slice(0, HOME_OPENING_PRODUCTS)) : [],
    aboveFold,
  };
}
