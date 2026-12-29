import type { StorefrontObjectLoader } from "@scalius/core/modules/objects";
import { appLineInputViewSchema } from "../schemas/order-lines";
import { PRODUCT_CONDITION_VALUES } from "@scalius/shared/product-condition";
import type { BindingResource, BindingResourceSelector } from "@scalius/shared/storefront-theme/bindings";
import { parseBindingResourceSelector } from "@scalius/shared/storefront-theme/bindings";
// src/server/routes/storefront.ts
// Storefront API — thin HTTP layer.
// All query logic lives in src/modules/storefront/storefront.service.ts.

import { SVG_FILE_CSP } from "@scalius/shared/http-security";
import { STOREFRONT_COMPONENT_TARGETS, STOREFRONT_UI_SLOTS } from "@scalius/shared/plugins/storefront-protocol";
import { BUYER_CHROME_CHECKER_HEADER } from "@scalius/shared/plugins/buyer-chrome-mark";
import { PLUGIN_STOREFRONT_SCRIPT_PAGES } from "@scalius/shared/plugins/manifest";
import { SCRIPT_CONSENTS } from "@scalius/shared/plugins/script-consent";
import { SCRIPT_CONSENT_TYPES } from "@scalius/shared/script-consent-type";
import { PIXEL_CONSENT_CATEGORIES, PIXEL_EVENT_NAMES } from "@scalius/shared/plugins/buyer-events";
import { PROTECTED_CUSTOMER_DATA } from "@scalius/shared/plugins/protected-data";
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import type { Context } from "hono";
import {
  getHomepageData,
  getLandingPageData,
  getLayoutData,
  getTemplateSectionsData,
  getPageRenderData,
  readAppComponentData,
  readThemeBrandAssets,
  readThemeSkinMedia,
  type AppComponentPlacement,
  type HomepageAppSection,
} from "@scalius/core/modules/storefront";
import { resolveUrlRedirect } from "@scalius/core/modules/products";
import { activePluginInstallationsFromRows, selectActivePluginInstallations } from "@scalius/core/modules/plugins";
import type { MarketPricing } from "@scalius/core/modules/price-lists";
import { PLUGIN_HOME_SECTIONS_MAX, PLUGIN_PRODUCT_BLOCKS_MAX } from "@scalius/shared/plugins";
import { resolveThemePreviewSession } from "@scalius/core/modules/settings";
import { CATEGORY_NAVIGATION_LAYOUT_NODES } from "@scalius/core/modules/navigation";
import { EMPTY_PLATFORM_CONFIG } from "@scalius/shared/platform-config";
import { storeLimits } from "@scalius/shared/capacity";
import { PRODUCT_PAGE_COPY_KEYS, type ProductPageCopyKey } from "@scalius/shared/checkout-language";
import { NotFoundError } from "../utils/api-error";
import {
  HOME_BRAND_LIMIT,
  HOME_MAX_CATEGORIES,
  HOME_TOP_CATEGORIES,
  HOME_MAX_COLLECTIONS,
  HOME_MAX_MEDIA,
  HOME_MAX_PRODUCT_LISTS,
  HOME_MAX_PROMOTIONS,
  HOME_PRODUCT_LIST_LIMIT,
  STOREFRONT_PAGE_TEMPLATES,
  storefrontLayoutIdSchema,
  storefrontThemeWithLayout,
  STOREFRONT_SKIN_IMAGES_MAX,
  homeSectionRequests,
  productComponentRequests,
  type HomeAppSectionRequest,
  type StorefrontThemeText,
} from "@scalius/shared/storefront-theme";
import { storefrontSettingsIn, translatePluginSettingValues } from "@scalius/shared/plugins/settings-schema";
import {
  MAX_STOREFRONT_BATCH_PARTS,
  STOREFRONT_BATCH_PART_PARAM,
} from "@scalius/shared/public-api-cache-routes";
import { serveStorefrontBatch } from "../storefront-batch";
import { createPublicPartReader, renderPublicRead } from "../public-read";
import { directReadWatch, serveCacheFrontierCheck, serveCacheFrontierDelta } from "../cache-frontier";
import { clientAddressHeaders } from "../utils/client-ip";

/**
 * Parts of one batch rendered at once: every part of a page (the product
 * page and the cart have five), as when each was its own invocation. Usually
 * only the page data misses; on a cold page every part does, and their D1
 * queries queue on the invocation's six connections. A lower limit
 * serialises the last parts behind the first and adds whole D1 waves.
 */
const MAX_BATCH_PART_RENDERS = MAX_STOREFRONT_BATCH_PARTS;

import { ok } from "../utils/api-response";
import { jsonBody, jsonResponse, successEnvelope } from "../schemas/responses";
import { storeShapeApiSchema, storefrontSectionListApiSchema, storefrontThemeDocumentApiSchema } from "../schemas/storefront-theme";
import { optionalProductCardFacts } from "../schemas/product-card-facts";
import { marketMatrixSchema, marketPresenceQuerySchema } from "../schemas/markets";
import { assertOnlyPresenceQuery, publicMarketPresence, publicMarketPricing, publicTranslation } from "../utils/public-market";
import { readMarketMatrix } from "@scalius/core/modules/markets";
import { startMarketPricing } from "@scalius/core/modules/price-lists";
import { MARKET_SUBFOLDER_PATTERN } from "@scalius/shared/markets";
import { publicPageDetailSchema, storefrontCardFieldsSchema } from "../schemas/custom-fields";
import { storeTimeZoneOf } from "../utils/store-time-zone";
const app = new OpenAPIHono<{ Bindings: Env }>();

const storefrontProductCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  price: z.number(),
  discountType: z.string().nullable(),
  discountPercentage: z.number().nullable(),
  discountAmount: z.number().nullable(),
  discountedPrice: z.number(),
  priceVaries: z.boolean(),
  availableForSale: z.boolean(),
  quickAddEligible: z.boolean(),
  freeDelivery: z.boolean(),
  categoryId: z.string().nullable(),
  hasVariants: z.boolean(),
  imageUrl: z.string().nullable(),
  imageMediaId: z.string().nullable(),
  imageAlt: z.string().nullable(),
  secondaryImageUrl: z.string().nullable(),
  imageAspect: z.number().nullable(),
  rating: z.object({ average: z.number(), count: z.number().int() }).nullable().openapi({
    description: "Published-review average and count; null without a published review.",
  }),
  productCondition: z.enum(PRODUCT_CONDITION_VALUES).nullable(),
  cardFacts: optionalProductCardFacts,
  fields: storefrontCardFieldsSchema.optional(),
});
const storefrontCategoryCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
});
const collectionConfigSchema = z.object({
  maxProducts: z.number().int().min(1).max(24),
  title: z.string(),
  subtitle: z.string(),
});
const homepageProductListSchema = z.object({
  /** `storefrontProductSourceKey(source)`: newest, on-sale, popular (popular:nothing-sold while it holds only the newest), collection:<id>, category:<id>, products:<id>,<id>. */
  key: z.string(),
  products: z.array(storefrontProductCardSchema).max(HOME_PRODUCT_LIST_LIMIT),
  /** The category a category list reads (published categories only). */
  category: z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    canonicalPath: z.string().nullable(),
  }).nullable(),
  /** The collection a collection list reads (active collections only). */
  collection: z.object({ id: z.string(), title: z.string() }).nullable(),
});
const homepageMediaSchema = z.object({
  id: z.string(),
  url: z.string(),
  alt: z.string(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
});
/** A brand-wall brand: published, live, with a public product. */
const homepageBrandSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  canonicalPath: z.string().nullable(),
  logo: z.object({
    mediaId: z.string(),
    url: z.string(),
    alt: z.string(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
  }).nullable(),
});
/** A deal countdown's promotion: active, started, and ending at `endsAt` (still ahead when read). */
const homepagePromotionSchema = z.object({
  id: z.string(),
  endsAt: z.string(),
});
/**
 * What the theme's homepage shows, read from the theme alone
 * (`homeSectionRequests(theme.pages.home, theme.pages.homeMode)` in
 * @scalius/shared/storefront-theme): one product list per source (each
 * section takes its first N), the images (hero slides included), the
 * category tiles' categories, the collections sections' collections, the
 * brand wall's brands, the deal promotions and a product homepage's product.
 */
const publicObjectDataSchema = z.object({
  records: z.array(z.object({ id: z.string(), handle: z.string().nullable(), data: z.record(z.string(), z.unknown()) })).max(24),
  fields: z.record(z.string(), z.string()),
});
const homepageSectionsSchema = z.object({
  bindingObjects: z.record(z.string(), publicObjectDataSchema).optional(),
  lists: z.array(homepageProductListSchema).max(HOME_MAX_PRODUCT_LISTS),
  media: z.array(homepageMediaSchema).max(HOME_MAX_MEDIA),
  brands: z.array(homepageBrandSchema).max(HOME_BRAND_LIMIT),
  promotions: z.array(homepagePromotionSchema).max(HOME_MAX_PROMOTIONS),
  /** The category tiles' categories that are published, in the sections' order, then the store's own top ones (`top`) for tiles without a pick. */
  categories: z.array(storefrontCategoryCardSchema.extend({
    description: z.string().nullable(),
    imageUrl: z.string().nullable(),
    canonicalPath: z.string().nullable(),
    top: z.literal(true).optional(),
  })).max(HOME_MAX_CATEGORIES + HOME_TOP_CATEGORIES),
  /** The collections sections' collections that are active and have products, in the sections' order. */
  collections: z.array(z.object({
    id: z.string(),
    name: z.string(),
    presentation: z.string(),
    config: collectionConfigSchema,
    sortOrder: z.number(),
    isActive: z.boolean(),
    categories: z.array(storefrontCategoryCardSchema),
    products: z.array(storefrontProductCardSchema).max(24),
    featuredProduct: storefrontProductCardSchema.nullable(),
  })).max(HOME_MAX_COLLECTIONS),
  homeProduct: z.object({ id: z.string(), slug: z.string() }).nullable().openapi({
    description: "A product homepage's product while it is public (the storefront answers `/` with a redirect to its page); null for a sections homepage or a product that is not public.",
  }),
  apps: z.array(z.object({
    sectionId: z.string(),
    component: z.object({
      pluginId: z.string(),
      type: z.string(),
      values: z.record(z.string(), z.unknown()),
      media: z.array(z.object({ id: z.string(), url: z.string(), alt: z.string(), width: z.number().nullable(), height: z.number().nullable() })),
      lists: z.array(z.object({ source: z.string(), products: z.array(z.unknown()) })),
      objects: z.record(z.string(), publicObjectDataSchema).optional(),
    }).openapi({
      description: "A component section: the storefront draws it at the edge with the app's storefront module, from these resolved values, images and product cards.",
    }),
  })).max(PLUGIN_HOME_SECTIONS_MAX).openapi({
    description: "The app sections to show, by section id, each a component section's data. An app section missing here renders nothing.",
  }),
  components: z.array(z.object({
    instanceId: z.string().openapi({ description: "The product page's app block (`blocks.product.apps[].id`)." }),
    objects: z.record(z.string(), publicObjectDataSchema),
  })).max(PLUGIN_PRODUCT_BLOCKS_MAX).optional().openapi({
    description: "The product template's part only: the product page's app components that declare object reads, each with its records for the product shown (`objects` in its props).",
  }),
  objects: z.array(z.object({
    id: z.string(),
    name: z.string(),
    entries: z.array(z.object({
      handle: z.string(),
      title: z.string(),
      fields: z.array(z.object({
        key: z.string(),
        name: z.string(),
        type: z.string(),
        value: z.unknown().openapi({ description: "The custom-field HTTP contract, as public custom fields: text, dates, URLs, colours and media ids (in media) as strings; integers as numbers; money as `{ amountMinor, currency }` (integer minor units of the store currency); booleans; lists as arrays." }),
      })),
    })),
  })).optional().openapi({
    description: "The Objects sections' content types (only those with storefront access) and their published entries, by definition id.",
  }),
}).openapi("StorefrontHomepageSections");
const homepageDataSchema = z.object({
  seo: z.object({
    homepageTitle: z.string().nullable(),
    homepageMetaDescription: z.string().nullable(),
  }),
  sections: homepageSectionsSchema,
});
type HomepageData = z.infer<typeof homepageDataSchema>;

const navigationLeafSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  href: z.string().optional(),
  imageUrl: z.string().optional(),
  openInNewTab: z.boolean().optional(),
});
const navigationChildSchema = navigationLeafSchema.extend({
  subMenu: z.array(navigationLeafSchema).optional(),
});
// Named: the header and the footer columns share it, written once in the contract.
const navigationItemSchema = navigationLeafSchema.extend({
  subMenu: z.array(navigationChildSchema).optional(),
}).openapi("StorefrontNavigationItem");
const socialLinkSchema = z.object({
  id: z.string(),
  label: z.string(),
  url: z.string(),
  iconUrl: z.string().optional(),
});
// Named: four brand images and the skins' images share it, written once in the contract.
const brandImageSchema = z.object({
  id: z.string(),
  url: z.string(),
  alt: z.string(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
}).openapi("StorefrontBrandImage");
const brandAssetSchema = z.union([brandImageSchema, z.null()]);
/** Images a theme's unit skins name (their apps' `image` settings), resolved like the brand images. */
const skinMediaSchema = z.array(brandImageSchema).max(STOREFRONT_SKIN_IMAGES_MAX);
/** A theme's brand images resolved (ready or trashed images; null when unset or gone). */
const brandAssetsSchema = z.object({
  logo: brandAssetSchema,
  darkLogo: brandAssetSchema,
  footerLogo: brandAssetSchema,
  favicon: brandAssetSchema,
});
const discoverySchema = z.object({
  feeds: z.object({
    productCatalogEnabled: z.boolean(),
    includeUnavailableProducts: z.boolean(),
    variantStrategy: z.enum(["products", "variants"]),
    title: z.string(),
    description: z.string(),
  }),
});
const returnPolicySchema = z.object({
  enabled: z.boolean(),
  country: z.string(),
  category: z.enum(["finite", "unlimited", "no_returns"]),
  returnWindowDays: z.number().int().min(1).max(365).nullable(),
  returnFees: z.enum(["free", "customer_responsibility"]),
  returnMethod: z.enum(["mail", "in_store", "both"]),
  policyUrl: z.string(),
});
const layoutDataSchema = z.object({
  analytics: z.array(z.object({
    id: z.string(),
    type: z.string(),
    usePartytown: z.boolean(),
    config: z.string(),
    location: z.string(),
    /** Custom code: what the merchant says it is for; null waits as marketing. */
    consentType: z.enum(SCRIPT_CONSENT_TYPES).nullable(),
  })),
  navigation: z.array(navigationItemSchema),
  /**
   * The reachable category tree (published, every ancestor published, leading
   * to a public product), flat with parentId, top levels first and bounded.
   * The theme's navigation source renders it, the header menu or both.
   */
  categoryTree: z.object({
    nodes: z.array(z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      parentId: z.string().nullable(),
      canonicalPath: z.string().nullable(),
      imageUrl: z.string().nullable(),
    })).max(CATEGORY_NAVIGATION_LAYOUT_NODES),
    truncated: z.boolean(),
  }),
  /** The footer columns: the menus placed in Navigation, in order. */
  footerMenus: z.array(z.object({
    id: z.string(),
    title: z.string(),
    links: z.array(navigationItemSchema),
  })),
  currency: z.object({
    code: z.string(),
    symbol: z.string(),
    /** ISO 4217 decimal places: prices on the wire are major units at this precision. */
    decimalPlaces: z.number().int().min(0).max(3),
    /** The backup market's price increment in minor units: percentage prices round to it exactly as checkout charges. */
    priceIncrementMinor: z.number().int().positive().max(1_000),
  }),
  /** Every active market's countries and subfolder presences: hreflang, the market selector and the page's presence. */
  markets: marketMatrixSchema,
  theme: storefrontThemeDocumentApiSchema,
  /** The published theme's brand images (logo, footer logo, tab icon). A preview carries its draft's own. */
  brand: brandAssetsSchema,
  /** Images the published theme's unit skins name (app `image` skin settings). A preview carries its draft's own. */
  skinMedia: skinMediaSchema,
  storeShape: storeShapeApiSchema,
  media: z.object({
    canonicalCdnUrl: z.string(),
    canonicalHostAliases: z.array(z.string()),
  }),
  metaCapi: z.object({ browserEventsEnabled: z.boolean() }),
  /**
   * Tracking consent and server events (audit spec S4): the banner of markets
   * outside the EEA, the UK and Switzerland (those are always opt-in), whether
   * a server destination is on, and whether TikTok takes browser events.
   */
  tracking: z.object({
    consentOtherRegions: z.enum(["opt_in", "notice", "link_only"]),
    serverEvents: z.boolean(),
    tiktokBrowserEvents: z.boolean(),
  }),
  business: z.object({
    companyName: z.string(),
    legalName: z.string(),
    addressLine1: z.string(),
    addressLine2: z.string(),
    city: z.string(),
    stateRegion: z.string(),
    postalCode: z.string(),
    country: z.string(),
    phone: z.string(),
    email: z.string(),
    taxId: z.string(),
    /** The store's social profiles: the only social links the storefront shows. */
    socialLinks: z.array(socialLinkSchema),
  }),
  /** What the store can send by: the newsletter form offers SMS only while a gateway is on. */
  messaging: z.object({ sms: z.boolean() }),
  seo: z.object({
    discovery: discoverySchema,
    returnPolicy: returnPolicySchema,
    /** Default og:image: "" or an absolute https URL. */
    socialImage: z.string(),
  }),
  /** Public origins of this deployment, so the storefront needs no separate platform read. */
  platform: z.object({
    storefrontUrl: z.string(),
    apiUrl: z.string(),
    dashboardUrl: z.string(),
    mediaUrl: z.string(),
    /** Whether a page's first-screen photos come from the storefront's own origin (`/media/...`): the capacity's `sameOriginMedia`. */
    sameOriginMedia: z.boolean(),
    /** Most products one catalogue feed request may ask for (`limit`): the capacity's `lists.feedProductsPerRequest`. */
    feedProductsPerRequest: z.number().int().min(1),
  }),
  /** The store's IANA time zone (Settings -> Store details): buyer-facing dates are shown in it. */
  timeZone: z.string().max(64),
  /** Merchant CSP sources (Settings -> Security), comma-separated. */
  cspAllowedDomains: z.string(),
  /** Merchant image hosts (Settings -> Security), comma-separated: images only, on every page. */
  cspImageSources: z.string(),
  /**
   * Store policies linked in Settings -> Policies whose pages are published,
   * in this order: refund, privacy, terms, shipping, contact. For the footer
   * and checkout; `path` is a same-store page path such as /refund-policy.
   */
  policies: z.array(z.object({
    kind: z.enum(["refund", "privacy", "terms", "shipping", "contact"]),
    title: z.string(),
    path: z.string(),
  })),
  /** Product call-to-action copy from the active checkout language. */
  /** Product-page copy from the active checkout language: buttons, offers, buyer inputs, fulfilment facts. */
  storefrontCopy: z.object({
    languageCode: z.string(),
    ...(Object.fromEntries(PRODUCT_PAGE_COPY_KEYS.map((key) => [key, z.string()])) as Record<
      ProductPageCopyKey,
      z.ZodString
    >),
  }),
  /**
   * Scripts of active apps whose hosts a Super Admin approved: loaded async
   * on their pages only, their hosts added to the page CSP. Never inline.
   */
  appScripts: z.array(z.object({
    pluginId: z.string(),
    src: z.string(),
    placement: z.enum(["head", "body-end"]),
    pages: z.array(z.enum(PLUGIN_STOREFRONT_SCRIPT_PAGES)),
    consent: z.enum(SCRIPT_CONSENTS),
  })),
  appPixels: z.array(z.object({
    pluginId: z.string(),
    release: z.string().regex(/^[0-9a-f]{64}$/),
    consent: z.enum(PIXEL_CONSENT_CATEGORIES),
    events: z.array(z.enum(PIXEL_EVENT_NAMES)),
    protectedData: z.array(z.enum(PROTECTED_CUSTOMER_DATA)),
    connect: z.array(z.string()),
    settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  })).openapi({
    description: "Active apps' pixels (plugin-sdk docs/storefront.md#pixels): sandboxed, after `consent`.",
  }),
  appExtensions: z.array(z.object({
    pluginId: z.string(),
    version: z.string(),
    source: z.enum(["bundled", "registry", "upload"]),
    release: z.string().openapi({ description: "The release's bundle SHA-256: names its storefront files (/_x/<plugin id>/<release>/) and its isolate." }),
    sections: z.array(z.string()),
    sectionSettings: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
    resourceSections: z.array(z.string()).optional().openapi({ description: "Sections whose reads bind the page's resource." }),
    skins: z.array(z.object({
      id: z.string(),
      target: z.string().openapi({ description: "The unit the skin draws: header, footer, product_card, product_main, listing_main or section:<core section type>." }),
      settings: z.array(z.record(z.string(), z.unknown())),
    })),
    components: z.array(z.object({
      type: z.string(),
      targets: z.array(z.enum(STOREFRONT_COMPONENT_TARGETS)).openapi({ description: "Where it renders: component slots (storefront-protocol.ts) or page (the app's proxy pages)." }),
      settings: z.array(z.record(z.string(), z.unknown())),
      reads: z.literal(true).optional().openapi({ description: "It declares object reads (product template part)." }),
    })),
    islands: z.array(z.string()),
    stylesheet: z.boolean(),
    connect: z.array(z.string()),
    settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()])).optional().openapi({ description: "The app's own settings it declares public, in the page's language: what its components read as `context.app.settings`." }),
  })).openapi({
    description: "Active apps' storefront components (packages/plugin-sdk/docs/storefront.md): sections, components and skins with their settings schemas, islands, stylesheet and approved browser hosts.",
  }),
  purchaseOptions: z.array(z.object({
    id: z.string().openapi({ description: "`<app id>.<key>`, as a line sends it in `purchaseOptions`." }),
    title: z.string(),
    description: z.string().nullable(),
    appName: z.string().optional(),
  })).optional().openapi({
    description: "Ways to buy a line the active apps offer (`checkout.purchaseOptions`), in the page's language; a line carries at most one per app.",
  }),
  lineInputs: z.array(z.object({
    appId: z.string(),
    inputs: z.array(appLineInputViewSchema),
  })).optional().openapi({
    description: "Per-line inputs the active apps ask for (`checkout.lineInputs`), in the page's language, under `<app id>.<key>`; one with `products` only where the product's app field `<app id>.<customField>` is true, one with `variants` only where the SKU's is (a SKU's own value over its product's when both are named).",
  }),
  buyerUiSlots: z.array(z.enum(STOREFRONT_UI_SLOTS)).openapi({
    description: "The buyer UI slots where an active app draws a block (an extension the app declares and its grant covers): a page reserves room for a slot's block only where one may come.",
  }),
  appServices: z.object({
    search: z.string().nullable().openapi({ description: "The search app predictive search passes as `provider` to /search; null: built-in search." }),
    address: z.object({
      id: z.string(),
      countries: z.union([z.literal("any"), z.array(z.string())]),
    }).nullable().openapi({ description: "The address autocomplete app checkout uses for these countries; null: none." }),
    signIn: z.array(z.object({ id: z.string(), name: z.string() })).openapi({
      description: "Sign-in apps the sign-in page offers (\"Continue with <name>\"), started at /customer-auth/identity/{id}/start.",
    }),
  }),
});
type LayoutData = z.infer<typeof layoutDataSchema>;

