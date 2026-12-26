import type { ProductVariant, ShippingMethod, SocialLink } from "@/lib/api/types";
import { productFulfilment, splitDeliveryRates } from "@/lib/delivery-facts";
import { serializeJsonForInlineScript } from "@/lib/safe-json";
import { barcodeGtin } from "@scalius/shared/barcode-identity";
import { htmlToPlainText } from "@scalius/shared/html-sanitize";

export interface StorefrontBusinessInfo {
  companyName?: string | null;
  legalName?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  stateRegion?: string | null;
  postalCode?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
  taxId?: string | null;
  /** The store's social profiles (Settings -> Store): the only social source. */
  socialLinks?: SocialLink[] | null;
}

export interface StorefrontSocialLink {
  url?: string | null;
}

type StorefrontReturnPolicyCategory =
  | "finite"
  | "finite_window"
  | "finite_return_window"
  | "unlimited"
  | "unlimited_window"
  | "no_returns"
  | "no_return"
  | "not_permitted"
  | string
  | null
  | undefined;

export interface StorefrontReturnPolicySettings {
  enabled?: boolean | null;
  category?: StorefrontReturnPolicyCategory;
  returnPolicyCategory?: StorefrontReturnPolicyCategory;
  returnWindowDays?: number | string | null;
  merchantReturnDays?: number | string | null;
  returnFees?: string | null;
  returnMethod?: string | null;
  policyUrl?: string | null;
  merchantReturnLink?: string | null;
  country?: string | string[] | null;
  applicableCountry?: string | string[] | null;
  returnPolicyCountry?: string | string[] | null;
}

export interface MerchantReturnPolicyJsonLd {
  "@type": "MerchantReturnPolicy";
  applicableCountry?: string | string[];
  returnPolicyCountry?: string | string[];
  returnPolicyCategory?: string;
  merchantReturnDays?: number;
  merchantReturnLink?: string;
  returnFees?: string;
  returnMethod?: string | string[];
}

export type VariantBarcodeType = "ean13" | "upc" | "isbn" | "gtin" | "custom" | string | null | undefined;

const MERCHANT_RETURN_POLICY_CATEGORIES = {
  finite: "https://schema.org/MerchantReturnFiniteReturnWindow",
  noReturns: "https://schema.org/MerchantReturnNotPermitted",
  unlimited: "https://schema.org/MerchantReturnUnlimitedWindow",
} as const;

const MERCHANT_RETURN_FEES = {
  free: "https://schema.org/FreeReturn",
  customerResponsibility:
    "https://schema.org/ReturnFeesCustomerResponsibility",
} as const;

const MERCHANT_RETURN_METHODS = {
  mail: "https://schema.org/ReturnByMail",
  inStore: "https://schema.org/ReturnInStore",
} as const;

type NormalizedMerchantReturnPolicyCategory =
  keyof typeof MERCHANT_RETURN_POLICY_CATEGORIES;

