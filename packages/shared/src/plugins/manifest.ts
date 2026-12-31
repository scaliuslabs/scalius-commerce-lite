// Plugin manifest (packages/plugin-sdk/docs/apps.md). One strict document says
// everything a plugin may do; the platform derives the consent screen, the
// runtime grants and the dashboard/storefront surfaces from it, so nothing a
// plugin does is undeclared. Validated at every parse site (pack, install,
// load). Part of the versioned plugin API: within `PLUGIN_API_VERSION` it
// changes only additively.

import { z } from "zod";
import { appWordsSchema, LANGUAGE_TAG } from "./reader-text-schema";
import { CUSTOM_FIELD_TYPES, isCustomFieldKey, isCustomFieldObjectTarget } from "../custom-fields";
import { topicMatchesAnyFilter, type EventTopic, type EventTopicFilter } from "../events";
import { SCALIUS_PLATFORM_VERSION, SUPPORTED_PLUGIN_API_VERSIONS } from "./api-version";
import { parsePluginCronSchedule } from "./cron";
import { PLUGIN_JOBS_MAX } from "./jobs";
import { PLUGIN_ADMIN_TARGETS } from "./admin-targets";
import { PAGE_FILE_LIMITS, PAGE_FILE_TYPES } from "./page-files";
import { FIRST_PARTY_PLUGIN_VENDOR, PLUGIN_ID_PATTERN } from "./ids";
import {
  PLUGIN_FIELD_KEY_PATTERN, PLUGIN_FIELD_KEY_RULE, PLUGIN_HOST_PATTERN, PLUGIN_KEY_PATTERN, PLUGIN_KEY_RULE, PLUGIN_OBJECT_TYPE_RULE,
  pluginFieldKeySchema, pluginKeySchema, pluginUrlNameSchema,
} from "./manifest-patterns";
import { PLUGIN_SCOPE_NAMES, type PluginScope } from "./scopes";
import { STOREFRONT_OBJECT_READS_MAX, storefrontComponentsManifestSchema, storefrontObjectReadSchema, type StorefrontObjectRead } from "./storefront-components";
import { PLUGIN_SETTING_KEY, PLUGIN_STOREFRONT_SETTING_TYPES, pluginAppSettingsSchemaSchema, storefrontSettingsSchemaSchema, type StorefrontSettingField } from "./settings-schema";
import { pluginProvidersSchema } from "./providers/descriptors";
import { MESSAGING_CHANNEL_ID_MAX } from "./providers/channels";
import { APP_LINE_INPUT_TEXT_LIMITS, CUSTOMIZATION_LIMITS, LINE_INPUT_CONFIRM_LIMITS } from "../line-properties";
import { checkoutAttributeSchema, LINE_INPUTS_MAX, lineInputDeclarationSchema, PURCHASE_OPTIONS_MAX, purchaseOptionDeclarationSchema } from "./buyer-ui";
import { STOREFRONT_COMPONENT_LIMITS, STOREFRONT_SECTION_SKIN_PREFIX, STOREFRONT_UI_SLOT_PAGES, STOREFRONT_UI_SLOTS, type StorefrontUiSlot, type StorefrontUiSlotPage } from "./storefront-protocol";
import { OBJECT_MERCHANT_NAMESPACE, objectTypeDeclarationSchema, OBJECT_TYPE_PATTERN, parseObjectTypeHandle, type ObjectTypeDeclaration } from "./objects";
import { FUNCTION_READS_MAX, functionReadDeclarationSchema, functionReadIssues, isCustomFieldsRead, isListRead } from "./function-reads";
import { PROVIDER_KINDS } from "./providers/kinds";
import { providerRequiredScopes } from "./protected-data";
import { SCRIPT_CONSENTS } from "./script-consent";
import { PIXEL_CONSENT_CATEGORIES, PIXEL_EVENT_NAMES } from "./buyer-events";
import { nameKnownKeys } from "./unknown-keys";
import { comparePluginVersions } from "./versions";
import {
  PLUGIN_FEATURES_MAX,
  declaredEventSchema,
  pluginFeatureOwners,
  pluginFeatureIssues,
  pluginFeatureSchema,
  pluginFeatureTranslationSchema,
  pluginManifestWithFeatures,
} from "./features";

/** Date-versioned like the event catalog; a manifest names the version it was built for. */
export { PLUGIN_API_VERSION, SCALIUS_PLATFORM_VERSION, SUPPORTED_PLUGIN_API_VERSIONS, type PluginApiVersion } from "./api-version";

/** `vendor.name` (in ./ids.ts, so id checks don't need this schema module). */
export { FIRST_PARTY_PLUGIN_VENDOR, PLUGIN_ID_PATTERN };
/** The identifier rule and host patterns (in ./manifest-patterns.ts, shared with the storefront components contract). */
export {
  PLUGIN_FIELD_KEY_PATTERN,
  PLUGIN_FIELD_KEY_RULE,
  PLUGIN_HOST_PATTERN,
  PLUGIN_KEY_PATTERN,
  PLUGIN_KEY_RULE,
  PLUGIN_OBJECT_TYPE_PATTERN,
  PLUGIN_OBJECT_TYPE_RULE,
  PLUGIN_URL_NAME_PATTERN,
  PLUGIN_URL_NAME_RULE,
  isPluginHostAllowed,
} from "./manifest-patterns";
/** Access scopes (in ./scopes.ts: the one scope → RBAC table). */
export {
  PLUGIN_SCOPES,
  PLUGIN_SCOPE_NAMES,
  isCapabilityScope,
  isPluginScope,
  isProtectedDataScope,
  isSensitivePluginScope,
  pluginScopePermissions,
  type PluginScope,
  type PluginScopeDefinition,
} from "./scopes";
/** Protected customer data (in ./protected-data.ts): names, emails, phones and street addresses. */
export {
  PROTECTED_CUSTOMER_DATA,
  PROTECTED_DATA_SCOPES,
  PROTECTED_FIELD_KEYWORD,
  PROVIDER_PROTECTED_DATA,
  allProtectedData,
  grantedProtectedData,
  isProtectedCustomerData,
  providerRequiredScopes,
  type ProtectedCustomerData,
  type ProtectedDataScope,
} from "./protected-data";
/** App features: parts a merchant turns on one at a time (in ./features.ts). */
export {
  PLUGIN_FEATURES_MAX,
  knownPluginFeatures,
  pluginFeatureOwners,
  pluginFeatureRequest,
  pluginManifestWithFeatures,
  type PluginFeature,
  type PluginFeatureInput,
  type PluginFeatureRequest,
} from "./features";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]{1,40})?$/;
/** A manifest name or data key: snake_case (manifest-patterns.ts). */
const key = pluginKeySchema();
/** A name that is also a URL path segment: snake_case or kebab-case. */
const urlName = pluginUrlNameSchema();
const title = z.string().trim().min(1).max(80);
const description = z.string().trim().min(1).max(500);

// ── Extension points ──────────────────────────────────────────────────────

/**
 * Synchronous checkout decisions: pure input → output, strict limits
 * (functions.ts). Content an app shows buyers is not a decision: it is a
 * storefront extension (`storefront.extensions`).
 */
export const PLUGIN_FUNCTION_POINTS = [
  "cart.transform",
  "cart.line_prices",
  "cart.validate",
  "checkout.discounts",
  "checkout.shipping_rates",
  "checkout.payment_methods",
  "checkout.charges",
  "checkout.deposit",
] as const;
/** What a function may ask for beside its cart: `paymentMethod` (`cart.paymentMethod`), at the points that price. */
export const PLUGIN_FUNCTION_USES = ["paymentMethod"] as const;
/** The points that may price by the payment method. */
export const PAYMENT_METHOD_FUNCTION_POINTS = ["checkout.discounts", "checkout.charges"] as const satisfies readonly PluginFunctionPoint[];
export type PluginFunctionPoint = (typeof PLUGIN_FUNCTION_POINTS)[number];

/**
 * Points where an app may stop checkout when it cannot answer
 * (`onError: "block"`): a check the store relies on (address or stock
 * verification, payment eligibility), the lines a bundle store sells and
 * the prices a B2B store agreed. Elsewhere a failure only leaves the app out.
 */
export const PLUGIN_BLOCKING_FUNCTION_POINTS = [
  "cart.transform",
  "cart.line_prices",
  "cart.validate",
  "checkout.payment_methods",
  "checkout.deposit",
] as const satisfies readonly PluginFunctionPoint[];

/** Provider ports a plugin can fill: the same ports the platform's own adapters implement (providers.ts). */
export const PLUGIN_PROVIDER_KINDS = PROVIDER_KINDS;
export type PluginProviderKind = (typeof PLUGIN_PROVIDER_KINDS)[number];

/** Resources a dashboard card or action can attach to (and a UI link can open: admin-targets.ts). */
export { PLUGIN_ADMIN_TARGETS, type PluginAdminTarget } from "./admin-targets";

/** Where a plugin page appears in the dashboard navigation. */
export const PLUGIN_NAV_PLACEMENTS = ["apps", "orders", "products", "customers", "marketing", "content", "analytics", "settings"] as const;

export const PLUGIN_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/**
 * One route, on every surface: `{ name, methods?, description? }`. The name
 * is its URL path segment; `methods` defaults to `["GET"]` for admin and
 * public routes and to `["POST"]` for webhooks.
 */
const routeSchemaOf = (defaultMethods: (typeof PLUGIN_HTTP_METHODS)[number][]) => z.object({
  name: urlName,
  methods: z.array(z.enum(PLUGIN_HTTP_METHODS)).min(1).max(5)
    .refine((methods) => new Set(methods).size === methods.length, "List each method once.")
    .default(defaultMethods),
  description: description.optional(),
}).strict();
const routeSchema = routeSchemaOf(["GET"]);
const webhookRouteSchema = routeSchemaOf(["POST"]);

/** The most fields one order or account slot asks. */
const EXTENSION_FIELDS_MAX = 10;
/** The page groups of a buyer who has bought: their slots ask with `fields`. */
const AFTER_PURCHASE_PAGES: ReadonlySet<StorefrontUiSlotPage> = new Set(["order", "account"]);

/** What a buyer must prove before a public route runs (`needs`). */
export const PLUGIN_ROUTE_PROOFS = ["order", "customer"] as const;
export type PluginRouteProof = (typeof PLUGIN_ROUTE_PROOFS)[number];

/** A file field of a form on one of the app's pages (page-files.ts). */
const pageFileSchema = z.object({
  /** The name of the form's `<input type="file">`, and the key in `request.files`. */
  key,
  /** What the bytes may be; left out, photos (JPEG, PNG, WebP) and PDFs. `text/csv` is UTF-8 text without control characters or markup. */
  accept: z.array(z.enum(PAGE_FILE_TYPES)).min(1).max(PAGE_FILE_TYPES.length).refine((types) => new Set(types).size === types.length, "List each type once.").optional(),
  /** The largest file; the store's own limit bounds it again. */
  maxBytes: z.number().int().min(1).max(PAGE_FILE_LIMITS.maxBytes).optional(),
  /** The most files of one form (default 1); the store's own limit bounds it again. */
  maxFiles: z.number().int().min(1).max(PAGE_FILE_LIMITS.maxFiles).optional(),
  /** How long the store keeps it (default 72 hours, at most a year), unless the app deletes it before. */
  ttlSeconds: z.number().int().min(PAGE_FILE_LIMITS.ttlSeconds.min).max(PAGE_FILE_LIMITS.ttlSeconds.max).optional(),
}).strict();

const publicRouteSchema = routeSchema.extend({
  /**
   * The route runs only for a buyer who proves this, on the store's own pages
   * (`/apps/<id>/<name>?order=<order id>`, so `storefront.proxy` is on):
   * `order`, the browser that placed the order or opened it with a code, or
   * the account it is saved to (`request.order` is then that order);
   * `customer`, anyone signed in (`request.customer` is never null). The
   * store answers everybody else itself: a page leads to Track your order or
   * to sign-in, other requests get 401. A payment link proves no order.
   */
  needs: z.enum(PLUGIN_ROUTE_PROOFS).optional(),
  /**
   * The files this route's form takes (`<form method="post"
   * enctype="multipart/form-data">`), so the route also `needs` a proof: the
   * store keeps a file only for somebody it knows. It types, bounds and stores
   * them before the app runs and hands them over as `request.files`; what a
   * refused form brought is deleted again.
   */
  files: z.array(pageFileSchema).min(1).max(PAGE_FILE_LIMITS.fields)
    .refine((fields) => new Set(fields.map((field) => field.key)).size === fields.length, "File field keys must be unique.").optional(),
});

const scopeName = z.enum(PLUGIN_SCOPE_NAMES);

// ── Rights ────────────────────────────────────────────────────────────────

/** The most rights one app declares. */
export const PLUGIN_RIGHTS_MAX = 20;