// GET /storefront/homepage — consolidated homepage data
const homepageRoute = createRoute({
  method: "get",
  path: "/homepage",
  operationId: "storefront.homepage.get",
  agent: { limits: { request: 16_384 } },
  when: "Use when reading what the storefront homepage shows (sections, SEO).",
  tags: ["Storefront"],
  summary: "Get the published theme's homepage data (SEO and what its sections show)",
  description:
    "Takes only the page's market presence (`presence`, such as `en-in`; none: the root, the backup market), whose market prices the cards: any other query string is rejected, so the cached read has one entry per presence and callers cannot choose which products it reads.",
  request: { query: marketPresenceQuerySchema },
  responses: { 200: jsonResponse("Homepage data", successEnvelope(homepageDataSchema)) },
  onlyErrors: [400, 500],
});

/**
 * A page's app sections: component sections given their settings' images and
 * products for the storefront to draw at the edge (core app-components.ts),
 * from one read of the apps.
 */
function homeAppRenderer(c: Context<{ Bindings: Env }>) {
  return async (requests: HomeAppSectionRequest[], page: { pricing: MarketPricing | null; cardFields: string[]; loadObjects: StorefrontObjectLoader; resource?: BindingResource; resourceSelector?: BindingResourceSelector; text?: StorefrontThemeText }) => {
    const db = c.get("db");
    // The active apps among these (`plg:<id>` each: an app that starts, stops or drops a type changes the answer).
    const installations = activePluginInstallationsFromRows(await selectActivePluginInstallations(db, [...new Set(requests.map((request) => request.pluginId))]));
    const components: AppComponentPlacement[] = [];
    for (const request of requests) {
      const installation = installations.get(request.pluginId);
      // A product page's app component reads only its declared objects (its settings resolve at the edge).
      const section = request.component
        ? installation?.manifest.storefront.components.find((entry) => entry.type === request.type && entry.reads.length > 0)
        : installation?.manifest.storefront.sections.find((entry) => entry.type === request.type);
      if (!installation || !section) continue;
      // Drawn at the edge only while the approved grant covers storefront code.
      if (installation.grant?.storefrontCode === true) {
        const schema = storefrontSettingsIn(section.settings, null);
        // The section's words in the page's language (its text settings, as its schema names them).
        const values = page.text ? translatePluginSettingValues(schema, request.values, page.text) : request.values;
        components.push({ sectionId: request.sectionId, pluginId: request.pluginId, type: request.type, schema, values, reads: section.reads, bindings: request.bindings, resource: page.resource, ...(page.resourceSelector ? { resourceSelector: page.resourceSelector } : {}) });
      }
    }
    const data = await readAppComponentData(db, components, page.pricing, page.cardFields, page.loadObjects);
    const bySection = new Map<string, HomepageAppSection>(data.map((each) => [each.sectionId, each] as const));
    // Document order.
    return requests.flatMap((request) => bySection.get(request.sectionId) ?? []);
  };
}