function cleanString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function toHttpUrl(value: string | null | undefined): string | null {
  const trimmed = cleanString(value);
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

export function normalizeSchemaCountryCode(value: string | null | undefined): string | null {
  const normalized = cleanString(value)?.toLowerCase();
  if (!normalized) return null;
  if (normalized === "bd" || normalized === "bangladesh") return "BD";
  return cleanString(value);
}

function normalizeReturnPolicyCountryCode(
  value: string | null | undefined,
): string | null {
  const trimmed = cleanString(value);
  if (!trimmed) return null;

  const normalized = normalizeSchemaCountryCode(trimmed)?.toUpperCase() ?? "";
  return /^[A-Z]{2}$/.test(normalized) ? normalized : null;
}

function normalizeReturnPolicyCountries(
  value: string | string[] | null | undefined,
  fallback?: string | null,
): string | string[] | null {
  const candidates = Array.isArray(value) ? value : [value];
  const countries = new Set<string>();

  for (const candidate of candidates) {
    const country = normalizeReturnPolicyCountryCode(candidate);
    if (country) countries.add(country);
  }

  if (countries.size === 0) {
    const fallbackCountry = normalizeReturnPolicyCountryCode(fallback);
    if (fallbackCountry) countries.add(fallbackCountry);
  }

  const normalizedCountries = [...countries].slice(0, 50);
  if (normalizedCountries.length === 0) return null;
  return normalizedCountries.length === 1
    ? normalizedCountries[0]
    : normalizedCountries;
}

function normalizePositiveInteger(value: number | string | null | undefined): number | null {
  const normalizedValue =
    typeof value === "string" ? Number(cleanString(value)) : value;
  return Number.isInteger(normalizedValue) && Number(normalizedValue) > 0
    ? Number(normalizedValue)
    : null;
}

function normalizeMerchantReturnPolicyCategory(
  value: StorefrontReturnPolicyCategory,
): { key: NormalizedMerchantReturnPolicyCategory; url: string } | null {
  const normalized = cleanString(value)?.toLowerCase();
  if (!normalized) return null;

  const token = normalized
    .replace(/^https:\/\/schema\.org\//, "")
    .replace(/[\s-]+/g, "_");

  switch (token) {
    case "finite":
    case "finite_window":
    case "finite_return_window":
    case "limited":
    case "limited_window":
    case "merchantreturnfinitereturnwindow":
      return {
        key: "finite",
        url: MERCHANT_RETURN_POLICY_CATEGORIES.finite,
      };
    case "no_returns":
    case "no_return":
    case "not_permitted":
    case "not_allowed":
    case "none":
    case "merchantreturnnotpermitted":
      return {
        key: "noReturns",
        url: MERCHANT_RETURN_POLICY_CATEGORIES.noReturns,
      };
    case "unlimited":
    case "unlimited_window":
    case "unlimited_returns":
    case "merchantreturnunlimitedwindow":
      return {
        key: "unlimited",
        url: MERCHANT_RETURN_POLICY_CATEGORIES.unlimited,
      };
    default:
      return null;
  }
}

function normalizeMerchantReturnFees(value: string | null | undefined): string | null {
  const token = cleanString(value)?.toLowerCase().replace(/[\s-]+/g, "_");
  switch (token) {
    case "free":
    case "free_return":
    case "freereturn":
      return MERCHANT_RETURN_FEES.free;
    case "customer_responsibility":
    case "buyer_pays":
    case "returnfeescustomerresponsibility":
      return MERCHANT_RETURN_FEES.customerResponsibility;
    default:
      return null;
  }
}

function normalizeMerchantReturnMethod(
  value: string | null | undefined,
): string | string[] | null {
  const token = cleanString(value)?.toLowerCase().replace(/[\s-]+/g, "_");
  switch (token) {
    case "mail":
    case "return_by_mail":
    case "returnbymail":
      return MERCHANT_RETURN_METHODS.mail;
    case "in_store":
    case "store":
    case "return_in_store":
    case "returninstore":
      return MERCHANT_RETURN_METHODS.inStore;
    case "both":
    case "mail_and_in_store":
      return [MERCHANT_RETURN_METHODS.mail, MERCHANT_RETURN_METHODS.inStore];
    default:
      return null;
  }
}

function resolveMerchantReturnLink(
  value: string | null | undefined,
  storefrontUrl: string | null | undefined,
): string | null {
  const trimmed = cleanString(value);
  if (!trimmed) return null;

  const absoluteUrl = toHttpUrl(trimmed);
  if (absoluteUrl) return absoluteUrl;

  const baseUrl = toHttpUrl(storefrontUrl);
  if (!baseUrl) return null;
  if (trimmed.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null;
  }

  try {
    const base = new URL(baseUrl);
    const parsed = new URL(trimmed, `${base.toString().replace(/\/$/, "")}/`);
    return parsed.origin === base.origin &&
      (parsed.protocol === "http:" || parsed.protocol === "https:")
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function buildPostalAddress(business: StorefrontBusinessInfo | null | undefined) {
  if (!business) return null;

  const streetParts = [business.addressLine1, business.addressLine2]
    .map(cleanString)
    .filter((part): part is string => Boolean(part));
  const addressLocality = cleanString(business.city);
  const addressRegion = cleanString(business.stateRegion);
  const postalCode = cleanString(business.postalCode);
  const addressCountry = normalizeSchemaCountryCode(business.country);

  if (streetParts.length === 0 && !addressLocality && !addressRegion && !postalCode) {
    return null;
  }

  return {
    "@type": "PostalAddress",
    ...(streetParts.length > 0 ? { streetAddress: streetParts.join(", ") } : {}),
    ...(addressLocality ? { addressLocality } : {}),
    ...(addressRegion ? { addressRegion } : {}),
    ...(postalCode ? { postalCode } : {}),
    ...(addressCountry ? { addressCountry } : {}),
  };
}

export function buildOnlineStoreJsonLd({
  storefrontUrl,
  logoUrl,
  business,
  social,
  returnPolicy,
}: {
  storefrontUrl: string | null;
  logoUrl: string | null;
  business?: StorefrontBusinessInfo | null;
  social?: StorefrontSocialLink[] | null;
  returnPolicy?: MerchantReturnPolicyJsonLd | null;
}) {
  const companyName = cleanString(business?.companyName);
  const legalName = cleanString(business?.legalName);
  const schemaName = companyName || legalName;
  if (!storefrontUrl || !logoUrl || !schemaName) return null;

  const telephone = cleanString(business?.phone);
  const email = cleanString(business?.email);
  const taxID = cleanString(business?.taxId);
  const address = buildPostalAddress(business);
  const areaServed = normalizeSchemaCountryCode(business?.country);
  const sameAs = (social ?? [])
    .map((item) => toHttpUrl(item.url))
    .filter((url): url is string => Boolean(url));

  return {
    "@context": "https://schema.org",
    "@type": "OnlineStore",
    "@id": `${storefrontUrl}/#store`,
    name: schemaName,
    url: storefrontUrl,
    logo: { "@type": "ImageObject", url: logoUrl },
    ...(legalName ? { legalName } : {}),
    ...(address ? { address } : {}),
    ...(telephone ? { telephone } : {}),
    ...(email ? { email } : {}),
    ...(taxID ? { taxID } : {}),
    ...(returnPolicy ? { hasMerchantReturnPolicy: returnPolicy } : {}),
    ...(telephone || email
      ? {
          contactPoint: {
            "@type": "ContactPoint",
            contactType: "customer service",
            ...(telephone ? { telephone } : {}),
            ...(email ? { email } : {}),
            ...(areaServed ? { areaServed } : {}),
          },
        }
      : {}),
    ...(sameAs.length > 0 ? { sameAs } : {}),
  };
}

/** The most countries Google reads in one return policy. */
const MAX_POLICY_COUNTRIES = 50;

export function buildMerchantReturnPolicyJsonLd({
  settings: saved,
  storefrontUrl,
  fallbackCountry,
  soldTo = [],
}: {
  settings?: StorefrontReturnPolicySettings | null;
  storefrontUrl?: string | null;
  fallbackCountry?: string | null;
  /** The countries the page's market sells to. */
  soldTo?: readonly string[];
}): MerchantReturnPolicyJsonLd | null {
  if (!saved || saved.enabled !== true) return null;
  // The settings page asks for no country, so the saved one is the launch market's unless an app or agent wrote it:
  // one the page's market does not sell to gives way to the countries it does.
  const settings = soldTo.length === 0 || (typeof saved.country === "string" && soldTo.includes(saved.country))
    ? saved
    : { ...saved, country: soldTo.slice(0, MAX_POLICY_COUNTRIES) };

  const merchantReturnLink = resolveMerchantReturnLink(
    settings.policyUrl ?? settings.merchantReturnLink,
    storefrontUrl,
  );
  const policy: MerchantReturnPolicyJsonLd = {
    "@type": "MerchantReturnPolicy",
    ...(merchantReturnLink ? { merchantReturnLink } : {}),
  };
  const category = normalizeMerchantReturnPolicyCategory(
    settings.category ?? settings.returnPolicyCategory,
  );
  if (!category) return merchantReturnLink ? policy : null;

  const applicableCountry = normalizeReturnPolicyCountries(
    settings.applicableCountry ?? settings.country,
    fallbackCountry,
  );
  if (!applicableCountry) return merchantReturnLink ? policy : null;

  if (category.key === "finite") {
    const merchantReturnDays = normalizePositiveInteger(
      settings.returnWindowDays ?? settings.merchantReturnDays,
    );
    if (!merchantReturnDays) return merchantReturnLink ? policy : null;
    policy.merchantReturnDays = merchantReturnDays;
  }

  policy.applicableCountry = applicableCountry;
  policy.returnPolicyCategory = category.url;

  if (category.key !== "noReturns") {
    const returnFees = normalizeMerchantReturnFees(settings.returnFees);
    const returnMethod = normalizeMerchantReturnMethod(settings.returnMethod);
    if (returnFees) policy.returnFees = returnFees;
    if (returnMethod) policy.returnMethod = returnMethod;
  }

  const returnPolicyCountry = normalizeReturnPolicyCountries(
    settings.returnPolicyCountry,
  );
  if (returnPolicyCountry) policy.returnPolicyCountry = returnPolicyCountry;

  return policy;
}

/**
 * One `shippingDestination` per country the page's market sells to and a
 * shipping zone serves (MARKETS-DESIGN step 3b). An OfferShippingDetails
 * claims a rate for the whole country, so it is emitted only when that is
 * true for every buyer there: a free-delivery product (one zero rate), or
 * delivery rates whose zone serves every address of the country. A country
 * with zone-priced parts, and local pickup, get nothing rather than a rate
 * that does not apply to every address.
 */
export function buildOfferShippingDetails({
  shippingMethods,
  currencyCode,
  freeDelivery,
  countries,
}: {
  shippingMethods: ShippingMethod[] | null | undefined;
  currencyCode: string;
  freeDelivery: boolean;
  /** The countries the page's market sells to (`presenceMarketCountries`). */
  countries: readonly string[];
}) {
  const detail = (country: string, value: number, name?: string | null) => ({
    "@type": "OfferShippingDetails",
    ...(cleanString(name) ? { name: cleanString(name) } : {}),
    shippingDestination: {
      "@type": "DefinedRegion",
      addressCountry: country,
    },
    shippingRate: {
      "@type": "MonetaryAmount",
      value: value.toFixed(2),
      currency: currencyCode,
    },
  });
  return [...new Set(countries)].flatMap((country) => {
    const { delivery, zoned } = splitDeliveryRates(shippingMethods, [country]);
    if (delivery.length === 0 || (zoned && !freeDelivery)) return [];
    return freeDelivery
      ? [detail(country, 0)]
      : delivery
          .filter((method) => !method.rateSource || method.rateSource === "flat")
          .map((method) => detail(country, method.fee, method.name));
  });
}

/**
 * An Offer carries shippingDetails only for physical goods: never for a
 * service, a digital item or a gift card (Wave A §15 Q12). A SKU without a
 * known kind is physical.
 */
export function physicalOfferShippingDetails<T>(
  shippingDetails: T[],
  product: { isGiftCard?: boolean | null },
  offerVariants: ReadonlyArray<Pick<ProductVariant, "fulfillmentKind">>,
): T[] {
  return productFulfilment(product, offerVariants) === "physical" ? shippingDetails : [];
}

function gtinPropertyForBarcodeType(type: VariantBarcodeType): string | null {
  switch (type) {
    case "ean13":
      return "gtin13";
    case "upc":
      return "gtin12";
    // An ISBN-13 is a GTIN-13; Google takes `isbn` only on a `Book`.
    case "isbn":
      return "gtin13";
    case "gtin":
      return "gtin";
    default:
      return null;
  }
}

export function gtinJsonLdForVariant(
  barcode: string | null | undefined,
  barcodeType: VariantBarcodeType,
): Record<string, string> {
  const value = barcodeGtin(barcode, barcodeType);
  const property = gtinPropertyForBarcodeType(barcodeType);
  return value && property ? { [property]: value } : {};
}

/** The product page's Product/ProductGroup script never exceeds this. */
export const PRODUCT_JSON_LD_MAX_BYTES = 20 * 1024;
/** Plain-text description kept in Product JSON-LD (an excerpt, never per variant). */
export const PRODUCT_JSON_LD_DESCRIPTION_MAX_CHARS = 1_000;

/**
 * The description schema.org sees: the rich description flattened to plain
 * text (entities decoded, whitespace collapsed) and cut at a word boundary
 * after `maxChars`, so a long rich description cannot dominate the page.
 */
export function productSchemaDescription(
  html: string | null | undefined,
  fallback: string,
  maxChars = PRODUCT_JSON_LD_DESCRIPTION_MAX_CHARS,
): string {
  const text = htmlToPlainText(html) || fallback.trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export interface ProductGroupVariantSchema {
  name: string;
  url: string;
  sku: string;
  /** The SKU's own photo; the group's first photo when it has none. */
  image: string | null;
  /** GTIN and standard option properties (size, color, material, pattern). */
  properties: Record<string, string>;
  /** A complete Offer for this SKU. */
  offer: Record<string, unknown>;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * ProductGroup JSON-LD for an optioned product. Facts shared by every SKU
 * (description, brand, the photo list) are stated once on the group, which
 * its variants inherit; each variant carries only what differs: its name,
 * URL, SKU, identifiers, one photo and its Offer. When the variants would
 * push the script past `maxBytes`, the variants that fit are listed, in
 * order, and the rest are left out rather than cut short: every listed SKU
 * stays complete and true, and the page itself still offers every SKU.
 */
export function buildProductGroupJsonLd({
  name,
  url,
  description,
  images,
  productGroupID,
  brandName,
  variesBy,
  variants,
  rootFacts = null,
  maxBytes = PRODUCT_JSON_LD_MAX_BYTES,
}: {
  name: string;
  url: string;
  description: string;
  images: string[];
  productGroupID: string;
  brandName: string | null;
  variesBy: string[];
  variants: ProductGroupVariantSchema[];
  /** Group-level facts (review aggregate and items), counted in the byte budget before variants. */
  rootFacts?: object | null;
  maxBytes?: number;
}) {
  const group = {
    "@context": "https://schema.org",
    "@type": "ProductGroup",
    name,
    url,
    ...(description ? { description } : {}),
    ...(images.length > 0 ? { image: images } : {}),
    productGroupID,
    ...(brandName ? { brand: { "@type": "Brand", name: brandName } } : {}),
    ...(variesBy.length > 0 ? { variesBy } : {}),
    ...rootFacts,
  };
  const nodes = variants.map((variant) => {
    const image = variant.image ?? images[0] ?? null;
    return {
      "@type": "Product",
      name: variant.name,
      url: variant.url,
      ...(image ? { image } : {}),
      sku: variant.sku,
      ...variant.properties,
      offers: variant.offer,
    };
  });
  // The group with an empty `hasVariant`, then each node plus its comma.
  let used = utf8Bytes(serializeJsonForInlineScript({ ...group, hasVariant: [] }));
  const hasVariant: typeof nodes = [];
  for (const node of nodes) {
    const size = utf8Bytes(serializeJsonForInlineScript(node)) + (hasVariant.length > 0 ? 1 : 0);
    if (hasVariant.length > 0 && used + size > maxBytes) break;
    hasVariant.push(node);
    used += size;
  }
  return { ...group, hasVariant };
}