/**
 * Something in the app a merchant lets a person do, ticked by name for a role
 * or a person ("Sell at the till"). It opens the admin routes and screens that
 * name it, and code asks for it with `request.rights.includes(id)`. Staff who
 * may use every app have every right.
 */
const rightSchema = z.object({
  id: key,
  name: title,
  description: z.string().trim().min(1).max(300).optional(),
  /**
   * Scopes of the app its admin routes may use for a person given this right
   * by name, also where that person may not in the dashboard: a cashier
   * whose only access is the till can still place an order through it. The
   * merchant sees each in words beside the right. Without it a route never
   * does more than its person may.
   */
  lends: z.array(scopeName).min(1).max(PLUGIN_SCOPE_NAMES.length)
    .refine((scopes) => new Set(scopes).size === scopes.length, "Name each scope once.").optional(),
}).strict();

/** A lent scope as the grant names it: `<right>.<scope>`. */
export function pluginLentScopeKey(right: string, scope: string): string {
  return `${right}.${scope}`;
}

/** The app's rights that open a route or screen: any one of them. Without it, access to the app does. */
const openedBySchema = z.array(key, { error: (issue) => issue.code === "invalid_type" ? "List the rights that open it, by id: [\"sell\"]." : undefined })
  .min(1, "Name a right, or leave this out.").max(PLUGIN_RIGHTS_MAX, `At most ${PLUGIN_RIGHTS_MAX} rights.`)
  .refine((ids) => new Set(ids).size === ids.length, "Name each right once.").optional();

/** The most object types of other apps one app reads. */
export const PLUGIN_READ_APP_OBJECTS_MAX = 10;

const adminRouteSchema = routeSchema.extend({
  rights: openedBySchema,
  /**
   * A scope of the app that also gates the staff opening this route: beyond
   * apps.view/apps.use they need the scope's dashboard permission
   * (`PLUGIN_SCOPES[scope].staff`). Must be among the app's `scopes`.
   * With or without it, the route's calls never exceed the staff member
   * running it (their permissions ∩ the app's grant).
   */
  scope: scopeName.optional(),
  /**
   * Also open to the app's own phone app, card reader or other device a staff
   * member signed in to this app (apps.md, "Devices outside the dashboard"):
   * the call acts as that person, within their permissions. Without it the
   * route answers the dashboard only.
   */
  external: z.boolean().default(false),
});

/**
 * Five-field cron in the store's time zone (cron.ts). The platform checks
 * schedules on its scheduled tick, so a finer schedule runs once per tick.
 */
const cronSchedule = z.string().trim().regex(/^(\S+\s+){4}\S+$/, "Use a five-field cron schedule.")
  .superRefine((value, context) => {
    const parsed = parsePluginCronSchedule(value);
    if (typeof parsed === "string") context.addIssue({ code: "custom", message: parsed });
  });

const customFieldSchema = z.object({
  ownerType: z.enum(["product", "variant", "customer", "order", "category", "collection", "brand", "page"]),
  key: z.string().max(64).refine(isCustomFieldKey, "Use snake_case: 2 to 64 lowercase letters and digits, words joined by single underscores."),
  name: title,
  /** A custom-field type (`CUSTOM_FIELD_TYPES` in `@scalius/shared/custom-fields`). */
  type: z.enum(CUSTOM_FIELD_TYPES),
  description: description.optional(),
  storefrontVisible: z.boolean().default(false),
  to: z.string().max(150).optional(),
}).strict().superRefine((field, context) => {
  const isObject = field.type === "object_reference" || field.type === "list.object_reference";
  if (isObject ? !isCustomFieldObjectTarget(field.to) : field.to !== undefined) context.addIssue({ code: "custom", path: ["to"], message: isObject ? "Object references require a qualified target type." : "Only object references declare a target type." });
});

/** The most tabs one app page declares. */
export const PLUGIN_PAGE_TABS_MAX = 8;

/** Dashboard lists an app may add columns and filters to. */
export const PLUGIN_LIST_RESOURCES = ["product", "order", "customer"] as const;
export type PluginListResource = (typeof PLUGIN_LIST_RESOURCES)[number];
/** How a list column shows its value (money: the app stores integer minor units; the list API shows major units). */
export const PLUGIN_LIST_COLUMN_TYPES = ["text", "number", "money", "date", "boolean"] as const;
export type PluginListColumnType = (typeof PLUGIN_LIST_COLUMN_TYPES)[number];
/** The most app columns one list request asks for. */
export const PLUGIN_LIST_COLUMNS_PER_REQUEST = 5;

/**
 * A column the app adds to a dashboard list (Shopify admin list columns),
 * backed by real data: a field of the app's record whose id is the row's
 * resource id, or one of its own custom fields on the resource. The list
 * reads it in one bounded statement for the page shown. `filterable` adds an
 * equality filter, only on a object field that leads one of the
 * collection's declared indexes, so the filter is an index match, never a
 * scan. No app column sorts a list: no index orders the store's rows by an
 * app's value.
 */
const listColumnSchema = z.object({
  id: key,
  /** The list it is on, by what the list holds. */
  target: z.enum(PLUGIN_LIST_RESOURCES),
  title,
  type: z.enum(PLUGIN_LIST_COLUMN_TYPES),
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("object"), object: z.string().regex(OBJECT_TYPE_PATTERN, PLUGIN_OBJECT_TYPE_RULE), field: pluginFieldKeySchema() }).strict(),
    z.object({ kind: z.literal("customField"), key: pluginFieldKeySchema() }).strict(),
  ]),
  filterable: z.boolean().default(false),
}).strict();

// ── Settings groups ───────────────────────────────────────────────────────

/** The most app-wide settings sections one app declares. */
export const PLUGIN_SETTINGS_GROUPS_MAX = 20;

/**
 * An app-wide section of the app's settings page (Polaris: a titled card of
 * related fields). Fields join one with `settings[].group`; provider-scoped
 * fields are shown with their provider instead.
 */
const settingsGroupSchema = z.object({
  id: key,
  title,
  description: description.optional(),
  /** Lower comes first; groups with the same order keep the manifest's order. */
  order: z.number().int().min(0).max(1000).default(100),
}).strict();

// ── Admin surfaces ────────────────────────────────────────────────────────

/**
 * Entry kinds the app writes on order timelines (`ctx.timeline.add`), each
 * with the title staff see. Writing needs the `write_orders` scope.
 */
const timelineSchema = z.array(z.object({ kind: key, title }).strict()).max(20).default([])
  .refine((kinds) => new Set(kinds.map((entry) => entry.kind)).size === kinds.length, "Timeline kinds must be unique.");

/** Where the store chat's model calls go (`admin.storeChat`). */
export const STORE_CHAT_MODEL_HOST = "openrouter.ai";

/** Full screens one app may add. */
export const PLUGIN_SCREENS_MAX = 5;

const adminSchema = z.object({
  /** Full pages; their content is the declarative UI tree the plugin's admin route returns. */
  pages: z.array(z.object({
    /** Its dashboard address: `/admin/apps/<plugin id>/pages/<id>`. */
    id: urlName,
    title,
    placement: z.enum(PLUGIN_NAV_PLACEMENTS).default("apps"),
    /** The admin route that returns the page's UI tree (with tabs: the first tab's). */
    route: urlName,
    /**
     * Sub-pages drawn as tabs under the page title (Polaris Tabs), each one
     * its own admin route; the first one opens by default. The page's
     * `route` must be one of them, so a dashboard without tabs still draws
     * the page.
     */
    tabs: z.array(z.object({ id: key, title, route: urlName }).strict()).min(2).max(PLUGIN_PAGE_TABS_MAX).optional(),
  }).strict()).max(10).default([]),
  /** Cards on a resource's detail page. */
  cards: z.array(z.object({ id: key, target: z.enum(PLUGIN_ADMIN_TARGETS), title, route: urlName }).strict()).max(20).default([]),
  /** Buttons on a resource's detail page or bulk bar; they POST to an admin route. */
  actions: z.array(z.object({
    id: key,
    target: z.enum(PLUGIN_ADMIN_TARGETS),
    label: title,
    route: urlName,
    bulk: z.boolean().default(false),
    destructive: z.boolean().default(false),
  }).strict()).max(20).default([]),
  /** Dashboard home widgets. */
  widgets: z.array(z.object({ id: key, title, route: urlName }).strict()).max(5).default([]),
  /**
   * Full screens (screens.ts): the app's own browser code over the whole
   * window, for work a page of blocks cannot do (a till, a label station, a
   * floor plan). `src/screens/<id>.ts` and its optional `<id>.css`, run in a
   * sealed frame under a bar the dashboard draws; it reaches the app through
   * its admin routes only.
   */
  screens: z.array(z.object({
    /** Its dashboard address: `/app-screen/<plugin id>/<id>`; also its file's name. */
    id: urlName,
    title,
    placement: z.enum(PLUGIN_NAV_PLACEMENTS).default("apps"),
    /** A scope of the app that also gates the staff opening the screen, as a route's `scope` does. */
    scope: scopeName.optional(),
    /** The rights that open the screen, as a route's `rights` do. */
    rights: openedBySchema,
  }).strict()).max(PLUGIN_SCREENS_MAX).default([]),
  /**
   * Turns on the store's chat, the Scalius Chat extension for Chrome: a button
   * with the app's icon and name beside the dashboard's search opens it, and
   * its model calls use the OpenRouter key in this secret setting of the app.
   * The key stays on the server; the app must ask for `openrouter.ai`.
   */
  storeChat: z.object({ openrouterKey: key }).strict().optional(),
  /** Columns (and filters) on the products, orders and customers lists. */
  listColumns: z.array(listColumnSchema).max(10).default([]),
  /** Sections of the app's settings page (`settings[].group`); presentation only. */
  settingsGroups: z.array(settingsGroupSchema).max(PLUGIN_SETTINGS_GROUPS_MAX).default([]),
  /** Typed lines the app writes on order timelines (`ctx.timeline.add`). */
  timeline: timelineSchema,
}).strict();

/** The pages an app script can name. Buyer pages (cart, checkout, the receipt, account) are not among them. */
export const PLUGIN_STOREFRONT_SCRIPT_PAGES = ["all", "home", "product", "listing"] as const;

const storefrontSchema = z.object({
  /**
   * Theme sections the merchant can add in the theme editor/builder: a
   * component the app's storefront module draws at the edge
   * (storefront-components.ts).
   */
  sections: z.array(z.object({
    type: key,
    name: appWordsSchema(80),
    description: appWordsSchema(500).optional(),
    settings: storefrontSettingsSchemaSchema.default([]),
    reads: z.array(storefrontObjectReadSchema).max(STOREFRONT_OBJECT_READS_MAX).default([]),
  }).strict()).max(32).default([]),
  /** Meta tags and JSON-LD (sanitized) for the page head. */
  head: z.boolean().default(false),
  /**
   * External scripts; their hosts join the storefront CSP. Loaded non-blocking,
   * on public pages only: app JavaScript never runs on cart, checkout, the receipt or
   * a private page (R3), so those pages cannot be named.
   */
  scripts: z.array(z.object({
    src: z.string().url().max(2048).refine((value) => value.startsWith("https://"), "Scripts load over https."),
    placement: z.enum(["head", "body-end"]).default("body-end"),
    pages: z.array(z.enum(PLUGIN_STOREFRONT_SCRIPT_PAGES)).min(1).default(["all"]),
    /**
     * The visitor's cookie choice it waits for. `necessary` (a chat, a size
     * guide: what the page offers, nothing that follows the visitor) loads
     * with the page, and the merchant reads that before approving it.
     */
    consent: z.enum(SCRIPT_CONSENTS).default("marketing"),
  }).strict()).max(5).default([]),
  /** `/apps/<plugin id>/*` on the storefront origin proxies to the plugin's public routes. */
  proxy: z.boolean().default(false),
  /**
   * A pixel (buyer-events.ts): `src/pixel.ts`, built to `storefront/pixel.js`,
   * runs in a sandboxed frame of its own on every page (checkout and the
   * receipt included) once the buyer's consent allows `consent`, and hears
   * the buyer events it names (all when absent). It reaches only the app's
   * `storefront.connect` hosts. `settings` names app settings (never a
   * secret) whose values it gets: public, like everything a page sends.
   */
  pixel: z.object({
    consent: z.enum(PIXEL_CONSENT_CATEGORIES),
    events: z.array(z.enum(PIXEL_EVENT_NAMES)).min(1).max(PIXEL_EVENT_NAMES.length)
      .refine((events) => new Set(events).size === events.length, "Each event appears once.").optional(),
    settings: z.array(z.string().regex(PLUGIN_SETTING_KEY, PLUGIN_KEY_RULE)).max(10).default([]),
  }).strict().optional(),
  /**
   * Buyer UI on the buyer's own pages (cart, checkout, the receipt, account):
   * one entry per UI slot (`STOREFRONT_UI_SLOTS`). The module's
   * `extensions[target]` answers a `ui` tree (buyer surface, buyer-ui.ts)
   * for it; the host draws it, so no app code runs in the buyer's browser.
   * `reads` are the app's own data the render needs (function-reads.ts), as
   * a function declares them; one `as` names one read across the app's
   * extensions.
   */
  extensions: z.array(z.object({
    target: z.enum(STOREFRONT_UI_SLOTS),
    reads: z.array(functionReadDeclarationSchema).max(FUNCTION_READS_MAX).default([]),
    /**
     * What the buyer fills in at an order or account slot, after the purchase
     * (the reason of a return): `ui.field(key)` draws one, and the block's
     * `ui.route` button sends them all, by key, in its JSON body. Nothing is
     * kept by the store. A cart slot asks with `checkout.attributes`.
     */
    fields: z.array(checkoutAttributeSchema).min(1).max(EXTENSION_FIELDS_MAX)
      .refine((fields) => new Set(fields.map((field) => field.key)).size === fields.length, "Field keys must be unique.")
      .refine((fields) => fields.every((field) => field.type !== "file"), "A file field is not yet in this version of Scalius here. Ask for it on a page of the app.").optional(),
  }).strict().refine((extension) => !extension.fields || AFTER_PURCHASE_PAGES.has(STOREFRONT_UI_SLOT_PAGES[extension.target]), {
    path: ["fields"], message: "Fields are for the order and account slots. On the cart and at checkout, declare checkout.attributes.",
  })).max(STOREFRONT_UI_SLOTS.length).default([]),
  // Storefront components (storefront-components.ts): components and skins
  // the storefront module draws, ready-made templates, client islands, the
  // stylesheet and the hosts islands reach.
  ...storefrontComponentsManifestSchema,
}).strict();