app.openapi(homepageRoute, async (c) => {
  assertOnlyPresenceQuery(c.req.url, "The homepage read takes no query parameters");
  const db = c.get("db");
  const data = await getHomepageData(db, { renderApps: homeAppRenderer(c), pricing: publicMarketPricing(c) }) as unknown as HomepageData;
  return ok(c, data);
});

// GET /storefront/landing/:slug — a published landing page's sections' data
// (the storefront takes the page's sections from the layout's theme).
const landingPageRoute = createRoute({
  method: "get",
  path: "/landing/{slug}",
  operationId: "storefront.landing.get",
  agent: { limits: { request: 16_384 } },
  when: "Use when reading a published landing page and its sections.",
  tags: ["Storefront"],
  summary: "Get a published landing page: its title, description and its sections' data",
  request: { params: z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100) }), query: marketPresenceQuerySchema },
  responses: {
    200: jsonResponse("Landing page and its bounded section data", successEnvelope(z.object({
      title: z.string(),
      description: z.string(),
      sections: homepageSectionsSchema,
    }))),
  },
  onlyErrors: [400, 404, 500],
});
app.openapi(landingPageRoute, async (c) => {
  assertOnlyPresenceQuery(c.req.url, "The landing page read takes no query parameters");
  const data = await getLandingPageData(c.get("db"), c.req.valid("param").slug, { renderApps: homeAppRenderer(c), pricing: publicMarketPricing(c) });
  if (!data) throw new NotFoundError("Landing page not found");
  const response: z.infer<typeof landingPageRoute.responses[200]["content"]["application/json"]["schema"]>["data"] = {
    title: data.landing.title, description: data.landing.description, sections: data.sections,
  };
  return ok(c, response);
});

// GET /storefront/template/:kind — a page template's sections' data (the
// sections around a product, listing, cart or CMS page's fixed part; the
// storefront takes the sections from the layout's theme).
const templateSectionsRoute = createRoute({
  method: "get",
  path: "/template/{kind}",
  operationId: "storefront.template.get",
  agent: { limits: { request: 16_384 } },
  when: "Use when reading what a page template's sections show.",
  tags: ["Storefront"],
  summary: "Get what a page template's sections show",
  description:
    "The published theme's sections around a page's fixed content. Accepts its market presence and an optional public resource selector for dynamic bindings; a template without sections answers empty sections.",
  request: { params: z.object({ kind: z.enum(STOREFRONT_PAGE_TEMPLATES) }), query: marketPresenceQuerySchema.extend({ resource: z.string().refine((value) => Boolean(parseBindingResourceSelector(value)), "Use a public resource type and id.").optional(), layout: storefrontLayoutIdSchema.optional().openapi({ description: "A named layout of that kind; absent: the kind's default. One the live theme does not hold answers the default's." }) }).strict() },
  responses: { 200: jsonResponse("The template's section data", successEnvelope(z.object({ sections: homepageSectionsSchema }))) },
  onlyErrors: [400, 500],
});
app.openapi(templateSectionsRoute, async (c) => {
  const sections = await getTemplateSectionsData(c.get("db"), c.req.valid("param").kind, { renderApps: homeAppRenderer(c), pricing: publicMarketPricing(c), resource: parseBindingResourceSelector(c.req.valid("query").resource), layout: c.req.valid("query").layout });
  const response: z.infer<typeof templateSectionsRoute.responses[200]["content"]["application/json"]["schema"]>["data"] = { sections };
  return ok(c, response);
});

// GET /storefront/extensions/:pluginId/:release?path= — an app's storefront file
const extensionFileRoute = createRoute({
  method: "get",
  path: "/extensions/{pluginId}/{release}",
  operationId: "storefront.extension_file.get",
  agent: {
    exposure: "excluded",
    limits: { request: 16_384 },
    reason: "Rendering infrastructure: an app's compiled storefront module, stylesheet, islands and fonts, not structured agent data.",
  },
  tags: ["Storefront"],
  summary: "Read one storefront file of an installed app's current release",
  description:
    "The storefront module, stylesheet, an island or a public file (font, image) of an app's current release, checked against the digests sealed into its signed bundle. Immutable: a release's file never changes, so it is cached for a year. The storefront serves it on its own origin at /_x/<plugin id>/<release>/<path>. Bundled apps' files are compiled into the storefront and are not served here.",
  request: {
    params: z.object({
      pluginId: z.string().max(100),
      release: z.string().regex(/^[0-9a-f]{64}$/).openapi({ description: "The release's bundle SHA-256 (the layout's appExtensions[].release)." }),
    }),
    query: z.object({ path: z.string().max(200).openapi({ description: "storefront.js, styles.css, islands/<name>.js or public/<path>." }) }),
  },
  responses: {
    200: {
      description: "The file",
      content: {
        "text/javascript": { schema: z.string() },
        "text/css": { schema: z.string() },
        "font/woff2": { schema: z.string().openapi({ format: "binary" }) },
        "image/svg+xml": { schema: z.string().openapi({ format: "binary" }) },
      },
    },
  },
  onlyErrors: [404],
});
app.openapi(extensionFileRoute, async (c) => {
  const { pluginId, release } = c.req.valid("param");
  const { readPluginStorefrontFile } = await import("../plugins/storefront-files");
  const file = await readPluginStorefrontFile(c.env, c.get("db"), pluginId, release, c.req.valid("query").path);
  if (!file) {
    return new Response(JSON.stringify({ success: false, error: { code: "not_found", message: "File not found" } }), {
      status: 404,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    }) as never;
  }
  return new Response(file.bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      "Content-Type": file.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      ...(file.contentType === "image/svg+xml" ? { "Content-Security-Policy": SVG_FILE_CSP } : {}),
      // The store's reading of the app's sheet for buyer pages: the checker version that allows it.
      ...(file.checker !== undefined ? { [BUYER_CHROME_CHECKER_HEADER]: String(file.checker) } : {}),
    },
  }) as never;
});

// GET /storefront/pages/slug/:slug — consolidated CMS page render data
const pageBySlugRoute = createRoute({
  method: "get",
  path: "/pages/slug/{slug}",
  operationId: "storefront.pages.render_by_slug_alias",
  agent: {
    exposure: "excluded",
    limits: { request: 16_384 },
    reason: "Storefront render-helper duplicate; use storefront.pages.get_by_slug as the canonical page-content authority.",
  },
  tags: ["Storefront"],
  summary: "Get CMS page content",
  request: {
    params: z.object({
      slug: z.string(),
    }),
  },
  responses: {
    200: jsonResponse("Page render data", successEnvelope(z.object({
      page: publicPageDetailSchema,
    }))),
  },
  onlyErrors: [404, 500],
});

app.openapi(pageBySlugRoute, async (c) => {
  const db = c.get("db");
  const { slug } = c.req.valid("param");
  const data = await getPageRenderData(db, slug, publicTranslation(c));
  if (!data) throw new NotFoundError("Page not found");
  return ok(c, data);
});

// GET /storefront/layout — consolidated layout data
const layoutRoute = createRoute({
  method: "get",
  path: "/layout",
  operationId: "storefront.layout.get",
  agent: { limits: { request: 16_384 } },
  when: "Use when reading the storefront's shared layout: menus, footer, currency, branding.",
  tags: ["Storefront"],
  summary: "Get consolidated layout data (analytics, navigation, footer menus, currency, theme and its brand images, business identity)",
  responses: { 200: jsonResponse("Layout data", successEnvelope(layoutDataSchema)) },
  onlyErrors: [500],
});

app.openapi(layoutRoute, async (c) => {
  const db = c.get("db");
  const read = () => getLayoutData(db, {
    credentialEncryptionKey: c.env.CREDENTIAL_ENCRYPTION_KEY,
    // A presence's menus, category tree, policies and copy in its language (MARKETS-DESIGN D9).
    presence: publicMarketPresence(c) || null,
  });
  let layout = await read();
  // Right after a deploy, a bundled app's installation can still name the
  // release before it, whose storefront files the new storefront no longer
  // has: bring it in step now (the sync keeps an app that asks for more
  // access waiting for approval) instead of on the next Apps page visit or tick.
  const stale = await staleBundledStorefronts(layout.appExtensions);
  if (stale.length > 0) {
    const { syncBundledPlugin } = await import("../plugins/bundled-sync");
    for (const pluginId of stale) await syncBundledPlugin(db, pluginId).catch(() => null);
    layout = await read();
  }
  const platform = c.env.PLATFORM_CONFIG ?? EMPTY_PLATFORM_CONFIG;
  return ok(c, {
    ...layout,
    platform: {
      storefrontUrl: platform.storefrontUrl,
      apiUrl: platform.apiUrl,
      dashboardUrl: platform.dashboardUrl,
      mediaUrl: platform.mediaUrl,
      sameOriginMedia: storeLimits().sameOriginMedia,
      feedProductsPerRequest: storeLimits().lists.feedProductsPerRequest,
    },
    // From the tracked platform row inside a dependency scope, so a saved
    // time zone advances this page's `set:platform:document` dependency.
    timeZone: storeTimeZoneOf(c.env),
  } as unknown as LayoutData);
});