/** The empty `storefront` part (a manifest that declares none). */
function emptyPluginStorefront() {
  return {
    sections: [], components: [], head: false, scripts: [], proxy: false, extensions: [],
    skins: [], templates: [], pagePresets: [], islands: [], stylesheet: false, connect: [],
  };
}

/** Whether the app ships a storefront module (component sections, components or skins). */
export function pluginHasStorefrontModule(storefront: Pick<PluginManifest["storefront"], "sections" | "components" | "skins">): boolean {
  return storefront.skins.length > 0 || storefront.sections.length > 0 || storefront.components.length > 0;
}

/** A setting a component cannot resolve without a read: images and products (the theme's sections read them; skins and components read nothing). */
function settingNeedsRead(field: StorefrontSettingField): boolean {
  return field.type === "image" || field.type === "products" || field.type === "product"
    || (field.type === "list" && field.fields.some((item) => item.type === "image"));
}

/**
 * What is wrong with a storefront read of the app's own type (by its name or
 * `<app id>.<type>`): it must be declared and storefront-visible, and each
 * filter must lead one of its indexes (a filter that leads none would match
 * nothing). A public type of another namespace is checked when it is read.
 */
function ownObjectReadIssues(
  manifest: { id: string; objects: Record<string, ObjectTypeDeclaration> },
  read: StorefrontObjectRead,
): Array<{ path: (string | number)[]; message: string }> {
  const own = read.object.startsWith(`${manifest.id}.`) ? read.object.slice(manifest.id.length + 1) : read.object.includes(".") ? null : read.object;
  if (own === null) return [];
  const declaration = manifest.objects[own];
  if (!declaration) return [{ path: ["object"], message: `Object type ${own} is not declared.` }];
  if (!declaration.storefront) return [{ path: ["object"], message: `Object type ${own} is not storefront-visible: set storefront: true.` }];
  const leads = new Set(declaration.indexes.map((index) => Array.isArray(index) ? index[0] : index));
  return Object.keys(read.where ?? {}).flatMap((field) => leads.has(field) ? []
    : [{ path: ["where", field], message: `No index of ${own} leads with ${field}: add one ("${field}" or ["${field}", ...]).` }]);
}

// ── Messaging ─────────────────────────────────────────────────────────────

/** The most Object fields one app declares as message recipients. */
export const PLUGIN_MESSAGE_RECIPIENTS_MAX = 4;

/**
 * Who `ctx.messaging.email` and `sms` may reach by `to`: besides a customer
 * by `customerId` (`read_customers`) and the store's own staff, only an
 * address held in one of these fields of the app's own Objects. The consent screen lists them. Any other address needs the
 * sensitive `send_messages_any` scope.
 */
const messagingSchema = z.object({
  recipients: z.array(z.object({
    /** One of the app's object types (`objects`). */
    object: z.string().regex(OBJECT_TYPE_PATTERN, PLUGIN_OBJECT_TYPE_RULE),
    /** A `single_line_text` field holding an email address or phone number, first in an index or alone in a unique set. */
    field: pluginFieldKeySchema(),
  }).strict()).max(PLUGIN_MESSAGE_RECIPIENTS_MAX).default([]),
}).strict();

/** A declared recipient field as the grant names it: `<object>.<field>`. */
export function pluginMessageRecipientKey(recipient: { object: string; field: string }): string {
  return `${recipient.object}.${recipient.field}`;
}

/** Whether an object's declared index (leading field) or unique set (alone) finds a record by `field`. */
export function objectFieldLookupIndexed(declaration: Pick<ObjectTypeDeclaration, "indexes" | "unique">, field: string): boolean {
  const lead = (entry: string | readonly string[]) => (typeof entry === "string" ? entry : entry[0]);
  const alone = (entry: string | readonly string[]) => (typeof entry === "string" ? entry === field : entry.length === 1 && entry[0] === field);
  return declaration.indexes.some((entry) => lead(entry) === field) || declaration.unique.some(alone);
}

// ── Listing ───────────────────────────────────────────────────────────────

/**
 * What the Apps page groups and filters by: the Shopify App Store
 * subcategories that fit a store on this platform (shopify.dev, "App listing
 * categories"). An app names one to three, the first is its main one.
 */
export const PLUGIN_CATEGORIES = [
  "payments",
  "shipping",
  "orders",
  "inventory",
  "returns",
  "checkout",
  "pricing",
  "marketing",
  "loyalty",
  "store-design",
  "content",
  "notifications",
  "analytics",
  "finances",
  "support",
  "operations",
  "compliance",
] as const;
export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number];

/** Image types an app's icon may be; a screenshot is a raster image. */
export const PLUGIN_ICON_TYPES = { svg: "image/svg+xml", png: "image/png" } as const;
export const PLUGIN_SCREENSHOT_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" } as const;
export const PLUGIN_ICON_MAX_BYTES = 64 * 1024;
/** A payment provider's icon at checkout: every buyer who gets there downloads it. */
export const PLUGIN_PAYMENT_MARK_MAX_BYTES = 16 * 1024;
export const PLUGIN_SCREENSHOT_MAX_BYTES = 512 * 1024;
export const PLUGIN_SCREENSHOTS_MAX = 6;
/** Data updates a manifest may declare. */
export const PLUGIN_MIGRATIONS_MAX = 200;

/**
 * A file in the plugin's package (`assets/icon.svg`): relative, lowercase,
 * no `..`. The packer reads, checks and bundles it with the plugin.
 */
const assetPath = (types: Record<string, string>) => z.string().max(128)
  .regex(/^(?!.*\.\.)[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/, "Use a relative lowercase path inside the plugin.")
  .refine((path) => Object.hasOwn(types, path.slice(path.lastIndexOf(".") + 1)), `Use a ${Object.keys(types).join(", ")} file.`);

/** The content type of an asset path the manifest accepted. */
export function pluginAssetContentType(path: string): string | null {
  const extension = path.slice(path.lastIndexOf(".") + 1);
  return (PLUGIN_ICON_TYPES as Record<string, string>)[extension] ?? (PLUGIN_SCREENSHOT_TYPES as Record<string, string>)[extension] ?? null;
}

const httpsUrl = z.string().url().max(2048).refine((value) => value.startsWith("https://"), "Use an https address.");
const tagline = z.string().trim().min(1).max(100);
const platformVersion = z.string().regex(SEMVER, "Use a semantic version.");


// ── Translations ──────────────────────────────────────────────────────────

/**
 * A translation key: a BCP 47 tag as the store and dashboard write it
 * (`bn`, `fr`, `pt-BR`, `zh-Hant-TW`). English is the manifest itself.
 */
export const PLUGIN_TRANSLATION_LOCALE_PATTERN = LANGUAGE_TAG;
/** Languages one app may translate into. */
export const PLUGIN_TRANSLATIONS_MAX = 20;

/** One buyer input's words in another language: its label, help and choice labels by stored value. */
const inputText = (label: number, help: number) => ({
  label: z.string().trim().min(1).max(label).optional(),
  help: z.string().trim().min(1).max(help).optional(),
});
const choiceLabels = (value: number, label: number) => z.record(z.string().min(1).max(value), z.string().trim().min(1).max(label)).optional();
const nameTranslation = z.object({ name: title.optional(), description: z.string().trim().min(1).max(300).optional() }).strict();

/**
 * The manifest's text in another language: the app's name, tagline and
 * description, its pages', cards', actions', widgets' and screens' titles by id, its
 * settings, its objects, custom fields and jobs (the dashboard's language),
 * and its checkout attributes, line inputs and purchase options (the buyer's
 * page language). Anything left out shows in English; a buyer's page falls
 * back through `translationChain()` (its language, then the store's).
 * An app's own screens pick their language from `adminContext(request).locale`,
 * its checkout functions from `input.language`.
 */
const pluginTranslationSchema = z.object({
  name: title.optional(),
  tagline: tagline.optional(),
  description: description.optional(),
  pages: z.record(urlName, title).optional(),
  cards: z.record(key, title).optional(),
  salesChannels: z.record(urlName, title).optional(),
  actions: z.record(key, title).optional(),
  widgets: z.record(key, title).optional(),
  screens: z.record(urlName, title).optional(),
  /** List column titles by id. */
  listColumns: z.record(key, title).optional(),
  /** Order timeline entry titles by kind. */
  timeline: z.record(key, title).optional(),
  /** Page tab titles: page id → tab id → title. */
  tabs: z.record(urlName, z.record(key, title)).optional(),
  /** Settings section titles and descriptions by group id. */
  settingsGroups: z.record(key, z.object({ title: title.optional(), description: description.optional() }).strict()).optional(),
  /** Setting labels, help and option labels by stored value (app settings only). */
  settings: z.record(z.string().regex(PLUGIN_SETTING_KEY, PLUGIN_KEY_RULE), z.object({
    label: z.string().trim().min(1).max(80).optional(),
    help: z.string().trim().min(1).max(280).optional(),
    options: z.record(z.string().min(1).max(64), z.string().trim().min(1).max(80)).optional(),
  }).strict()).optional(),
  /** The providers' names by provider id; a payment provider's name and line at checkout too. */
  providers: z.record(urlName, z.object({ name: title.optional(), checkoutName: title.optional(), checkoutDescription: title.optional() }).strict()).optional(),
  /** Feature names and descriptions by feature id. */
  features: z.record(urlName, pluginFeatureTranslationSchema).optional(),
  /** What a buyer sees at checkout, by key: attributes and line inputs (label, help, choice labels by value) and purchase options (title, description). */
  checkout: z.object({
    attributes: z.record(key, z.object({ ...inputText(120, 500), choices: choiceLabels(500, 120) }).strict()).optional(),
    lineInputs: z.record(key, z.object({
      // A checkbox's label (its agreement) and any help may be long (`APP_LINE_INPUT_TEXT_LIMITS`); other labels stay short (checked below).
      ...inputText(APP_LINE_INPUT_TEXT_LIMITS.agreement, APP_LINE_INPUT_TEXT_LIMITS.help),
      options: choiceLabels(CUSTOMIZATION_LIMITS.optionValueLength, CUSTOMIZATION_LIMITS.labelLength),
      /** A choice's confirmation by option value: its agreement, title and tick box words. */
      confirm: z.record(z.string().min(1).max(CUSTOMIZATION_LIMITS.optionValueLength), z.object({
        text: z.string().trim().min(1).max(LINE_INPUT_CONFIRM_LIMITS.textLength).optional(),
        title: z.string().trim().min(1).max(LINE_INPUT_CONFIRM_LIMITS.labelLength).optional(),
        agree: z.string().trim().min(1).max(LINE_INPUT_CONFIRM_LIMITS.labelLength).optional(),
      }).strict()).optional(),
      /** The bulk actions' labels. */
      bulk: z.object({
        apply: z.string().trim().min(1).max(LINE_INPUT_CONFIRM_LIMITS.labelLength).optional(),
        clear: z.string().trim().min(1).max(LINE_INPUT_CONFIRM_LIMITS.labelLength).optional(),
      }).strict().optional(),
    }).strict()).optional(),
    purchaseOptions: z.record(key, z.object({ title: title.optional(), description: z.string().trim().min(1).max(300).optional() }).strict()).optional(),
  }).strict().optional(),
  /** Object types by type: their name and description, and their fields' by field key. */
  objects: z.record(z.string().max(64), nameTranslation.extend({ fields: z.record(z.string().max(64), nameTranslation).optional() }).strict()).optional(),
  /** Custom field names and descriptions: owner type → field key → text. */
  customFields: z.record(z.string().max(32), z.record(z.string().max(64), nameTranslation)).optional(),
  /** Right names and descriptions by right id. */
  rights: z.record(key, nameTranslation).optional(),
  /** Background job titles by job name. */
  jobs: z.record(key, title).optional(),
  /** What a buyer fills in at an order or account slot (`storefront.extensions[].fields`), by field key; a key at two slots is worded once. */
  storefront: z.object({
    fields: z.record(key, z.object({ ...inputText(120, 500), choices: choiceLabels(500, 120) }).strict()).optional(),
  }).strict().optional(),
}).strict();
export type PluginTranslation = z.infer<typeof pluginTranslationSchema>;

/** What `pluginTranslationIssues` checks a translation against. */
interface TranslatedSurfaces {
  checkout?: {
    attributes: ReadonlyArray<{ key: string; choices?: ReadonlyArray<{ value: string }> }>;
    lineInputs: ReadonlyArray<{ key: string; type?: string; options?: ReadonlyArray<{ value: string; confirm?: unknown }>; bulk?: { apply?: unknown; clear?: unknown } }>;
    purchaseOptions: ReadonlyArray<{ key: string }>;
  } | undefined;
  objects: Readonly<Record<string, { fields: ReadonlyArray<{ key: string }> }>>;
  customFields: ReadonlyArray<{ ownerType: string; key: string }>;
  jobs: ReadonlyArray<{ name: string }>;
  rights?: ReadonlyArray<{ id: string }> | undefined;
  storefront: { extensions: ReadonlyArray<{ fields?: ReadonlyArray<{ key: string; choices?: ReadonlyArray<{ value: string }> }> }> };
}

/** A translation names only the checkout inputs, choices, objects, fields, custom fields, rights and jobs the manifest declares. */
function pluginTranslationIssues(manifest: TranslatedSurfaces, locale: string, translation: PluginTranslation, context: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path: ["translations", locale, ...path], message });
  const inputs = (kind: "attributes" | "lineInputs", choices: "choices" | "options") => {
    const declared = manifest.checkout?.[kind] ?? [];
    for (const [inputKey, text] of Object.entries(translation.checkout?.[kind] ?? {})) {
      const input = declared.find((entry) => entry.key === inputKey) as { choices?: ReadonlyArray<{ value: string }>; options?: ReadonlyArray<{ value: string }> } | undefined;
      if (!input) { issue(["checkout", kind, inputKey], `No checkout ${kind === "attributes" ? "attribute" : "line input"} ${inputKey} to translate.`); continue; }
      const values = new Set((input[choices] ?? []).map((choice) => choice.value));
      for (const value of Object.keys((text as Record<string, Record<string, string> | undefined>)[choices] ?? {})) {
        if (!values.has(value)) issue(["checkout", kind, inputKey, choices, value], `No ${choices === "choices" ? "choice" : "option"} ${value} on ${inputKey} to translate.`);
      }
    }
  };
  inputs("attributes", "choices");
  inputs("lineInputs", "options");
  const asked = manifest.storefront.extensions.flatMap((extension) => extension.fields ?? []);
  for (const [fieldKey, text] of Object.entries(translation.storefront?.fields ?? {})) {
    const own = asked.filter((field) => field.key === fieldKey);
    if (own.length === 0) { issue(["storefront", "fields", fieldKey], `No field ${fieldKey} on an extension to translate.`); continue; }
    for (const value of Object.keys(text.choices ?? {})) {
      if (!own.some((field) => field.choices?.some((choice) => choice.value === value))) issue(["storefront", "fields", fieldKey, "choices", value], `No choice ${value} on ${fieldKey} to translate.`);
    }
  }
  for (const [inputKey, text] of Object.entries(translation.checkout?.lineInputs ?? {})) {
    const input = manifest.checkout?.lineInputs.find((entry) => entry.key === inputKey);
    if (!input) continue;
    if (input.type !== "checkbox" && (text.label?.length ?? 0) > APP_LINE_INPUT_TEXT_LIMITS.label) {
      issue(["checkout", "lineInputs", inputKey, "label"], `A label holds at most ${APP_LINE_INPUT_TEXT_LIMITS.label} characters; only a checkbox's holds ${APP_LINE_INPUT_TEXT_LIMITS.agreement}.`);
    }
    // A confirmation names a choice that has one; a bulk label an action the input declares.
    for (const value of Object.keys(text.confirm ?? {})) {
      if (!input.options?.some((option) => option.value === value && option.confirm)) issue(["checkout", "lineInputs", inputKey, "confirm", value], `No choice ${value} that needs confirmation on ${inputKey} to translate.`);
    }
    for (const action of ["apply", "clear"] as const) {
      if (text.bulk?.[action] !== undefined && !input.bulk?.[action]) issue(["checkout", "lineInputs", inputKey, "bulk", action], `No bulk ${action} on ${inputKey} to translate.`);
    }
  }
  for (const optionKey of Object.keys(translation.checkout?.purchaseOptions ?? {})) {
    if (!manifest.checkout?.purchaseOptions.some((option) => option.key === optionKey)) issue(["checkout", "purchaseOptions", optionKey], `No purchase option ${optionKey} to translate.`);
  }
  for (const [type, text] of Object.entries(translation.objects ?? {})) {
    const object = manifest.objects[type];
    if (!object) { issue(["objects", type], `No object type ${type} to translate.`); continue; }
    for (const field of Object.keys(text.fields ?? {})) {
      if (!object.fields.some((entry) => entry.key === field)) issue(["objects", type, "fields", field], `No field ${field} on ${type} to translate.`);
    }
  }
  for (const [ownerType, fields] of Object.entries(translation.customFields ?? {})) {
    for (const field of Object.keys(fields)) {
      if (!manifest.customFields.some((entry) => entry.ownerType === ownerType && entry.key === field)) issue(["customFields", ownerType, field], `No ${ownerType} custom field ${field} to translate.`);
    }
  }
  for (const id of Object.keys(translation.rights ?? {})) {
    if (!manifest.rights?.some((right) => right.id === id)) issue(["rights", id], `No right ${id} to translate.`);
  }
  for (const name of Object.keys(translation.jobs ?? {})) {
    if (!manifest.jobs.some((job) => job.name === name)) issue(["jobs", name], `No job ${name} to translate.`);
  }
}

// ── Manifest ──────────────────────────────────────────────────────────────