/** Bundled apps the layout lists at another release than this deployment compiled in. */
async function staleBundledStorefronts(extensions: unknown): Promise<string[]> {
  const listed = Array.isArray(extensions) ? extensions as Array<{ pluginId?: unknown; source?: unknown; release?: unknown }> : [];
  const bundled = listed.filter((extension) => extension.source === "bundled");
  if (bundled.length === 0) return [];
  const { BUNDLED_PLUGINS } = await import("../plugins/bundled.gen");
  return bundled.flatMap((extension) => {
    const id = typeof extension.pluginId === "string" ? extension.pluginId : "";
    const entry = Object.prototype.hasOwnProperty.call(BUNDLED_PLUGINS, id) ? BUNDLED_PLUGINS[id] : undefined;
    return entry && entry.sha256 !== extension.release ? [id] : [];
  });
}

// GET /storefront/markets — the active presence matrix (the storefront
// gateway resolves a buyer's market choice with it; pages read it in the layout)
const marketsRoute = createRoute({
  method: "get",
  path: "/markets",
  operationId: "storefront.markets.get",
  agent: { limits: { request: 16_384 } },
  when: "Use when asked which countries and currencies the store sells in.",
  tags: ["Storefront"],
  summary: "Get the active markets with their countries and URL presences",
  description: "Every active market, backup first: the countries it sells to and its subfolder presences (`/en-in`). The root URL is the backup market's. Draft markets are left out.",
  responses: { 200: jsonResponse("The active presence matrix", successEnvelope(marketMatrixSchema)) },
  onlyErrors: [500],
});

app.openapi(marketsRoute, async (c) => ok(c, await readMarketMatrix(c.get("db"))));

// GET /storefront/redirect — where an address that answered 404 leads (URL redirects)
const redirectRoute = createRoute({
  method: "get",
  path: "/redirect",
  operationId: "storefront.redirect.get",
  agent: { limits: { request: 16_384 } },
  when: "Use when an old store link answers not found, to see where it moved.",
  tags: ["Storefront"],
  summary: "Where an old store address leads",
  description: "The URL redirect of a store path (`/products/old-name`): its target path, or null. The storefront asks only when a page answers 404.",
  request: { query: z.object({ path: z.string().min(1).max(512) }) },
  responses: { 200: jsonResponse("The redirect target, or null", successEnvelope(z.object({ toPath: z.string().nullable() }))) },
  onlyErrors: [500],
});

app.openapi(redirectRoute, async (c) => ok(c, { toPath: await resolveUrlRedirect(c.get("db"), c.req.valid("query").path) }));

// GET /storefront/batch — one storefront page render's public reads
const batchPartSchema = z.object({
  status: z.number().int(),
  contentType: z.string(),
  body: z.string().openapi({ description: "The part's response body, exactly as its own GET returns it" }),
  cache: z.object({
    apiVersion: z.string().min(1),
    status: z.enum(["hit", "miss", "refresh"]),
    s0: z.number().int(),
    deps: z.array(z.string()),
    validUntil: z.number().nullable(),
    softMaxAgeSeconds: z.number().nullable(),
    renderedAt: z.number(),
  }).optional().openapi({
    description: "Dependency-validated cache proof of the part (hashed dependency keys and the change-clock value it is fresh at), for the storefront page cache. Absent when the part carries no proof.",
  }),
});
const batchRoute = createRoute({
  method: "get",
  path: "/batch",
  operationId: "storefront.batch.get",
  agent: {
    exposure: "excluded",
    limits: { request: 16_384 },
    reason: "Storefront render transport; every part is its own public read operation, which agents call directly.",
  },
  tags: ["Storefront"],
  summary: "Read several public storefront resources in one request",
  description:
    `Answers each \`${STOREFRONT_BATCH_PART_PARAM}\` part (the /api/v1 path and query of a public, dependency-validated read such as the layout, a product, shipping methods or checkout settings) exactly as its own GET would, in order, from the same dependency-validated cache. At most ${MAX_STOREFRONT_BATCH_PARTS} parts and no cookies or credentials. The storefront renders each page from one batch. The batch itself is never cached; its parts are, and a failed part fails only that part.`,
  request: {
    query: z.object({
      [STOREFRONT_BATCH_PART_PARAM]: z.union([
        z.string().max(2_048),
        z.array(z.string().max(2_048)).max(MAX_STOREFRONT_BATCH_PARTS),
      ]).openapi({ description: "Part path and query, repeated once per part" }),
    }),
  },
  responses: { 200: jsonResponse("Each part's status and body, in request order", successEnvelope(z.object({ parts: z.array(batchPartSchema) }))) },
  onlyErrors: [400, 500],
});

app.openapi(batchRoute, async (c) => {
  const request = c.req.raw;
  let ctx: ExecutionContext | undefined;
  try {
    ctx = c.executionCtx as ExecutionContext;
  } catch {
    ctx = undefined;
  }
  // Parts are served inside this invocation: the data center's Cache API,
  // else rendered here by the same renderPublicRead path as direct reads.
  const cache = typeof caches === "undefined" ? null : caches.default;
  const db = () => c.get("db");
  const waitUntil = (promise: Promise<unknown>) => ctx?.waitUntil(promise);
  // A client's own batch is a direct read in every way but one: its parts are never answered unchecked, because a
  // batch cannot say so. The storefront's, which carries no client address, always asks the database.
  const watch = Object.keys(clientAddressHeaders(request)).length > 0 ? directReadWatch(request, c.env, cache, db, waitUntil) : null;
  const reader = createPublicPartReader({
    env: c.env,
    cache,
    db,
    render: (part) => renderPublicRead(part, c.env, ctx as ExecutionContext),
    waitUntil,
    direct: watch && { watch, unchecked: () => false },
    maxConcurrentRenders: MAX_BATCH_PART_RENDERS,
  });
  const response = await serveStorefrontBatch(request, reader);
  return response as never;
});