export const pluginManifestSchema = z.object({
  id: z.string().regex(PLUGIN_ID_PATTERN, "Use vendor.name in lowercase."),
  name: title,
  version: z.string().regex(SEMVER, "Use a semantic version."),
  apiVersion: z.enum(SUPPORTED_PLUGIN_API_VERSIONS),
  description,
  author: z.object({ name: title, url: z.string().url().optional(), email: z.string().email().optional() }).strict(),
  homepage: z.string().url().optional(),
  license: z.string().max(64).optional(),

  // Listing: what the Apps page shows before and after install (Shopify App
  // Store and WordPress plugin directory fields). None of it is a capability.
  /** Square SVG or PNG in the plugin package, at most 64 KiB; an SVG may hold no script or outside reference. */
  icon: assetPath(PLUGIN_ICON_TYPES).optional(),
  /** One line under the name; `description` says the rest. */
  tagline: tagline.optional(),
  categories: z.array(z.enum(PLUGIN_CATEGORIES)).max(3).default([]),
  /** PNG, JPEG or WebP images in the plugin package, at most 512 KiB each. */
  screenshots: z.array(assetPath(PLUGIN_SCREENSHOT_TYPES)).max(PLUGIN_SCREENSHOTS_MAX).default([]),
  support: z.object({ url: httpsUrl.optional(), email: z.string().email().max(254).optional() }).strict()
    .refine((support) => support.url !== undefined || support.email !== undefined, "Give a support address or email.")
    .optional(),
  privacyPolicyUrl: httpsUrl.optional(),
  documentationUrl: httpsUrl.optional(),
  changelogUrl: httpsUrl.optional(),
  /** ISO 3166-1 alpha-2 codes of the countries the app serves; left out, it serves every country. */
  countries: z.array(z.string().regex(/^[A-Z]{2}$/, "Use ISO 3166-1 alpha-2 codes, upper case.")).min(1).max(250).optional(),
  /** The oldest Scalius release the app runs on. */
  minPlatformVersion: platformVersion.optional(),

  /**
   * Store data and actions the app asks for (`PLUGIN_SCOPES`): every
   * `ctx.api` call, timeline write and customer message is checked against
   * the approved ones. These are the base scopes; a feature asks for its own
   * when a person turns it on (`features[].scopes`).
   */
  scopes: z.array(scopeName).max(PLUGIN_SCOPE_NAMES.length).default([])
    .refine((scopes) => new Set(scopes).size === scopes.length, "Scopes must be unique."),
  /** What a merchant lets a person do in the app, right by right. */
  rights: z.array(rightSchema).max(PLUGIN_RIGHTS_MAX).optional(),
  /**
   * Object types of other apps the app reads, by full name
   * (`["acme.pos.sessions"]`): `ctx.objects["acme.pos.sessions"]`, never a
   * write. The merchant agrees to each. The merchant's own types (`custom.*`)
   * are the `read_objects` scope.
   */
  readAppObjects: z.array(z.string().refine((name) => parseObjectTypeHandle(name) !== null, "Use the type's full name, <app id>.<type>: \"acme.pos.sessions\".")).min(1).max(PLUGIN_READ_APP_OBJECTS_MAX)
    .refine((names) => new Set(names).size === names.length, "Name each type once.").optional(),
  /** Outbound hosts for `ctx.http.fetch` (none means no network). */
  allowedHosts: z.array(z.string().toLowerCase().regex(PLUGIN_HOST_PATTERN)).max(20).default([]),
  /**
   * The app may also send to addresses the merchant types into a form of its
   * dashboard pages (`ui.hostField`). The store asks the owner about each
   * host in its own dialog; the app can neither ask nor answer for them.
   */
  merchantHosts: z.literal(true).optional(),

  events: z.array(declaredEventSchema).max(40).default([])
    .transform((topics) => topics as EventTopicFilter[]),
  functions: z.array(z.object({
    point: z.enum(PLUGIN_FUNCTION_POINTS),
    /** Lower runs first among plugins at the same point. */
    priority: z.number().int().min(0).max(1000).default(100),
    /**
     * What a throw, timeout or invalid answer does: `skip` leaves the app out
     * (fail open); `block` stops checkout with the store's buyer-safe message
     * (PLUGIN_BLOCKING_FUNCTION_POINTS only).
     */
    onError: z.enum(["skip", "block"]).default("skip"),
    /**
     * The app's own data the function needs (function-reads.ts): records of
     * its declared objects keyed by the buyer, a cart line's SKU or product,
     * a checkout attribute or one hop, and its own custom fields. The host
     * resolves them in the checkout read it already runs and passes them as
     * `input.reads`; a checkout.discounts answer may `commit` new versions of
     * single-key object reads, written with the order in the same atomic
     * batch at the revision the function saw (a spent balance can never be
     * spent twice).
     */
    reads: z.array(functionReadDeclarationSchema).max(FUNCTION_READS_MAX).default([]),
    /**
     * `["paymentMethod"]` fills `cart.paymentMethod` (checkout.discounts and
     * checkout.charges only): checkout then prices the order again whenever
     * the buyer changes how they pay, and an online order placed at that
     * price is paid by that method alone.
     */
    uses: z.array(z.enum(PLUGIN_FUNCTION_USES)).max(PLUGIN_FUNCTION_USES.length).optional(),
  }).strict()).max(PLUGIN_FUNCTION_POINTS.length).default([]),
  /**
   * Providers the app implements, grouped by port (providers/descriptors.ts).
   * Ids are unique within the app; merchants and orders name a provider
   * `<plugin id>:<id>`.
   */
  checkout: z.object({
    attributes: z.array(checkoutAttributeSchema).max(10).refine((fields) => new Set(fields.map((field) => field.key)).size === fields.length, "Attribute keys must be unique.").default([]),
    /**
     * Ways to buy a line the app offers (`<app id>.<key>` in a cart line's
     * `purchaseOptions`): a subscription, a rental, a protection plan. A line
     * carries at most one option of each app, so apps never overwrite each
     * other. Buyer checkout requires the owning app's answer for the line from
     * `cart.line_prices` (a price or an add-on); `checkout.discounts` and
     * `cart.validate` handle discounts and eligibility. A line naming an option
     * no active app declares is refused. Staff orders keep their staff-set prices.
     */
    purchaseOptions: z.array(purchaseOptionDeclarationSchema).max(PURCHASE_OPTIONS_MAX).refine((options) => new Set(options.map((option) => option.key)).size === options.length, "Purchase option keys must be unique.").default([]),
    /**
     * Buyer inputs the app asks for on each cart line, under its own keys
     * `<app id>.<key>` (buyer-ui.ts `lineInputDeclarationSchema`): drawn on the
     * product's buy form beside the merchant's inputs, part of the line, seen
     * by the app's functions and frozen on the order line.
     */
    lineInputs: z.array(lineInputDeclarationSchema).max(LINE_INPUTS_MAX).refine((inputs) => new Set(inputs.map((input) => input.key)).size === inputs.length, "Line input keys must be unique.").default([]),
  }).strict().optional(),
  providers: pluginProvidersSchema,

  routes: z.object({
    /** Dashboard-authenticated (`/api/v1/plugins/<id>/admin/<name>`). */
    admin: z.array(adminRouteSchema).max(40).default([]),
    /** Unauthenticated, rate-limited (`/api/v1/plugins/<id>/public/<name>`). */
    public: z.array(publicRouteSchema).max(20).default([]),
    /** Inbound provider webhooks (`/api/v1/plugins/<id>/webhooks/<name>`), raw body preserved; `methods` defaults to `["POST"]`. */
    webhooks: z.array(webhookRouteSchema).max(10).default([]),
  }).strict().default({ admin: [], public: [], webhooks: [] }),
  cron: z.array(z.object({ name: key, schedule: cronSchedule }).strict()).max(10).default([]),
  /**
   * Background jobs (jobs.ts): long admin actions the app starts with
   * `ctx.jobs.start(name)`, run one step at a time by the platform (one
   * `jobs[name]` handler run per step, right after the request and on the
   * every-minute drain). Declaring one needs no scope: a step runs the app's
   * own code, and every platform call inside it is checked as usual.
   */
  jobs: z.array(z.object({ name: key, title }).strict()).max(PLUGIN_JOBS_MAX).default([]),

  objects: z.record(z.string().regex(OBJECT_TYPE_PATTERN, PLUGIN_OBJECT_TYPE_RULE), objectTypeDeclarationSchema).default({})
    .refine((types) => Object.keys(types).length <= 20, "At most 20 object types."),
  customFields: z.array(customFieldSchema).max(50).default([]),
  /**
   * Versioned data updates of the app's own storage (`migrations` handlers,
   * keyed by version). The platform runs each one once, in order, before the
   * app's next run after an install or update, and records it per app; a
   * rollback never reverses one. Append only: never renumber or remove one.
   */
  migrations: z.array(z.object({
    version: z.number().int().min(1).max(10_000),
    description: z.string().trim().min(1).max(200),
  }).strict()).max(PLUGIN_MIGRATIONS_MAX).default([]),
  /**
   * Sales channels the app sells through (Shopify's sales-channel apps,
   * MARKETS-DESIGN D6): each becomes the channel `<plugin id>:<id>`, on while
   * the app is active. Merchants publish products to it (Products, the
   * product page's Publishing card); the app reads them from
   * `GET /api/v1/admin/settings/sales-channels/<channel id>/products` and
   * follows `product.publication_changed`. Its orders name it.
   */
  salesChannels: z.array(z.object({ id: urlName, name: title }).strict()).max(3).default([])
    .refine((channels) => new Set(channels.map((channel) => channel.id)).size === channels.length, "Sales channel ids must be unique."),
  settings: pluginAppSettingsSchemaSchema.default([]),
  /** Who the app's email and SMS may reach by address (`messaging.recipients`); shown on the consent screen. */
  messaging: messagingSchema.default({ recipients: [] }),
  /**
   * Parts of the app a merchant turns on one at a time (features.ts). Each
   * starts off; turning one on asks consent for its own scopes and hosts, and
   * only then do its providers, routes, jobs, events and surfaces run.
   */
  features: z.array(pluginFeatureSchema).max(PLUGIN_FEATURES_MAX).default([]),
  admin: adminSchema.default({ pages: [], cards: [], actions: [], widgets: [], screens: [], listColumns: [], settingsGroups: [], timeline: [] }),
  storefront: storefrontSchema.default(emptyPluginStorefront),
  /** The dashboard text in other languages (additive; English is the manifest itself). */
  translations: z.record(z.string().regex(PLUGIN_TRANSLATION_LOCALE_PATTERN, "Use a BCP 47 language tag such as bn or pt-BR."), pluginTranslationSchema).optional()
    .refine((translations) => translations === undefined || Object.keys(translations).length <= PLUGIN_TRANSLATIONS_MAX, `Translate into ${PLUGIN_TRANSLATIONS_MAX} languages or fewer.`),

  /** Per-invocation limits, within the platform's ceilings. */
  limits: z.object({
    cpuMs: z.number().int().min(5).max(200).default(50),
    wallMs: z.number().int().min(100).max(30_000).default(10_000),
  }).strict().default({ cpuMs: 50, wallMs: 10_000 }),
}).strict().superRefine((manifest, context) => {
  const featureScopes = new Set(manifest.features.flatMap((feature) => feature.scopes));
  manifest.storefront.pixel?.settings.forEach((key, index) => {
    const field = manifest.settings.find((setting) => setting.key === key);
    if (!field || field.type === "secret") {
      context.addIssue({ code: "custom", path: ["storefront", "pixel", "settings", index], message: "Name one of the app's settings that is not a secret: a pixel's settings reach every buyer's browser." });
    }
  });
  manifest.routes.admin.forEach((route, index) => {
    if (route.scope && !manifest.scopes.includes(route.scope) && !featureScopes.has(route.scope)) {
      context.addIssue({ code: "custom", path: ["routes", "admin", index, "scope"], message: "An admin route scope must be among the app's scopes." });
    }
  });
  manifest.admin.screens.forEach((screen, index) => {
    if (screen.scope && !manifest.scopes.includes(screen.scope) && !featureScopes.has(screen.scope)) {
      context.addIssue({ code: "custom", path: ["admin", "screens", index, "scope"], message: "A screen's scope must be among the app's scopes." });
    }
  });
  const { storeChat } = manifest.admin;
  if (storeChat) {
    if (manifest.settings.find((setting) => setting.key === storeChat.openrouterKey)?.type !== "secret") {
      context.addIssue({ code: "custom", path: ["admin", "storeChat", "openrouterKey"], message: "Name one of the app's secret settings: it holds the OpenRouter key." });
    }
    if (!manifest.allowedHosts.includes(STORE_CHAT_MODEL_HOST)) {
      context.addIssue({ code: "custom", path: ["admin", "storeChat"], message: `The chat's model calls go to ${STORE_CHAT_MODEL_HOST}: list it in allowedHosts, so the merchant agrees to it.` });
    }
  }
  const rightIds = (manifest.rights ?? []).map((right) => right.id);
  manifest.rights?.forEach((right, index) => {
    if (rightIds.indexOf(right.id) !== index) context.addIssue({ code: "custom", path: ["rights", index, "id"], message: `Right ids must be unique: "${right.id}" is there twice.` });
    right.lends?.forEach((scope, scopeIndex) => {
      if (!manifest.scopes.includes(scope) && !featureScopes.has(scope)) {
        context.addIssue({ code: "custom", path: ["rights", index, "lends", scopeIndex], message: `The app can lend only what it has: ask for ${scope} in scopes too.` });
      }
    });
  });
  for (const [path, entries] of [[["routes", "admin"], manifest.routes.admin], [["admin", "screens"], manifest.admin.screens]] as const) {
    entries.forEach((entry, index) => entry.rights?.forEach((id, position) => {
      if (!rightIds.includes(id)) {
        context.addIssue({ code: "custom", path: [...path, index, "rights", position], message: `Right ${id} is not declared. ${rightIds.length > 0 ? `Declared in rights: ${rightIds.join(", ")}.` : `Declare it: rights: [{ id: "${id}", name: "…" }].`}` });
      }
    }));
  }
  manifest.readAppObjects?.forEach((name, index) => {
    const { namespace, type } = parseObjectTypeHandle(name) ?? {};
    const message = namespace === manifest.id ? `${name} is the app's own type: read it with ctx.objects.${type}, and leave it out here.`
      : namespace === OBJECT_MERCHANT_NAMESPACE ? `${name} is the merchant's own type: ask for the read_objects scope and read it with ctx.api.call("objects.list").` : null;
    if (message) context.addIssue({ code: "custom", path: ["readAppObjects", index], message });
  });
  // What a checkout commits with the order it writes at the same moment as every other buyer: a total would make them wait for one row.
  for (const fn of manifest.functions) {
    if (fn.point !== "cart.validate" && fn.point !== "checkout.discounts") continue;
    for (const read of fn.reads) {
      if (!isCustomFieldsRead(read) && !isListRead(read) && manifest.objects[read.object]?.totals) {
        context.addIssue({ code: "custom", path: ["objects", read.object, "totals"], message: `${fn.point} reads ${read.object} by key and may write it with the order, so its totals would make buyers wait for each other. Declare them on a type no checkout function reads by key.` });
      }
    }
  }
  for (const issue of pluginFeatureIssues(manifest)) context.addIssue({ code: "custom", path: issue.path, message: issue.message });
  // Checkout reads an app's purchase options and line inputs with its functions,
  // its storefront extensions or its payment provider (the registrations it
  // loads): ones declared without any are never offered.
  if ((manifest.checkout?.purchaseOptions.length ?? 0) > 0 && manifest.functions.length === 0
    && manifest.storefront.extensions.length === 0 && !manifest.providers.some((provider) => provider.kind === "payment")) {
    context.addIssue({ code: "custom", path: ["checkout", "purchaseOptions"], message: "Purchase options need a checkout function (to price or check them), a storefront extension or a payment provider." });
  }
  if ((manifest.checkout?.lineInputs.length ?? 0) > 0 && manifest.functions.length === 0
    && manifest.storefront.extensions.length === 0 && !manifest.providers.some((provider) => provider.kind === "payment")) {
    context.addIssue({ code: "custom", path: ["checkout", "lineInputs"], message: "Line inputs need a checkout function (to price or check them), a storefront extension or a payment provider." });
  }
  // A line input shown on some products or SKUs names the app's own flag: a
  // storefront-visible boolean product or variant field, which the product
  // page and checkout read.
  manifest.checkout?.lineInputs.forEach((input, index) => {
    for (const owner of ["product", "variant"] as const) {
      const gate = owner === "product" ? input.products : input.variants;
      if (!gate) continue;
      const field = manifest.customFields.find((candidate) => candidate.key === gate.customField && candidate.ownerType === owner);
      if (!field || field.type !== "boolean" || !field.storefrontVisible) {
        context.addIssue({
          code: "custom",
          path: ["checkout", "lineInputs", index, owner === "product" ? "products" : "variants", "customField"],
          message: `Name one of the app's ${owner} custom fields: a boolean with storefrontVisible true.`,
        });
      }
    }
  });
  // A provider receives the buyer data its port carries: the app asks for it
  // (in its base scopes or the provider's feature), so consent names it.
  const providerOwners = pluginFeatureOwners(manifest).providers;
  manifest.providers.forEach((provider, index) => {
    const owner = providerOwners.get(provider.id);
    const asked = new Set<string>([...manifest.scopes, ...(manifest.features.find((feature) => feature.id === owner)?.scopes ?? [])]);
    const missing = providerRequiredScopes(provider.kind).filter((scope) => !asked.has(scope));
    if (missing.length > 0) {
      context.addIssue({
        code: "custom",
        path: ["providers", index],
        message: `A ${provider.kind} provider receives buyer data: ask for ${missing.join(", ")}${owner ? ` in feature ${owner} or the base scopes` : " in scopes"}.`,
      });
    }
  });
  const routes = new Set([...manifest.routes.admin, ...manifest.routes.public].map((route) => route.name));
  const adminRoutes = new Set(manifest.routes.admin.map((route) => route.name));
  const publicRoutes = new Set(manifest.routes.public.map((route) => route.name));
  if (routes.size !== manifest.routes.admin.length + manifest.routes.public.length) {
    context.addIssue({ code: "custom", path: ["routes"], message: "Route names must be unique across admin and public routes." });
  }
  if (new Set(manifest.routes.webhooks.map((route) => route.name)).size !== manifest.routes.webhooks.length) {
    context.addIssue({ code: "custom", path: ["routes", "webhooks"], message: "Webhook route names must be unique." });
  }
  manifest.messaging.recipients.forEach((recipient, index) => {
    const path = ["messaging", "recipients", index];
    const declaration = manifest.objects[recipient.object];
    if (!declaration) {
      context.addIssue({ code: "custom", path: [...path, "object"], message: `Object type ${recipient.object} is not declared.` });
      return;
    }
    const field = declaration.fields.find((entry) => entry.key === recipient.field);
    if (field?.type !== "single_line_text") {
      context.addIssue({ code: "custom", path: [...path, "field"], message: `${recipient.object}.${recipient.field} must be a single_line_text field holding an email address or phone number.` });
    } else if (!objectFieldLookupIndexed(declaration, recipient.field)) {
      context.addIssue({ code: "custom", path: [...path, "field"], message: `Index ${recipient.field} first in ${recipient.object} (or declare it unique) so a message finds its record by index.` });
    }
  });
  if (new Set(manifest.messaging.recipients.map(pluginMessageRecipientKey)).size !== manifest.messaging.recipients.length) {
    context.addIssue({ code: "custom", path: ["messaging", "recipients"], message: "Message recipients must be unique." });
  }
  const needAdminRoute = (path: (string | number)[], route: string) => {
    if (!adminRoutes.has(route)) context.addIssue({ code: "custom", path, message: `Admin route ${route} is not declared.` });
  };
  manifest.admin.pages.forEach((page, index) => {
    needAdminRoute(["admin", "pages", index, "route"], page.route);
    if (!page.tabs) return;
    page.tabs.forEach((tab, tabIndex) => needAdminRoute(["admin", "pages", index, "tabs", tabIndex, "route"], tab.route));
    if (new Set(page.tabs.map((tab) => tab.id)).size !== page.tabs.length) {
      context.addIssue({ code: "custom", path: ["admin", "pages", index, "tabs"], message: "Tab ids must be unique." });
    }
    if (!page.tabs.some((tab) => tab.route === page.route)) {
      context.addIssue({ code: "custom", path: ["admin", "pages", index, "route"], message: "A page with tabs draws one of them: use a tab's route." });
    }
  });
  manifest.admin.cards.forEach((card, index) => needAdminRoute(["admin", "cards", index, "route"], card.route));
  manifest.admin.actions.forEach((action, index) => needAdminRoute(["admin", "actions", index, "route"], action.route));
  manifest.admin.widgets.forEach((widget, index) => needAdminRoute(["admin", "widgets", index, "route"], widget.route));
  for (const [locale, translation] of Object.entries(manifest.translations ?? {})) {
    for (const surface of ["pages", "cards", "actions", "widgets", "screens", "listColumns"] as const) {
      const declared = new Set(manifest.admin[surface].map((entry) => entry.id));
      for (const id of Object.keys(translation[surface] ?? {})) {
        if (!declared.has(id)) {
          context.addIssue({ code: "custom", path: ["translations", locale, surface, id], message: `No admin ${surface.slice(0, -1)} ${id} to translate.` });
        }
      }
    }
    const timelineKinds = new Set(manifest.admin.timeline.map((entry) => entry.kind));
    for (const kind of Object.keys(translation.timeline ?? {})) {
      if (!timelineKinds.has(kind)) context.addIssue({ code: "custom", path: ["translations", locale, "timeline", kind], message: `No timeline kind ${kind} to translate.` });
    }
    const salesChannelIds = new Set(manifest.salesChannels.map((channel) => channel.id));
    for (const id of Object.keys(translation.salesChannels ?? {})) {
      if (!salesChannelIds.has(id)) context.addIssue({ code: "custom", path: ["translations", locale, "salesChannels", id], message: `No sales channel ${id} to translate.` });
    }
    for (const [pageId, tabs] of Object.entries(translation.tabs ?? {})) {
      const page = manifest.admin.pages.find((entry) => entry.id === pageId);
      for (const tabId of Object.keys(tabs)) {
        if (!page?.tabs?.some((tab) => tab.id === tabId)) {
          context.addIssue({ code: "custom", path: ["translations", locale, "tabs", pageId, tabId], message: `No tab ${tabId} on page ${pageId} to translate.` });
        }
      }
    }
    const featureIds = new Set(manifest.features.map((feature) => feature.id));
    for (const id of Object.keys(translation.features ?? {})) {
      if (!featureIds.has(id)) context.addIssue({ code: "custom", path: ["translations", locale, "features", id], message: `No feature ${id} to translate.` });
    }
    for (const [id, text] of Object.entries(translation.providers ?? {})) {
      const provider = manifest.providers.find((entry) => entry.id === id);
      if (!provider) context.addIssue({ code: "custom", path: ["translations", locale, "providers", id], message: `No provider ${id} to translate.` });
      else if (provider.kind !== "payment" && (text.checkoutName !== undefined || text.checkoutDescription !== undefined)) {
        context.addIssue({ code: "custom", path: ["translations", locale, "providers", id], message: "Only a payment provider has words at checkout." });
      }
    }
    const groups = new Set(manifest.admin.settingsGroups.map((group) => group.id));
    for (const id of Object.keys(translation.settingsGroups ?? {})) {
      if (!groups.has(id)) context.addIssue({ code: "custom", path: ["translations", locale, "settingsGroups", id], message: `No settings group ${id} to translate.` });
    }
    pluginTranslationIssues(manifest, locale, translation, context);
    for (const [key, text] of Object.entries(translation.settings ?? {})) {
      const field = manifest.settings.find((entry) => entry.key === key);
      const path = ["translations", locale, "settings", key];
      if (!field) {
        context.addIssue({ code: "custom", path, message: `No setting ${key} to translate.` });
      } else if (text.options !== undefined) {
        if (field.type !== "select" && field.type !== "multiselect") {
          context.addIssue({ code: "custom", path: [...path, "options"], message: "Only select and multiselect settings have option labels." });
        } else {
          for (const value of Object.keys(text.options)) {
            if (!field.options.some((option) => option.value === value)) context.addIssue({ code: "custom", path: [...path, "options", value], message: `No option ${value} on setting ${key} to translate.` });
          }
        }
      }
    }
  }
  const collections = new Set(Object.keys(manifest.objects));
  // `ctx.objects.batch` is the atomic multi-record write.
  if (collections.has("batch")) {
    context.addIssue({ code: "custom", path: ["objects", "batch"], message: "\"batch\" is reserved: name the collection something else." });
  }
  // Sections and components: public settings the storefront module resolves at the edge.
  const components = [
    ...manifest.storefront.sections.map((surface, index) => ({ settings: surface.settings, path: ["storefront", "sections", index] as (string | number)[], reads: true })),
    ...manifest.storefront.components.map((surface, index) => ({ settings: surface.settings, path: ["storefront", "components", index] as (string | number)[], reads: false })),
  ];
  const storefrontOnly = new Set<string>(PLUGIN_STOREFRONT_SETTING_TYPES);
  // A read of the app's own type names a declared storefront type, filtered by fields that lead its indexes.
  for (const [path, reads] of [
    ...manifest.storefront.sections.map((surface, index) => [["storefront", "sections", index], surface.reads] as const),
    ...manifest.storefront.components.map((surface, index) => [["storefront", "components", index], surface.reads] as const),
  ]) {
    reads.forEach((read, readIndex) => {
      for (const issue of ownObjectReadIssues(manifest, read)) context.addIssue({ code: "custom", path: [...path, "reads", readIndex, ...issue.path], message: issue.message });
    });
  }
  for (const { settings, path, reads } of components) {
    settings.forEach((field, fieldIndex) => {
      if (field.type === "secret") {
        context.addIssue({ code: "custom", path: [...path, "settings", fieldIndex, "type"], message: "Storefront settings are public: keep secrets in the app's settings." });
      }
      if (field.group !== undefined) {
        context.addIssue({ code: "custom", path: [...path, "settings", fieldIndex, "group"], message: "Groups are for the app's own settings." });
      }
      // A component draws from its slot's data alone: no media or catalog read.
      if (!reads && settingNeedsRead(field)) {
        context.addIssue({ code: "custom", path: [...path, "settings", fieldIndex, "type"], message: "A component's settings cannot name images or products (ship images in the app's public files)." });
      }
    });
  }
  manifest.settings.forEach((field, index) => {
    if (storefrontOnly.has(field.type)) {
      context.addIssue({ code: "custom", path: ["settings", index, "type"], message: `${field.type} settings are for storefront components, not the app's own settings.` });
    }
    if (field.public && field.type === "secret") {
      context.addIssue({ code: "custom", path: ["settings", index, "public"], message: "A secret is never public." });
    }
  });
  // `public` and `translatable` are the app's own settings' (a component's settings are already public, and the theme translates them).
  for (const [path, settings] of [
    ...components.map(({ settings, path }) => [path, settings] as const),
    ...manifest.storefront.skins.map((skin, index) => [["storefront", "skins", index], skin.settings] as const),
  ]) {
    settings.forEach((field, fieldIndex) => {
      for (const flag of ["public", "translatable"] as const) {
        if ((field as Record<string, unknown>)[flag] !== undefined) context.addIssue({ code: "custom", path: [...path, "settings", fieldIndex, flag], message: `${flag} is for the app's own settings.` });
      }
    });
  }
  // A line input's merchant words name a text setting of the app without a
  // default (the manifest's text and its translations are the default) that
  // fits where it goes.
  manifest.checkout?.lineInputs.forEach((input, index) => {
    const texts: Array<{ setting: string | undefined; path: (string | number)[]; limit: number }> = [
      { setting: input.labelSetting, path: ["labelSetting"], limit: input.type === "checkbox" ? APP_LINE_INPUT_TEXT_LIMITS.agreement : APP_LINE_INPUT_TEXT_LIMITS.label },
      { setting: input.helpSetting, path: ["helpSetting"], limit: APP_LINE_INPUT_TEXT_LIMITS.help },
      ...(input.options ?? []).flatMap((option, optionIndex) => [
        { setting: option.labelSetting, path: ["options", optionIndex, "labelSetting"], limit: APP_LINE_INPUT_TEXT_LIMITS.optionLabel },
        // A choice's confirmation: the agreement and its framing words.
        { setting: option.confirm?.textSetting, path: ["options", optionIndex, "confirm", "textSetting"], limit: LINE_INPUT_CONFIRM_LIMITS.textLength },
        { setting: option.confirm?.titleSetting, path: ["options", optionIndex, "confirm", "titleSetting"], limit: LINE_INPUT_CONFIRM_LIMITS.labelLength },
        { setting: option.confirm?.agreeSetting, path: ["options", optionIndex, "confirm", "agreeSetting"], limit: LINE_INPUT_CONFIRM_LIMITS.labelLength },
      ]),
    ];
    for (const text of texts) {
      if (text.setting === undefined) continue;
      const field = manifest.settings.find((candidate) => candidate.key === text.setting);
      const message = !field || (field.type !== "text" && field.type !== "textarea")
        ? "Name one of the app's text or textarea settings."
        : field.default !== undefined
          ? "Leave the setting without a default: the line input's own text is its default."
          : field.maxLength > text.limit
            ? `Give the setting a maxLength of at most ${text.limit}.`
            : null;
      if (message) context.addIssue({ code: "custom", path: ["checkout", "lineInputs", index, ...text.path], message });
    }
    // A decision the merchant turns on names one of the app's boolean settings.
    const required = input.decision?.requiredSetting;
    if (required !== undefined && manifest.settings.find((candidate) => candidate.key === required)?.type !== "boolean") {
      context.addIssue({ code: "custom", path: ["checkout", "lineInputs", index, "decision", "requiredSetting"], message: "Name one of the app's boolean settings." });
    }
  });
  manifest.storefront.skins.forEach((skin, index) => {
    skin.settings.forEach((field, fieldIndex) => {
      const path = ["storefront", "skins", index, "settings", fieldIndex];
      if (field.type === "secret") context.addIssue({ code: "custom", path: [...path, "type"], message: "Storefront settings are public: keep secrets in the app's settings." });
      if (field.group !== undefined) context.addIssue({ code: "custom", path: [...path, "group"], message: "Groups are for the app's own settings." });
      // A skin draws from its unit's projection alone: no catalog read. A unit
      // skin's top-level images come with the layout read (bounded in all by
      // STOREFRONT_SKIN_IMAGES_MAX); a section skin's settings resolve at the
      // edge without any read.
      const unitImage = field.type === "image" && !skin.target.startsWith(STOREFRONT_SECTION_SKIN_PREFIX);
      if (settingNeedsRead(field) && !unitImage) {
        context.addIssue({ code: "custom", path: [...path, "type"], message: skin.target.startsWith(STOREFRONT_SECTION_SKIN_PREFIX)
          ? "A section skin's settings cannot name images or products (ship images in the app's public files)."
          : "A skin's settings cannot name products, or images inside a list (use image settings, or ship images in the app's public files)." });
      }
    });
    const images = skin.settings.filter((field) => field.type === "image").length;
    if (images > STOREFRONT_COMPONENT_LIMITS.skinImages) {
      context.addIssue({ code: "custom", path: ["storefront", "skins", index, "settings"], message: `A skin may have at most ${STOREFRONT_COMPONENT_LIMITS.skinImages} image settings.` });
    }
  });
  manifest.storefront.components.forEach((component, index) => {
    if (component.targets.includes("page") && !manifest.storefront.proxy) {
      context.addIssue({ code: "custom", path: ["storefront", "components", index, "targets"], message: "A page component is drawn for the app's proxy routes: turn on storefront.proxy." });
    }
  });
  manifest.routes.public.forEach((route, index) => {
    if (route.needs && !manifest.storefront.proxy) {
      context.addIssue({ code: "custom", path: ["routes", "public", index, "needs"], message: "A buyer proves an order or a sign-in on the store's own pages alone: turn on storefront.proxy." });
    }
    if (route.files && !route.needs) {
      context.addIssue({ code: "custom", path: ["routes", "public", index, "files"], message: "The store keeps a file only for a person it knows: add needs: \"customer\" or needs: \"order\"." });
    }
    if (route.files && !route.methods.includes("POST")) {
      context.addIssue({ code: "custom", path: ["routes", "public", index, "files"], message: "A form sends its files with POST: add it to methods." });
    }
  });
  if (manifest.storefront.proxy && publicRoutes.size === 0) {
    context.addIssue({ code: "custom", path: ["storefront", "proxy"], message: "The storefront proxy needs at least one public route." });
  }
  const unique = (values: string[], path: (string | number)[], what: string) => {
    const twice = values.find((value, index) => values.indexOf(value) !== index);
    if (twice !== undefined) context.addIssue({ code: "custom", path, message: `${what} must be unique: "${twice}" is there twice.` });
  };
  unique(manifest.functions.map((fn) => fn.point), ["functions"], "Function points");
  manifest.migrations.forEach((migration, index) => {
    const previous = manifest.migrations[index - 1];
    if (previous && migration.version <= previous.version) {
      context.addIssue({ code: "custom", path: ["migrations", index, "version"], message: "Migration versions must increase." });
    }
  });
  unique(manifest.categories, ["categories"], "Categories");
  unique(manifest.screenshots, ["screenshots"], "Screenshots");
  unique(manifest.countries ?? [], ["countries"], "Countries");
  if (manifest.minPlatformVersion && comparePluginVersions(SCALIUS_PLATFORM_VERSION, manifest.minPlatformVersion) < 0) {
    context.addIssue({
      code: "custom",
      path: ["minPlatformVersion"],
      message: `Needs Scalius ${manifest.minPlatformVersion} or later; this is ${SCALIUS_PLATFORM_VERSION}.`,
    });
  }
  manifest.functions.forEach((fn, index) => {
    if (fn.onError === "block" && !(PLUGIN_BLOCKING_FUNCTION_POINTS as readonly string[]).includes(fn.point)) {
      context.addIssue({ code: "custom", path: ["functions", index, "onError"], message: `Only ${PLUGIN_BLOCKING_FUNCTION_POINTS.join(", ")} may block checkout.` });
    }
    if (fn.uses?.includes("paymentMethod") && !(PAYMENT_METHOD_FUNCTION_POINTS as readonly string[]).includes(fn.point)) {
      context.addIssue({ code: "custom", path: ["functions", index, "uses"], message: `Only ${PAYMENT_METHOD_FUNCTION_POINTS.join(" and ")} may use the payment method: leave uses out here.` });
    }
    for (const issue of functionReadIssues(fn.reads, {
      id: manifest.id,
      objects: manifest.objects,
      customFields: manifest.customFields,
      attributes: (manifest.checkout?.attributes ?? []).map((attribute) => attribute.key),
      lineInputs: (manifest.checkout?.lineInputs ?? []).map((input) => input.key),
    }, { point: fn.point })) context.addIssue({ code: "custom", path: ["functions", index, "reads", ...issue.path], message: issue.message });
  });
  unique(manifest.providers.map((provider) => provider.id), ["providers"], "Provider ids");
  const settingKeys = new Set(manifest.settings.map((field) => field.key));
  manifest.providers.forEach((provider, index) => {
    for (const key of provider.settings ?? []) {
      if (!settingKeys.has(key)) {
        context.addIssue({ code: "custom", path: ["providers", index, "settings"], message: `Setting ${key} is not declared in settings.` });
      }
    }
    // An app's own chat channel is `<app id>:<key>` on the wire, within the channel id's bound.
    if (provider.kind === "messaging") {
      (provider.customChannels ?? []).forEach((channel, channelIndex) => {
        if (`${manifest.id}:${channel.key}`.length > MESSAGING_CHANNEL_ID_MAX) {
          context.addIssue({
            code: "custom",
            path: ["providers", index, "customChannels", channelIndex, "key"],
            message: `${manifest.id}:${channel.key} is longer than ${MESSAGING_CHANNEL_ID_MAX} characters; use a shorter key.`,
          });
        }
      });
    }
    // A pay-later method is offered only when its app allows it for the buyer.
    if (provider.kind === "payment" && provider.flow === "deferred" && !manifest.functions.some((fn) => fn.point === "checkout.payment_methods")) {
      context.addIssue({
        code: "custom",
        path: ["providers", index, "flow"],
        message: "A deferred payment provider is offered only when the app's checkout.payment_methods function allows it: declare that function.",
      });
    }
    if (provider.environmentSetting !== undefined) {
      const field = manifest.settings.find((candidate) => candidate.key === provider.environmentSetting);
      const values = field?.type === "select" ? field.options.map((option) => option.value).sort().join(",") : "";
      if (values !== "live,sandbox") {
        context.addIssue({ code: "custom", path: ["providers", index, "environmentSetting"], message: `Setting ${provider.environmentSetting} must be a select of sandbox and live.` });
      }
    }
  });
  unique(manifest.admin.settingsGroups.map((group) => group.id), ["admin", "settingsGroups"], "Settings group ids");
  const providerIds = new Set(manifest.providers.map((provider) => provider.id));
  manifest.admin.settingsGroups.forEach((group, index) => {
    if (providerIds.has(group.id)) {
      context.addIssue({ code: "custom", path: ["admin", "settingsGroups", index, "id"], message: `${group.id} is a provider id: provider fields join their provider with group: "${group.id}".` });
    }
  });
  const groupIds = new Set(manifest.admin.settingsGroups.map((group) => group.id));
  manifest.settings.forEach((field, index) => {
    if (field.group !== undefined && !groupIds.has(field.group) && !providerIds.has(field.group)) {
      context.addIssue({ code: "custom", path: ["settings", index, "group"], message: `Group ${field.group} is neither a settings group nor a provider id.` });
    }
  });
  unique(manifest.cron.map((job) => job.name), ["cron"], "Cron names");
  unique(manifest.jobs.map((job) => job.name), ["jobs"], "Job names");
  unique(manifest.customFields.map((field) => `${field.ownerType}:${field.key}`), ["customFields"], "Custom field keys");
  unique(manifest.admin.listColumns.map((column) => `${column.target}:${column.id}`), ["admin", "listColumns"], "List column ids");
  manifest.admin.listColumns.forEach((column, index) => {
    const path = ["admin", "listColumns", index];
    if (column.source.kind === "customField") {
      const key = column.source.key;
      if (!manifest.customFields.some((field) => field.ownerType === column.target && field.key === key)) {
        context.addIssue({ code: "custom", path: [...path, "source", "key"], message: `Custom field ${column.target}.${key} is not declared.` });
      }
      if (column.filterable) context.addIssue({ code: "custom", path: [...path, "filterable"], message: "Only a object field an index leads can filter a list." });
      return;
    }
    const collection = manifest.objects[column.source.object];
    if (!collection) {
      context.addIssue({ code: "custom", path: [...path, "source", "object"], message: `Object type ${column.source.object} is not declared.` });
      return;
    }
    const field = column.source.field;
    const leads = collection.indexes.some((entry) => (Array.isArray(entry) ? entry[0] : entry) === field);
    if (column.filterable && !leads) {
      context.addIssue({ code: "custom", path: [...path, "filterable"], message: `Index ${field} first in collection ${column.source.object} to filter by it.` });
    }
  });
  unique(manifest.storefront.sections.map((section) => section.type), ["storefront", "sections"], "Section types");
  unique(manifest.storefront.skins.map((skin) => skin.id), ["storefront", "skins"], "Skin ids");
  unique(manifest.storefront.templates.map((template) => template.id), ["storefront", "templates"], "Template ids");
  manifest.storefront.templates.forEach((template, index) => {
    for (const [device, path] of Object.entries(template.pictures ?? {})) {
      if (!manifest.screenshots.includes(path)) context.addIssue({ code: "custom", path: ["storefront", "templates", index, "pictures", device], message: `${path} is not one of the app's screenshots: a template's picture is one of them.` });
    }
  });
  unique(manifest.storefront.pagePresets.map((preset) => preset.id), ["storefront", "pagePresets"], "Page preset ids");
  unique(manifest.storefront.islands.map((island) => island.name), ["storefront", "islands"], "Island names");
  unique(manifest.storefront.connect, ["storefront", "connect"], "Connect hosts");
  unique(manifest.storefront.components.map((component) => component.type), ["storefront", "components"], "Component types");
  unique(manifest.storefront.extensions.map((extension) => extension.target), ["storefront", "extensions"], "Extension targets");
  const extensionReads = new Map<string, string>();
  manifest.storefront.extensions.forEach((extension, index) => {
    for (const issue of functionReadIssues(extension.reads, {
      id: manifest.id,
      objects: manifest.objects,
      customFields: manifest.customFields,
      attributes: (manifest.checkout?.attributes ?? []).map((attribute) => attribute.key),
      lineInputs: (manifest.checkout?.lineInputs ?? []).map((input) => input.key),
    }, { slot: extension.target })) context.addIssue({ code: "custom", path: ["storefront", "extensions", index, "reads", ...issue.path], message: issue.message });
    extension.reads.forEach((read, readIndex) => {
      const declared = JSON.stringify(read);
      const before = extensionReads.get(read.as);
      if (before !== undefined && before !== declared) {
        context.addIssue({ code: "custom", path: ["storefront", "extensions", index, "reads", readIndex, "as"], message: `Read ${read.as} is declared differently by another extension: one name, one read.` });
      }
      extensionReads.set(read.as, declared);
    });
  });
  if (extensionReads.size > FUNCTION_READS_MAX) {
    context.addIssue({ code: "custom", path: ["storefront", "extensions"], message: `An app's extensions declare at most ${FUNCTION_READS_MAX} reads together.` });
  }
  unique([...manifest.admin.pages, ...manifest.admin.cards, ...manifest.admin.actions, ...manifest.admin.widgets, ...manifest.admin.screens].map((item) => item.id), ["admin"], "Admin ids (pages, cards, actions, widgets and screens share one list)");
});

export type PluginManifestInput = z.input<typeof pluginManifestSchema>;
export type PluginManifest = z.output<typeof pluginManifestSchema>;

export function parsePluginManifest(value: unknown):
  | { ok: true; manifest: PluginManifest }
  | { ok: false; issues: Array<{ path: string; message: string }> } {
  const result = pluginManifestSchema.safeParse(value, { error: nameKnownKeys });
  if (result.success) return { ok: true, manifest: result.data };
  return {
    ok: false,
    issues: result.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.join(".") || "(root)", message: issue.message })),
  };
}

/**
 * Whether this platform can run a manifest, before the full parse: the
 * plugin API version it was built for (`apiVersion`, one of
 * `SUPPORTED_PLUGIN_API_VERSIONS`) and the oldest platform release it needs
 * (`minPlatformVersion`). Install, activation and update refuse an
 * incompatible manifest (the parse refuses it too); the Apps page shows why.
 */
export function pluginCompatibility(value: unknown):
  | { ok: true }
  | { ok: false; reason: "api_version" | "platform_version"; message: string } {
  const raw = (typeof value === "object" && value !== null ? value : {}) as { apiVersion?: unknown; minPlatformVersion?: unknown };
  if (typeof raw.apiVersion !== "string" || !(SUPPORTED_PLUGIN_API_VERSIONS as readonly string[]).includes(raw.apiVersion)) {
    return {
      ok: false,
      reason: "api_version",
      message: `Built for plugin API ${typeof raw.apiVersion === "string" ? raw.apiVersion : "(none)"}; this Scalius supports ${SUPPORTED_PLUGIN_API_VERSIONS.join(", ")}.`,
    };
  }
  if (typeof raw.minPlatformVersion === "string" && SEMVER.test(raw.minPlatformVersion) && comparePluginVersions(SCALIUS_PLATFORM_VERSION, raw.minPlatformVersion) < 0) {
    return {
      ok: false,
      reason: "platform_version",
      message: `Needs Scalius ${raw.minPlatformVersion} or later; this is ${SCALIUS_PLATFORM_VERSION}.`,
    };
  }
  return { ok: true };
}