// GET /storefront/frontier and POST /storefront/frontier/check: the
// dependency-validated cache's change frontier for the storefront page cache.
// The Worker entry answers the storefront's calls before
// this router (cache-frontier.ts); these routes give any other request to the
// same paths the same answer.
app.get("/frontier", (c) => serveCacheFrontierDelta(c.req.raw, c.env, () => c.get("db")));
app.post("/frontier/check", (c) => serveCacheFrontierCheck(c.req.raw, c.env, () => c.get("db")));

const resolveThemePreviewRoute = createRoute({
  method: "post",
  path: "/theme-preview/resolve",
  tags: ["Storefront"],
  summary: "Resolve a short-lived storefront theme preview cookie to the current saved draft",
  operationId: "system.storefront_theme_preview.resolve",
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    limits: { request: 16_384 },
    reason: "Private storefront cookie-bearer resolver; the preview token must never enter agent input or execution.",
  },
  request: {
    body: jsonBody(z.object({
      token: z.string().length(52).regex(/^tpv_[A-Za-z0-9_-]{48}$/),
    }).strict()),
  },
  responses: {
    200: jsonResponse("The saved draft as it is now, with its brand images", successEnvelope(z.object({
      theme: storefrontThemeDocumentApiSchema,
      brand: brandAssetsSchema,
      skinMedia: skinMediaSchema,
      draftRevision: z.number().int().positive(),
      basePublishedRevision: z.number().int().nonnegative(),
      expiresAt: z.any(),
    }))),
  },
  onlyErrors: [404, 500],
});

app.openapi(resolveThemePreviewRoute, async (c) => {
  c.header("Cache-Control", "private, no-cache, no-store, must-revalidate");
  c.header("Referrer-Policy", "no-referrer");
  const db = c.get("db");
  const preview = await resolveThemePreviewSession(db, c.req.valid("json").token);
  if (!preview) throw new NotFoundError("Theme preview is unavailable or expired");
  const [brand, skinMedia] = await Promise.all([readThemeBrandAssets(db, preview.theme.brand), readThemeSkinMedia(db, preview.theme)]);
  return ok(c, { ...preview, brand, skinMedia });
});

// POST /storefront/theme-preview/homepage — the draft's homepage section data
const themePreviewHomepageRoute = createRoute({
  method: "post",
  path: "/theme-preview/homepage",
  tags: ["Storefront"],
  summary: "Read the homepage section data of a theme preview's draft",
  description:
    "What a draft page's sections show (product lists, images and hero slides, category tiles, collections, brands, deal promotions and a product homepage's product), for the storefront preview behind a live preview cookie. The reads come from the current saved draft, or from `sections`: the theme editor's unsaved sections of the page, validated with the same section schema. Only a live preview token (a staff preview session) is answered; the answer is private and never cached. `presence` prices the lists in that market.",
  operationId: "system.storefront_theme_preview.homepage",
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    limits: { request: 16_384 },
    reason: "Private storefront preview read keyed by the preview cookie bearer; the token must never enter agent input or execution.",
  },
  request: {
    body: jsonBody(z.object({
            token: z.string().length(52).regex(/^tpv_[A-Za-z0-9_-]{48}$/),
            pageSlug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100).optional(),
            /** A page template's sections (`pages.templates[template]`) instead of the homepage's. */
            template: z.enum(STOREFRONT_PAGE_TEMPLATES).optional(),
            /** A named layout of that kind, instead of its default. */
            layout: storefrontLayoutIdSchema.optional(),
            /** The editor's unsaved sections of the page, instead of the saved draft's. */
            sections: storefrontSectionListApiSchema.optional(),
            /** The previewed market presence (`en-in`); none: the root. */
            presence: z.string().regex(MARKET_SUBFOLDER_PATTERN).optional(),
            resource: z.string().refine((value) => Boolean(parseBindingResourceSelector(value)), "Use a public resource type and id.").optional(),
          }).strict()),
  },
  responses: { 200: jsonResponse("The draft's homepage section data", successEnvelope(homepageSectionsSchema)) },
  onlyErrors: [404, 500],
});

app.openapi(themePreviewHomepageRoute, async (c) => {
  c.header("Cache-Control", "private, no-cache, no-store, must-revalidate");
  c.header("Referrer-Policy", "no-referrer");
  const db = c.get("db");
  const session = await resolveThemePreviewSession(db, c.req.valid("json").token);
  if (!session) throw new NotFoundError("Theme preview is unavailable or expired");
  const { pageSlug, template, layout, sections, presence, resource } = c.req.valid("json");
  const preview = template ? { ...session, theme: storefrontThemeWithLayout(session.theme, template, layout ?? null) } : session;
  const landing = pageSlug ? preview.theme.pages.landing[pageSlug] : null;
  if (pageSlug && !landing && !sections) throw new NotFoundError("Landing page not found");
  const sectionRequests = sections
    ? homeSectionRequests(sections, pageSlug || template ? { kind: "sections" } : preview.theme.pages.homeMode)
    : template
      ? homeSectionRequests(preview.theme.pages.templates[template].sections, { kind: "sections" })
      : landing
        ? homeSectionRequests(landing.sections, { kind: "sections" })
        : homeSectionRequests(preview.theme.pages.home, preview.theme.pages.homeMode);
  // The draft's product page app components read their objects with the product template.
  const requests = template === "product"
    ? { ...sectionRequests, apps: [...sectionRequests.apps ?? [], ...productComponentRequests(preview.theme.blocks.product.apps)] }
    : sectionRequests;
  // A draft's app sections are drawn live (this answer is never cached).
  const data = (await getHomepageData(db, {
    requests,
    renderApps: homeAppRenderer(c),
    pricing: presence ? startMarketPricing(db, presence) : null,
    resource: parseBindingResourceSelector(resource),
  })).sections;
  return ok(c, data as unknown as HomepageData["sections"]);
});

export { app as storefrontRoutes };