// ── Consent ───────────────────────────────────────────────────────────────

/**
 * Everything a manifest asks for, grouped for the consent screen. A grant
 * records exactly this; an update whose `grantKey` differs needs approval
 * again. Every dimension is always present; a dimension added later has a
 * default (an empty list or `false`) that a stored grant without it reads as,
 * and `pluginGrantKey` leaves defaults out, so adding one never changes an
 * existing grant's key.
 */
export interface PluginGrantRequest {
  /** Access scopes (`PLUGIN_SCOPES`). */
  scopes: PluginScope[];
  allowedHosts: string[];
  events: EventTopicFilter[];
  functions: PluginFunctionPoint[];
  /** UI slots of the buyer's own pages the app shows content in (`storefront.extensions`). */
  extensions: StorefrontUiSlot[];
  /** Function points where the app may pause checkout when it cannot answer (`onError: "block"`). */
  blockingFunctions: PluginFunctionPoint[];
  providers: PluginProviderKind[];
  publicRoutes: boolean;
  storefrontScripts: string[];
  storefrontSurfaces: boolean;
  customFieldOwners: string[];
  /** Runs code on the storefront: a storefront module (sections, components, skins), client islands or a stylesheet. */
  storefrontCode: boolean;
  /** Hosts the app's islands reach from the buyer's browser. */
  storefrontConnect: string[];
  /** Runs its own code in full screens of the dashboard (`admin.screens`), each in a sealed frame. */
  adminScreens: boolean;
  /** Runs a pixel (`storefront.pixel`) that hears buyer events on every page, checkout included, in a sandboxed frame. */
  storefrontPixel: boolean;
  /**
   * Draws its header or footer skin on the buyer's own pages (`buyerPages`:
   * the account, the receipt, order tracking), rebuilt inert inside a shadow
   * root: no app code runs there and nothing it draws takes input.
   */
  storefrontBuyerPages: boolean;
  /** The features turned on (`manifest.features`), sorted. Everything else already includes these features' parts. */
  features: string[];
  /** Object fields whose addresses the app may email or text (`messaging.recipients`, `<object>.<field>`). */
  messageRecipients: string[];
  /** Admin routes that also answer the app's own devices outside the dashboard (`external`): each one more way in, approved by name. */
  deviceRoutes: string[];
  /** Asks buyers for files (a checkout attribute or line input of type `file`, or a form on one of its pages): it receives them. */
  buyerFiles: boolean;
  /**
   * Buyer questions an order cannot be placed without (`pluginRequiredQuestions`):
   * each one can stop every checkout, so each is approved by name.
   */
  requiredQuestions: string[];
  /** Scopes the app's admin routes may use for a person given a right by name (`rights[].lends`), each `<right>.<scope>`. */
  lentScopes: string[];
  /** Other apps' object types the app reads (`readAppObjects`), by full name. */
  readAppObjects: string[];
  /** Sends to addresses the merchant types, each host agreed to on its own (`merchantHosts`). */
  merchantHosts: boolean;
}

/** One buyer question an order cannot be placed without. */
export interface PluginRequiredQuestion {
  /** `attribute.<key>` (a `required` checkout attribute) or `line.<key>` (a line input with a `decision`). */
  id: string;
  label: string;
}

/** The buyer questions the manifest says an order cannot be placed without. */
export function pluginRequiredQuestions(manifest: Pick<PluginManifest, "checkout">): PluginRequiredQuestion[] {
  return [
    ...(manifest.checkout?.attributes ?? []).filter((field) => field.required).map((field) => ({ id: `attribute.${field.key}`, label: field.label })),
    ...(manifest.checkout?.lineInputs ?? []).filter((input) => input.decision).map((input) => ({ id: `line.${input.key}`, label: input.label })),
  ];
}

/** The list dimensions of a grant request, in key order. */
export const PLUGIN_GRANT_LIST_DIMENSIONS = [
  "allowedHosts", "blockingFunctions", "customFieldOwners", "deviceRoutes", "events", "extensions", "features", "functions",
  "lentScopes", "messageRecipients", "providers", "readAppObjects", "requiredQuestions", "scopes", "storefrontConnect", "storefrontScripts",
] as const satisfies ReadonlyArray<keyof PluginGrantRequest>;
/** The flag dimensions of a grant request, in key order. */
export const PLUGIN_GRANT_FLAG_DIMENSIONS = ["adminScreens", "buyerFiles", "merchantHosts", "publicRoutes", "storefrontBuyerPages", "storefrontCode", "storefrontPixel", "storefrontSurfaces"] as const satisfies ReadonlyArray<keyof PluginGrantRequest>;

/** Whether an app's function at `point` prices by how the buyer pays (`uses: ["paymentMethod"]`). */
export function functionUsesPaymentMethod(manifest: Pick<PluginManifest, "functions">, point: string): boolean {
  return manifest.functions.some((fn) => fn.point === point && fn.uses?.includes("paymentMethod") === true);
}

/** A grant request with every dimension at its default (asks for nothing). */
export function emptyPluginGrantRequest(): PluginGrantRequest {
  return {
    scopes: [], allowedHosts: [], events: [], functions: [], extensions: [], blockingFunctions: [], providers: [],
    publicRoutes: false, storefrontScripts: [], storefrontSurfaces: false, customFieldOwners: [],
    storefrontCode: false, storefrontConnect: [], storefrontPixel: false, storefrontBuyerPages: false, adminScreens: false, features: [], messageRecipients: [],
    deviceRoutes: [], buyerFiles: false, requiredQuestions: [], lentScopes: [], readAppObjects: [], merchantHosts: false,
  };
}

/**
 * What the app asks for with `features` on (default: none, the base). Pass the
 * manifest as declared, or the running manifest with the same features it
 * runs with (`pluginManifestWithFeatures` is idempotent for a given set).
 */
export function pluginGrantRequest(declared: PluginManifest, features: Iterable<string> = []): PluginGrantRequest {
  const sorted = <T extends string>(values: Iterable<T>) => [...new Set(values)].sort();
  const wanted = new Set(features);
  const enabled = sorted(declared.features.map((feature) => feature.id).filter((id) => wanted.has(id)));
  const manifest = pluginManifestWithFeatures(declared, enabled);
  return {
    scopes: sorted(manifest.scopes),
    allowedHosts: sorted(manifest.allowedHosts),
    events: sorted(manifest.events),
    functions: sorted(manifest.functions.map((fn) => fn.point)),
    extensions: sorted(manifest.storefront.extensions.map((extension) => extension.target)),
    blockingFunctions: sorted(manifest.functions.filter((fn) => fn.onError === "block").map((fn) => fn.point)),
    providers: sorted(manifest.providers.map((provider) => provider.kind)),
    publicRoutes: manifest.routes.public.length > 0 || manifest.routes.webhooks.length > 0 || manifest.storefront.proxy,
    storefrontScripts: sorted(manifest.storefront.scripts.map((script) => new URL(script.src).host)),
    storefrontSurfaces: manifest.storefront.sections.length > 0 || manifest.storefront.components.length > 0
      || manifest.storefront.head || manifest.storefront.skins.length > 0,
    customFieldOwners: sorted(manifest.customFields.map((field) => field.ownerType)),
    storefrontCode: pluginHasStorefrontModule(manifest.storefront) || manifest.storefront.islands.length > 0
      || Boolean(manifest.storefront.stylesheet),
    storefrontConnect: sorted(manifest.storefront.connect),
    adminScreens: manifest.admin.screens.length > 0,
    storefrontPixel: manifest.storefront.pixel !== undefined,
    storefrontBuyerPages: manifest.storefront.skins.some((skin) => skin.buyerPages === true && (skin.target === "header" || skin.target === "footer")),
    features: enabled,
    messageRecipients: sorted(manifest.messaging.recipients.map(pluginMessageRecipientKey)),
    deviceRoutes: sorted(manifest.routes.admin.filter((route) => route.external).map((route) => route.name)),
    buyerFiles: (manifest.checkout?.attributes ?? []).some((field) => field.type === "file")
      || (manifest.checkout?.lineInputs ?? []).some((input) => input.type === "file")
      || manifest.routes.public.some((route) => route.files !== undefined),
    requiredQuestions: sorted(pluginRequiredQuestions(manifest).map((question) => question.id)),
    // A scope only an off feature brings is not the app's yet, so it is not lent yet either.
    lentScopes: sorted((manifest.rights ?? []).flatMap((right) => (right.lends ?? []).filter((scope) => manifest.scopes.includes(scope)).map((scope) => pluginLentScopeKey(right.id, scope)))),
    readAppObjects: sorted(manifest.readAppObjects ?? []),
    merchantHosts: manifest.merchantHosts === true,
  };
}

/** The version prefix of `pluginGrantKey`: bumped only when the canonical form itself changes. */
export const PLUGIN_GRANT_KEY_VERSION = "g1";

/**
 * A stable key of a grant request: equal keys need no new approval.
 * `g1:` + canonical JSON: dimensions in name order, lists sorted and
 * de-duplicated, and every dimension at its default left out. A new
 * dimension therefore leaves every existing key as it was.
 */
export function pluginGrantKey(request: PluginGrantRequest): string {
  const canonical: Record<string, unknown> = {};
  const dimensions = [...PLUGIN_GRANT_LIST_DIMENSIONS, ...PLUGIN_GRANT_FLAG_DIMENSIONS].sort();
  for (const dimension of dimensions) {
    const value = (request as unknown as Record<string, unknown>)[dimension];
    if (Array.isArray(value)) {
      const list = [...new Set(value.map(String))].sort();
      if (list.length > 0) canonical[dimension] = list;
    } else if (value === true) {
      canonical[dimension] = true;
    }
  }
  return `${PLUGIN_GRANT_KEY_VERSION}:${JSON.stringify(canonical)}`;
}

/** Whether `next` asks for anything `granted` did not (a narrower update needs no approval). */
export function pluginGrantExpands(granted: PluginGrantRequest, next: PluginGrantRequest): boolean {
  const additions = pluginGrantAdditions(granted, next);
  return PLUGIN_GRANT_LIST_DIMENSIONS.some((dimension) => additions[dimension].length > 0)
    || PLUGIN_GRANT_FLAG_DIMENSIONS.some((dimension) => additions[dimension]);
}

/**
 * What `next` asks for beyond `granted`, item by item (everything when
 * nothing was granted): the consent screen marks these as new. Empty lists
 * and false flags everywhere exactly when `pluginGrantExpands` is false.
 */
export function pluginGrantAdditions(granted: PluginGrantRequest | null, next: PluginGrantRequest): PluginGrantRequest {
  if (!granted) return next;
  const added = <T extends string>(before: readonly T[], after: readonly T[]) => after.filter((value) => !before.includes(value));
  return {
    scopes: added(granted.scopes, next.scopes),
    allowedHosts: added(granted.allowedHosts, next.allowedHosts),
    events: next.events.filter((filter) => !eventFilterCovered(filter, granted.events)),
    functions: added(granted.functions, next.functions),
    extensions: added(granted.extensions, next.extensions),
    blockingFunctions: added(granted.blockingFunctions, next.blockingFunctions),
    providers: added(granted.providers, next.providers),
    publicRoutes: next.publicRoutes && !granted.publicRoutes,
    storefrontScripts: added(granted.storefrontScripts, next.storefrontScripts),
    storefrontSurfaces: next.storefrontSurfaces && !granted.storefrontSurfaces,
    customFieldOwners: added(granted.customFieldOwners, next.customFieldOwners),
    storefrontCode: next.storefrontCode && !granted.storefrontCode,
    storefrontConnect: added(granted.storefrontConnect, next.storefrontConnect),
    adminScreens: next.adminScreens && !granted.adminScreens,
    storefrontPixel: next.storefrontPixel && !granted.storefrontPixel,
    storefrontBuyerPages: next.storefrontBuyerPages && !granted.storefrontBuyerPages,
    features: added(granted.features, next.features),
    messageRecipients: added(granted.messageRecipients, next.messageRecipients),
    deviceRoutes: added(granted.deviceRoutes, next.deviceRoutes),
    buyerFiles: next.buyerFiles && !granted.buyerFiles,
    requiredQuestions: added(granted.requiredQuestions, next.requiredQuestions),
    lentScopes: added(granted.lentScopes, next.lentScopes),
    readAppObjects: added(granted.readAppObjects, next.readAppObjects),
    merchantHosts: next.merchantHosts && !granted.merchantHosts,
  };
}

/** Whether a topic filter asks for nothing beyond the granted filters. */
/** Whether a grant's event filters cover every topic of `filter` (an app's own webhook subscriptions use it too). */
export function eventFilterCovered(filter: EventTopicFilter, granted: readonly EventTopicFilter[]): boolean {
  if (granted.includes("*") || granted.includes(filter)) return true;
  if (filter === "*" || filter.endsWith(".*")) return false;
  return topicMatchesAnyFilter(filter as EventTopic, granted);
}
