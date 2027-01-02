// Admin OpenAPI routes for installed apps (plugins, packages/plugin-sdk/docs/apps.md):
// the list (bundled plugins appear as installed automatically), one app's
// detail with its consent request in structured form, activation (Super Admin
// approves the grant), the order apps run in at checkout function points, its features (each off until a Super Admin turns it on
// and approves that feature's access; anyone who manages apps turns one
// off), settings (secrets write-only), deactivation,
// uninstall (keep or delete data), the plugin log and event deliveries, and
// the listing images (icon, screenshots) of installed and catalogued apps.
// Plugins can
// never call these (the `apps` resource is reserved, and they are
// security-class operations).

import { detachedExecutionContext } from "../../utils/execution-context";
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { countPeopleAtAppMessageLimit } from "@scalius/core/modules/customers";
import { goneEventsOf } from "@scalius/shared/gone";
import { pluginSettingIssues } from "@scalius/shared/plugins/settings-schema";
import { user as userTable, PLUGIN_EVENT_DELIVERY_STATUSES } from "@scalius/database/schema";
import {
  PLUGIN_DELIVERY_LIST_MAX_LIMIT,
  describePluginSettings,
  functionCircuitOpen,
  listFunctionCircuits,
  listRefusingFunctions,
  latestPluginErrorLine,
  FUNCTION_FAILURES,
  isOfficialPluginKey,
  pluginRegistrySettingsDocument,
  trustedPluginKeys,
  latestPluginCronRuns,
  listPluginEventDeliveries,
  getPluginInstallation,
  listPluginInstallations,
  readPluginInstallations,
  listPluginLogs,
  PluginError,
  pluginNeedsApproval,
  readableAppObjects,
  readsAppObject,
  waitingAppObjects,
  type ReadableAppObjects,
  requirePluginInstallation,
  retryPluginEventDelivery,
  setMerchantHost,
  setPluginFunctionBlocking,
  pluginApprovableRequest,
  writePluginSettings,
  type PluginEventDeliveryView,
  type PluginInstallation,
  type UnreadablePluginInstallation,
} from "@scalius/core/modules/plugins";
import {
  PLUGIN_ADMIN_TARGETS,
  PLUGIN_LIST_COLUMN_TYPES,
  PLUGIN_LIST_RESOURCES,
  PLUGIN_CATEGORIES,
  PLUGIN_ID_PATTERN,
  PLUGIN_FUNCTION_POINTS,
  PLUGIN_NAV_PLACEMENTS,
  PLUGIN_READ_APP_OBJECTS_MAX,
  PLUGIN_SCOPE_NAMES,
  STOREFRONT_COMPONENT_TARGETS,
  STOREFRONT_UI_SLOTS,
  knownPluginFeatures,
  pluginFeatureOwners,
  pluginFeatureRequest,
  pluginGrantAdditions,
  pluginRequiredQuestions,
  pluginGrantKey,
  pluginGrantRequest,
  pluginHasStorefrontModule,
  pluginLentScopeKey,
  appSettingsSections,
  providerOwnSettingKeys,
  providerSettingKeys,
  type PluginManifest,
  functionReadKey,
  type FunctionReadDeclaration,
  type FunctionReadKey,
} from "@scalius/shared/plugins";
import { PROVIDER_KINDS, qualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { STOREFRONT_INCIDENT_REASONS } from "@scalius/shared/plugins/storefront-incidents";
import { serviceAnswersSchema } from "../../schemas/service-answers";
import { appSettingField, appSettingFieldSchema, appSettingValueSchema, providerConnectionSchema } from "../../schemas/app-settings";
import { ConflictError, ForbiddenError } from "../../utils/api-error";
import { ok } from "../../utils/api-response";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../schemas/responses";
import { afterResponse, executionContextOf } from "../../background/after-response";
import { BUNDLED_PLUGINS } from "../../plugins/bundled.gen";
import { PLUGIN_CATALOG } from "../../plugins/catalog.gen";
import {
  PLUGIN_ASSET_NAME,
  compiledPluginAsset,
  listingDetail,
  listingSummary,
  installedPluginAsset,
  pluginAssetPath,
  pluginAssetResponse,
  providerIconUrl,
} from "../../plugins/listing";
import { syncBundledPlugin, syncBundledPlugins } from "../../plugins/bundled-sync";
import { providerUse, publishedThemeAppReferences, putServicesToUse, tryServicesInUse } from "../../plugins/provider-adoption";
import { providerConnections, recordProviderConnectionTest } from "../../plugins/provider-connection";
import { takesDevices } from "../../plugins/app-sign-in";
import { staffLanguage } from "../../plugins/providers/runtime";
import { OUTBOUND_URL_MAX_LENGTH } from "@scalius/shared/outbound-url";
import { merchantHostOf } from "@scalius/shared/plugins/merchant-hosts";
import { parseObjectTypeHandle } from "@scalius/shared/plugins/objects";
import { pluginTranslationFor } from "@scalius/shared/plugins/manifest-translation";
import { rightsFor, scopeRowSchema, scopeRows } from "../../plugins/scope-rows";
import { staffInApp } from "../../plugins/staff-in-app";
import { wordsIn, type AppWords } from "@scalius/shared/plugins/reader-text";

import { canInstallLive } from "../../plugins/loaders/sandbox-availability";
import { storeLimits } from "@scalius/shared/capacity";
import { resolveMediaUrl } from "@scalius/shared/media-url";
import { storefrontAppThemeProblems } from "@scalius/shared/storefront-theme/app-templates";
import { STOREFRONT_PAGE_TEMPLATES } from "@scalius/shared/storefront-theme/pages";
import { STOREFRONT_THEME_APP_PARTS_MAX, storefrontThemeAppParts } from "@scalius/shared/storefront-theme/app-references";
import type { Database } from "@scalius/database/client";
import { registerAppLifecycleRoutes } from "./apps-lifecycle";
import { registerRemovedAppDataRoutes } from "./apps-removed-data";
import { registerFunctionOrderRoutes } from "./apps-function-order";
import { registerAppScreenRoutes } from "./apps-screens";
import { registerAppUploadRoutes } from "./apps-uploads";
import { appPermission } from "@scalius/core/auth/rbac/app-rights";
import { countPermissionHolders } from "@scalius/core/auth/rbac/helpers";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { SCRIPT_CONSENTS, scriptConsent } from "@scalius/shared/plugins/script-consent";
import { ANY_STAFF } from "@scalius/core/auth/rbac/route-permissions/shared";

// The plugin host with its lifecycle hooks and the operation catalogue (risk
// per permission) load only on the requests that need them, never when this
// route family starts.
const lifecycle = () => import("../../plugins/lifecycle");

function liveInstalls(c: Context<{ Bindings: Env }>): boolean {
  try {
    return canInstallLive(c.env, c.executionCtx as unknown as ExecutionContext);
  } catch {
    return false;
  }
}

const app = adminRouter();

/** Log lines per page (the ring keeps a plugin's newest 500). */
const APP_LOG_PAGE_MAX = 100;

const isoOrNull = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toISOString());
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

// ── Schemas ──

/** One declared read of a function or extension, as the dashboard lists it. */
const appReadSchema = z.object({
  as: z.string(),
  object: z.string().nullable().openapi({ description: "The app's object type read; null for a custom-field read." }),
  customFields: z.array(z.string()).openapi({ description: "The app's own custom fields read (`<owner>:<key>`); empty for an object read." }),
  key: z.string().openapi({ description: "What the read is keyed by: customer, line.variantId, line.productId, attribute.<key>, or from:<read>.<field>." }),
});

const grantSchema = z.object({
  scopes: z.array(z.enum(PLUGIN_SCOPE_NAMES)).openapi({ description: "Access scopes: store data and actions the app may read or change." }),
  allowedHosts: z.array(z.string()),
  events: z.array(z.string()),
  functions: z.array(z.string()),
  extensions: z.array(z.string()).openapi({ description: "UI slots of the buyer's cart, checkout, receipt and account pages the app shows content in." }),
  blockingFunctions: z.array(z.string()).openapi({ description: "Function points where the app may pause checkout when it cannot answer." }),
  providers: z.array(z.string()),
  publicRoutes: z.boolean(),
  storefrontScripts: z.array(z.string()),
  storefrontSurfaces: z.boolean(),
  customFieldOwners: z.array(z.string()),
  storefrontCode: z.boolean().openapi({ description: "Draws on the storefront with its own code: components, client islands or a stylesheet." }),
  storefrontConnect: z.array(z.string()).openapi({ description: "Hosts the app's storefront islands and pixel reach from the buyer's browser." }),
  adminScreens: z.boolean().openapi({ description: "Runs its own code in full screens of the dashboard, each in a sealed frame without the dashboard's cookies, storage or network." }),
  storefrontPixel: z.boolean().openapi({ description: "Runs a pixel that hears buyer events on every page, checkout included, in a sandboxed frame, once the buyer's consent allows it." }),
  storefrontBuyerPages: z.boolean().openapi({ description: "Draws its header or footer on the buyer's account, receipt and order pages, rebuilt inert inside a shadow root: no app code runs there and nothing it draws takes input." }),
  buyerFiles: z.boolean().openapi({ description: "Asks buyers for files (a checkout attribute or line input of type file, or a form on one of its pages): it receives them." }),
  requiredQuestions: z.array(z.string()).openapi({ description: "Buyer questions an order cannot be placed without: attribute.<key> (a required checkout attribute) or line.<key> (a line input that needs a decision). One not granted is asked as an optional question." }),
  features: z.array(z.string()).openapi({ description: "The app's features that are on (empty for apps that declare none)." }),
  messageRecipients: z.array(z.string()).openapi({ description: "Fields of the app's own records (<object>.<field>) whose email addresses or phone numbers it may message." }),
  deviceRoutes: z.array(z.string()).openapi({ description: "Dashboard routes of the app that also answer its own phone app, card reader or other device a staff member signed in to it." }),
  lentScopes: z.array(z.string()).openapi({ description: "Access the app's rights lend (<right>.<scope>): its own pages may use the scope for a person given that right by name, also where that person may not in the dashboard." }),
  merchantHosts: z.boolean().openapi({ description: "Sends to addresses the merchant types into its forms; the store owner is asked about each host." }),
  readAppObjects: z.array(z.string()).openapi({ description: "Object types of other apps the app reads (<app id>.<type>). It never writes them." }),
}).openapi("AppGrant", { description: "What an app may do; the consent screen lists it in plain words." });

/** The manifest's text in other languages (BCP 47 tag → text); the dashboard picks its own. */
const appTranslationsSchema = z.record(z.string(), z.object({
    name: z.string().optional(),
    tagline: z.string().optional(),
    description: z.string().optional(),
    pages: z.record(z.string(), z.string()).optional(),
    cards: z.record(z.string(), z.string()).optional(),
    actions: z.record(z.string(), z.string()).optional(),
    widgets: z.record(z.string(), z.string()).optional(),
    screens: z.record(z.string(), z.string()).optional(),
    listColumns: z.record(z.string(), z.string()).optional(),
    providers: z.record(z.string(), z.object({ name: z.string().optional(), checkoutName: z.string().optional(), checkoutDescription: z.string().optional() })).optional(),
    timeline: z.record(z.string(), z.string()).optional(),
    tabs: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    settingsGroups: z.record(z.string(), z.object({ title: z.string().optional(), description: z.string().optional() })).optional(),
    settings: z.record(z.string(), z.object({ label: z.string().optional(), help: z.string().optional(), options: z.record(z.string(), z.string()).optional() })).optional(),
    features: z.record(z.string(), z.object({ name: z.string().optional(), description: z.string().optional() })).optional(),
    checkout: z.object({
      attributes: z.record(z.string(), z.object({ label: z.string().optional(), help: z.string().optional(), choices: z.record(z.string(), z.string()).optional() })).optional(),
      lineInputs: z.record(z.string(), z.object({ label: z.string().optional(), help: z.string().optional(), options: z.record(z.string(), z.string()).optional() })).optional(),
      purchaseOptions: z.record(z.string(), z.object({ title: z.string().optional(), description: z.string().optional() })).optional(),
    }).optional().openapi({ description: "What a buyer sees at checkout, in that language (the storefront and checkout draw it)." }),
    objects: z.record(z.string(), z.object({
      name: z.string().optional(),
      description: z.string().optional(),
      fields: z.record(z.string(), z.object({ name: z.string().optional(), description: z.string().optional() })).optional(),
    })).optional(),
    customFields: z.record(z.string(), z.record(z.string(), z.object({ name: z.string().optional(), description: z.string().optional() }))).optional(),
    jobs: z.record(z.string(), z.string()).optional(),
    rights: z.record(z.string(), z.object({ name: z.string().optional(), description: z.string().optional() })).optional(),
  })).nullable().openapi("AppTranslations", { description: "Name, tagline, description, surface titles, objects, custom fields, jobs, rights and checkout words by BCP 47 language tag (null: English only)." });

/** What every app card shows besides its name, before and after install. */
const listingSummaryFields = {
  tagline: z.string().nullable().openapi({ description: "One line under the name." }),
  icon: z.string().nullable().openapi({ description: "Same-origin address of the app's icon (SVG or PNG), or null." }),
  categories: z.array(z.enum(PLUGIN_CATEGORIES)).openapi({ description: "One to three categories; the first is the main one." }),
  countries: z.array(z.string()).nullable().openapi({ description: "ISO 3166-1 alpha-2 codes of the countries the app serves; null: every country." }),
};

/** What an app's page adds: screenshots, help and policy links, and the oldest platform release it runs on. */
const listingDetailFields = {
  screenshots: z.array(z.string()).openapi({ description: "Same-origin addresses of up to six screenshots." }),
  support: z.object({ url: z.string().nullable(), email: z.string().nullable() }).nullable(),
  privacyPolicyUrl: z.string().nullable(),
  documentationUrl: z.string().nullable(),
  changelogUrl: z.string().nullable(),
  minPlatformVersion: z.string().nullable(),
};

const appListingSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  translations: appTranslationsSchema.optional(),
  author: z.object({ name: z.string(), url: z.string().nullable() }),
  homepage: z.string().nullable(),
  ...listingSummaryFields,
  ...listingDetailFields,
  installCommand: z.string().openapi({ description: "The operator's command that bundles this app (then deploy)." }),
}).openapi("AppListing", { description: "A first-party app this deployment does not bundle yet." });

const appSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  translations: appTranslationsSchema.optional(),
  author: z.object({ name: z.string(), url: z.string().nullable() }),
  homepage: z.string().nullable(),
  ...listingSummaryFields,
  source: z.enum(["bundled", "registry", "upload"]),
  status: z.enum(["installed", "active", "disabled", "failed"]),
  needsApproval: z.boolean().openapi({ description: "The app asks for access that is not approved (an update's new permissions, or a blocking the store turned off): it keeps running with what was approved, and the rest stays off until a Super Admin approves it (`added` lists it)." }),
  signed: z.boolean().openapi({ description: "Its code was verified against a trusted developer key (registry or signed upload); bundled code is the operator's own." }),
  failureReason: z.string().nullable(),
  revision: z.number().int(),
  installedAt: z.string(),
  activatedAt: z.string().nullable(),
  updatedAt: z.string(),
  featureCount: z.object({
    on: z.number().int(),
    total: z.number().int(),
  }).openapi({ description: "How many of the app's features are on, of how many it declares (0 of 0: an app without features)." }),
  deliveryPlaces: z.array(z.object({ feature: z.string(), countries: z.array(z.string()), on: z.boolean() }))
    .openapi({ description: "The features that load a country's delivery places (regions, cities, areas) into the store when they are turned on." }),
  functions: z.array(z.object({
    point: z.enum(PLUGIN_FUNCTION_POINTS),
    priority: z.number().int().openapi({ description: "Lower runs first among apps at the same point." }),
    onError: z.enum(["skip", "block"]).openapi({ description: "block: the app pauses checkout when it cannot answer (needs approval)." }),
    reads: z.array(appReadSchema).openapi({ description: "The app's data the function reads at checkout (checkout.discounts may also update those records with the order)." }),
  })).openapi({ description: "The checkout function points the app implements (cart rules, prices, discounts, delivery options, payment methods)." }),
  extensions: z.array(z.object({
    target: z.enum(STOREFRONT_UI_SLOTS),
    reads: z.array(appReadSchema).openapi({ description: "The app's data the extension reads to draw its content." }),
  })).openapi({ description: "Where the app shows content on the buyer's cart, checkout, receipt and account pages (storefront extensions)." }),
}).openapi("AppSummary");

const settingValueSchema = appSettingValueSchema;
const settingFieldSchema = appSettingFieldSchema;

const routeSchema = z.object({ name: z.string(), methods: z.array(z.string()) });

/** An app page's tabs (each its own admin route); null: one page. */
const pageTabsSchema = z.array(z.object({ id: z.string(), title: z.string(), route: z.string() })).nullable();

const appPageSchema = z.object({
  id: z.string(),
  title: z.string(),
  placement: z.enum(PLUGIN_NAV_PLACEMENTS),
  route: z.string(),
  tabs: pageTabsSchema,
});

const appScreenSchema = z.object({ id: z.string(), title: z.string(), placement: z.enum(PLUGIN_NAV_PLACEMENTS) });

/** A provider the app offers, where the merchant sets it up (its capability's settings page). */
const appProviderEntrySchema = z.object({
  id: z.string().openapi({ description: "<plugin id>:<provider id>, as the capability's settings store it." }),
  providerId: z.string(),
  kind: z.enum(PROVIDER_KINDS),
  name: z.string(),
  icon: z.string().nullable().openapi({ description: "Same-origin address of the provider's own mark, else the app's icon." }),
}).openapi("AppProviderEntry");

const appObjectReadSchema = z.object({
  name: z.string().openapi({ description: "The type's full name, <app id>.<type>, as `request.readAppObjects` has it." }),
  app: z.string().nullable().openapi({ description: "The name of the app that keeps it; null when it is not installed." }),
  type: z.string().nullable().openapi({ description: "What the type is called; null while there is none to read." }),
  state: z.enum(["agreed", "asked", "absent"]).openapi({ description: "agreed: the app reads it. asked: approving the app agrees to it. absent: there is no such type to read (its app is not installed, or keeps it to itself), and approving the app now does not agree to one that comes later." }),
}).openapi("AppObjectRead");

const rightHeldSchema = z.object({
  id: z.string(),
  name: z.string(),
  holders: z.number().int().openapi({ description: "How many people hold it by name now: what it is approved to lend comes to them at once." }),
});

/** One part of the app a merchant turns on by itself (`manifest.features`). */
const appFeatureSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  recommended: z.boolean().openapi({ description: "Suggested during setup; it still starts off." }),
  request: z.object({
    scopes: z.array(scopeRowSchema).openapi({ description: "Store access this feature adds, for its consent dialog." }),
    lentScopes: z.array(z.object({ right: rightHeldSchema, scope: z.enum(PLUGIN_SCOPE_NAMES) }))
      .openapi({ description: "Scopes of this feature that rights of the app lend, approved with it." }),
    allowedHosts: z.array(z.string()).openapi({ description: "Outside services this feature talks to." }),
    providers: z.array(z.object({ id: z.string(), kind: z.enum(PROVIDER_KINDS), name: z.string(), icon: z.string().nullable() })),
    events: z.array(z.string()),
    functions: z.array(z.string()),
    publicRoutes: z.boolean().openapi({ description: "Receives requests from outside the dashboard (webhooks, public routes)." }),
    storefront: z.boolean().openapi({ description: "Adds to the storefront." }),
    admin: z.boolean().openapi({ description: "Adds pages, cards or actions to the dashboard." }),
    screens: z.boolean().openapi({ description: "Adds a full screen that runs the app's own code in the dashboard, in a sealed frame." }),
    cron: z.array(z.string()).openapi({ description: "Scheduled jobs it runs." }),
  }).openapi({ description: "What turning this feature on asks for: only the feature's own part, never the app's base." }),
  grantKey: z.string().nullable().openapi({ description: "Send back to turn it on (the access shown); null while it is on." }),
  settings: z.array(z.string()).openapi({ description: "The setting keys that belong to this feature (its providers' and settings groups' fields); the app lists them in `settings.fields` only while it is on." }),
  pages: z.array(z.string()).openapi({ description: "The ids of the dashboard pages (`admin.pages`) this feature adds while it is on." }),
}).openapi("AppFeature");

/** A part of the store's theme an app draws, where it sits and the app's name for it. */
const themeAppPartSchema = z.object({
  kind: z.enum(["section", "section_skin", "skin", "product_block"]).openapi({
    description: "A section the app draws, the app's skin of a store section, a skin of a store unit (header, footer, product card, product page, listing), or a product-page app block.",
  }),
  type: z.string().openapi({ description: "The app's section type, skin id or component type." }),
  target: z.string().optional().openapi({ description: "A skin's target: the unit, or section:<store section type>." }),
  path: z.string().openapi({ description: "The theme document path of the reference." }),
  place: z.object({
    page: z.enum(["home", "landing", "template", "layout", "theme"]),
    slug: z.string().optional().openapi({ description: "A landing page's handle." }),
    template: z.enum(STOREFRONT_PAGE_TEMPLATES).optional(),
    layout: z.string().optional().openapi({ description: "A named layout's id; `template` is then its kind of page." }),
    index: z.number().int().nonnegative().optional().openapi({ description: "The section's or block's position, from 0." }),
  }),
  name: z.string().optional().openapi({ description: "The app's name for the part; absent when it no longer declares it." }),
}).openapi("ThemeAppPart");

const appDetailSchema = appSummarySchema.extend({
  ...listingDetailFields,
  grantKey: z.string().openapi({ description: "Send back on activation: approving a request nobody was shown is refused." }),
  request: grantSchema,
  granted: grantSchema.nullable(),
  added: grantSchema.openapi({ description: "What the request adds to the approved grant (everything before the first approval)." }),
  goneEvents: z.array(z.string()).openapi({ description: "Events the app lists that the platform no longer sends: the rest of the app runs." }),
  peopleAtMessageLimit: z.number().int().openapi({ description: "People this app sent the most messages it may send one person in the last 24 hours (marketing has its own limit). It reads that it may go on later." }),
  rights: z.array(rightHeldSchema).openapi({ description: "The app's own rights a role may hold (dashboard.team.permissions.list has each with what it lends); `request.lentScopes` names them by id." }),
  merchantHosts: z.array(z.object({ host: z.string(), at: z.string() })).openapi({ description: "The hosts the merchant typed and the store owner agreed to, oldest first." }),
  appObjects: z.array(appObjectReadSchema).openapi({ description: "The types of `request.readAppObjects`, each with its app and whether the store owner agreed to it." }),
  requiredQuestions: z.array(z.object({ id: z.string(), label: z.string() })).openapi({ description: "The questions of `request.requiredQuestions` with the words buyers see." }),
  checkoutContinues: z.array(z.object({
    point: z.enum(PLUGIN_FUNCTION_POINTS),
    at: z.string().openapi({ description: "When the store turned its blocking off (ISO 8601)." }),
  })).optional().openapi({ description: "Function points the app asks to block checkout at where the store lets checkout continue when they fail (dashboard.apps.function_blocking_update). Not part of `request` or `added`: only the store gives the blocking back." }),
  scopes: z.array(scopeRowSchema).openapi({ description: "The requested scopes, for the consent screen." }),
  features: z.array(appFeatureSchema).openapi({ description: "Parts of the app turned on one at a time; each starts off. Off features' providers, settings, routes and jobs do not run and are not listed here." }),
  activatedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  runtime: z.enum(["bundled", "sandbox"]),
  runtimeAvailable: z.boolean(),
  takesDevices: z.boolean().openapi({ description: "The app has a phone app, card reader or other device staff sign in to it with a code (dashboard.apps.sign_ins.list lists them)." }),
  functionCircuits: z.array(z.object({
    point: z.string(),
    failures: z.number().int().openapi({ description: "Failed answers counted in the current window." }),
    open: z.boolean().openapi({ description: "Checkout is not calling the function now: it applies its failure policy (refuses checkout when the function is approved as blocking, else goes on without it)." }),
    openUntil: z.string().nullable().openapi({ description: "When checkout tries the function again (ISO 8601); null when closed." }),
    blocking: z.boolean().openapi({ description: "Approved as blocking: while open, checkout refuses orders." }),
    failure: z.enum(FUNCTION_FAILURES).nullable().openapi({ description: "How it fails: `invalid_answer` when the store cannot use its answers (the app needs an update; checkout goes on without them, or refuses when it is blocking), any other only for a blocking function. Null otherwise." }),
    since: z.string().nullable().openapi({ description: "With `failure`: since when (ISO 8601)." }),
  })).openapi({ description: "Checkout functions that failed recently (circuit breaker); empty when every function answers." }),
  refusing: z.object({
    refusals: z.number().int().openapi({ description: "Buyers' checkouts the app refused with none accepted between, counted at most once every five minutes." }),
    since: z.string().openapi({ description: "The first of them (ISO 8601)." }),
    lastAt: z.string().openapi({ description: "The latest (ISO 8601)." }),
    reason: z.string().nullable().openapi({ description: "The app's words to the buyer for the latest refusal; null for a failing blocking function (see failure and lastError)." }),
    failing: z.boolean().optional().openapi({ description: "True when a function the store approved as blocking keeps failing (its circuit is open, or it failed as many times as opens one with no good answer between), so checkout refuses every order that needs it (turn its blocking off with dashboard.apps.function_blocking_update, update the app, or stop it)." }),
    failedOnce: z.boolean().optional().openapi({ description: "True when such a function failed (that checkout was refused) but not often enough to be failing; lastAt is the latest." }),
    point: z.string().optional().openapi({ description: "The function point that refuses." }),
    failure: z.enum(FUNCTION_FAILURES).optional().openapi({ description: "How a blocking function failed, in the platform's words: threw, timed_out, invalid_answer, call_refused (a read it declared was refused) or could_not_run." }),
    lastError: z.string().nullable().optional().openapi({ description: "The app's latest error at that point, as its log has it (the app's own text)." }),
  }).nullable().openapi({ description: "The app keeps checkout from taking orders: a function approved as blocking is failing, or its cart rule refuses every recent checkout (as a delivery-slot app with no open slot does); null otherwise. A good answer clears it." }),
  settings: z.object({
    fields: z.array(settingFieldSchema),
    values: z.record(z.string(), settingValueSchema),
    secrets: z.record(z.string(), z.boolean()).openapi({ description: "Whether each secret is set; secret values are never returned." }),
    translations: z.record(z.string(), z.record(z.string(), z.string())).optional().openapi({ description: "Translatable settings in the store's other languages: store language code → setting key → text. Buyers read them through the store's fallback chain (their language, the store's default, then the setting's own value)." }),
    missing: z.array(z.string()).openapi({ description: "Required settings still empty (activation needs them)." }),
    invalid: z.record(z.string(), z.object({
      reason: z.enum(["store_page", "https", "invalid"]).openapi({ description: "Why: store_page (a store-page address given another site's address or anything but a path of this store), https (an https address that is not one), invalid (anything else; the message says). Word each reason in your own language." }),
      message: z.string().openapi({ description: "The English message a save gives." }),
    })).openapi({ description: "Stored values the setting no longer takes (an https address where a store page is wanted), by key: show the value as invalid with its reason, never drop it." }),
    sections: z.array(z.object({
      group: z.object({ id: z.string(), title: z.string(), description: z.string().nullable() }).nullable(),
      keys: z.array(z.string()),
    })).openapi({ description: "The app-wide settings in their sections, in order (group null: general). Provider fields show with their provider." }),
  }),
  providers: z.array(appProviderEntrySchema.extend({
    settings: z.array(z.string()).openapi({ description: "The setting keys shown with the provider where it is set up." }),
    own: z.boolean().openapi({ description: "Whether the provider has fields of its own (otherwise it uses the app's general settings)." }),
    required: z.array(z.string()).openapi({ description: "The keys its readiness needs set: its declared settings, else the app's required ones." }),
    connection: providerConnectionSchema,
    use: z.enum(["offered", "hidden", "currency", "chosen", "marketing", "chats", "not_chosen"]).nullable().openapi({
      description: "Whether the store uses it: a payment method checkout lists (offered), one hidden in Settings, Payments (hidden) or one that cannot charge the store currency (currency); the SMS, e-mail or WhatsApp sender the store chose (chosen), one that sends only the store's marketing (marketing), one that brings buyers' chats into the inbox and carries the replies while another sends the store's own messages (chats), or one it does not send through (not_chosen). Null for other kinds.",
    }),
  })).openapi({ description: "The providers the app offers, each set up on its capability's settings page." }),
  routes: z.object({ admin: z.array(routeSchema), public: z.array(routeSchema), webhooks: z.array(routeSchema) }),
  cron: z.array(z.object({
    name: z.string(),
    schedule: z.string(),
    lastRun: z.object({
      scheduledFor: z.string(),
      status: z.enum(["running", "succeeded", "failed"]),
      finishedAt: z.string().nullable(),
      durationMs: z.number().int().nullable(),
      error: z.string().nullable(),
    }).nullable(),
  })),
  objects: z.array(z.string()),
  customFields: z.array(z.object({ ownerType: z.string(), key: z.string(), name: z.string(), type: z.string() })),
  storefront: z.object({
    proxy: z.boolean(),
    head: z.boolean(),
    sections: z.array(z.object({ type: z.string(), name: z.string() })),
    components: z.array(z.object({ type: z.string(), name: z.string(), targets: z.array(z.enum(STOREFRONT_COMPONENT_TARGETS)) })),
    /** Designs (skins) of the store's own parts: a unit (`header`, `product_card`) or a core section (`section:<type>`). */
    skins: z.array(z.object({ id: z.string(), name: z.string(), target: z.string() })),
    /** Ready-made looks the Theme page's template library offers while the app is active. */
    templates: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().nullable() })),
    scripts: z.array(z.object({ src: z.string(), placement: z.string(), pages: z.array(z.string()), consent: z.enum(SCRIPT_CONSENTS) })),
    themeProblems: z.array(z.object({
      kind: z.enum(["template", "page-preset"]),
      id: z.string(),
      name: z.string(),
      problem: z.string(),
    })).openapi({ description: "Templates and page presets the store's theme cannot use after upgrading them from the version they were written for; the theme editor leaves them out." }),
  }),
  admin: z.object({
    pages: z.array(appPageSchema),
    cards: z.array(z.object({ id: z.string(), target: z.enum(PLUGIN_ADMIN_TARGETS), title: z.string() })),
    actions: z.array(z.object({ id: z.string(), target: z.enum(PLUGIN_ADMIN_TARGETS), label: z.string(), bulk: z.boolean() })),
    widgets: z.array(z.object({ id: z.string(), title: z.string() })),
    screens: z.array(appScreenSchema),
  }),
  limits: z.object({
    cpuMs: z.number().int(),
    wallMs: z.number().int(),
    subrequests: z.number().int().openapi({ description: "Platform calls per run." }),
    invocationsPerMinute: z.number().int(),
    storageBytes: z.number().int().openapi({ description: "The most its storage may hold." }),
  }).openapi({ description: "What one run may use: the app's own limits within the store's." }),
  storageUsage: z.object({
    bytes: z.number().int(),
    measuredAt: z.string().nullable(),
  }).openapi({ description: "Its stored data at the last daily measurement." }),
  signer: z.object({ keyId: z.string(), name: z.string().nullable(), official: z.boolean() }).nullable()
    .openapi({ description: "The developer key that verified its code; null for bundled code and unsigned uploads." }),
  migrations: z.object({
    declared: z.array(z.object({ version: z.number().int(), description: z.string() })),
    applied: z.number().int().openapi({ description: "The newest data update that ran." }),
  }),
  themeUsage: z.object({
    parts: z.array(themeAppPartSchema).max(STOREFRONT_THEME_APP_PARTS_MAX),
    more: z.number().int().nonnegative().openapi({ description: "Parts left out of the list." }),
  }).openapi({
    description: "The parts of the published theme this app draws (hidden sections left out): while the app is not active, the storefront shows the store's own design there instead.",
  }),
}).openapi("AppDetail");

const appDeliverySchema = z.object({
  id: z.string(),
  eventId: z.string().nullable(),
  topic: z.string(),
  resourceType: z.string(),
  resourceId: z.string(),
  status: z.enum(PLUGIN_EVENT_DELIVERY_STATUSES),
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  durationMs: z.number().int().nullable(),
  error: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
  lastAttemptAt: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  createdAt: z.string(),
}).openapi("AppEventDelivery");

const appLogLineSchema = z.object({
  id: z.string(),
  level: z.enum(["debug", "info", "warn", "error"]),
  source: z.string(),
  message: z.string(),
  fields: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
}).openapi("AppLogLine");

// ── Presenters ──

function summary(installation: PluginInstallation, readable: ReadableAppObjects) {
  const { manifest } = installation;
  return {
    id: installation.pluginId,
    name: manifest.name,
    version: installation.version,
    description: manifest.description,
    translations: manifest.translations ?? null,
    author: { name: manifest.author.name, url: manifest.author.url ?? null },
    homepage: manifest.homepage ?? null,
    ...listingSummary(installation.pluginId, manifest, installation.bundleSha256),
    source: installation.source,
    status: installation.status,
    needsApproval: pluginNeedsApproval(installation, readable),
    signed: installation.signerKeyId !== null,
    failureReason: installation.failureReason,
    revision: installation.revision,
    installedAt: iso(installation.installedAt),
    activatedAt: isoOrNull(installation.activatedAt),
    updatedAt: iso(installation.updatedAt),
    featureCount: {
      on: knownPluginFeatures(installation.declaredManifest, installation.features).length,
      total: installation.declaredManifest.features.length,
    },
    deliveryPlaces: installation.declaredManifest.features.flatMap(({ id, deliveryPlaces }) => deliveryPlaces ? [{ feature: id, countries: [...deliveryPlaces], on: installation.features.includes(id) }] : []),
    functions: manifest.functions.map((fn) => ({
      point: fn.point,
      priority: fn.priority,
      onError: fn.onError,
      reads: fn.reads.map(readRow),
    })),
    extensions: manifest.storefront.extensions.map((extension) => ({ target: extension.target, reads: extension.reads.map(readRow) })),
  };
}

function readRow(read: FunctionReadDeclaration) {
  return {
    as: read.as,
    object: "object" in read ? read.object : null,
    customFields: "customFields" in read ? read.customFields : [],
    key: readKeyLabel(functionReadKey(read)),
  };
}

/** A read's key as one label: `from:<read>.<field>` for a hop, the joined attributes, or `list` for a list read. */
function readKeyLabel(key: FunctionReadKey | null): string {
  if (key === null) return "list";
  if (typeof key !== "object") return key;
  return "from" in key ? `from:${key.from}` : key.join.join("+");
}

const settingField = appSettingField;

function pageEntry(page: PluginManifest["admin"]["pages"][number]) {
  return {
    id: page.id,
    title: page.title,
    placement: page.placement,
    route: page.route,
    tabs: page.tabs ? page.tabs.map((tab) => ({ id: tab.id, title: tab.title, route: tab.route })) : null,
  };
}

const screenEntry = ({ id, title, placement }: PluginManifest["admin"]["screens"][number]) => ({ id, title, placement });

function providerEntry(installation: PluginInstallation, provider: PluginManifest["providers"][number]) {
  return {
    id: qualifiedProviderId(installation.pluginId, provider.id),
    providerId: provider.id,
    kind: provider.kind,
    name: provider.name,
    icon: providerIconUrl(installation.pluginId, installation.declaredManifest, provider.id, installation.bundleSha256),
  };
}

function missingSettings(installation: PluginInstallation, described: ReturnType<typeof describePluginSettings>): string[] {
  return installation.manifest.settings
    .filter((field) => field.required)
    .filter((field) => {
      if (field.type === "secret") return !described.secrets[field.key];
      const value = described.values[field.key];
      return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
    })
    .map((field) => field.key);
}

function runtimeAvailable(c: Context<{ Bindings: Env }>, installation: PluginInstallation): boolean {
  if (installation.source === "bundled") return Object.prototype.hasOwnProperty.call(BUNDLED_PLUGINS, installation.pluginId);
  return liveInstalls(c);
}

/** The declared rights in the reader's words, with how many people hold each: read only for an approved app that lends something. */
async function heldRights(db: Database, installation: PluginInstallation, reader: string | null) {
  const rights = rightsFor(installation.declaredManifest, reader);
  const holders = installation.grant && rights.some((right) => right.lends)
    ? await countPermissionHolders(db, appPermission(installation.pluginId)) : new Map<string, number>();
  return rights.map((right) => ({ ...right, holders: holders.get(appPermission(installation.pluginId, right.id)) ?? 0 }));
}

/** The other apps' types the app asks to read, in the reader's words. */
async function appObjectRows(db: Database, installation: PluginInstallation, names: readonly string[], readable: ReadableAppObjects, reader: string | null) {
  const owners = new Map((await Promise.all([...new Set(names.map((name) => parseObjectTypeHandle(name)?.namespace ?? ""))]
    .map((id) => getPluginInstallation(db, id)))).flatMap((app) => (app ? [[app.pluginId, app] as const] : [])));
  return names.map((name) => {
    const { namespace = "", type = "" } = parseObjectTypeHandle(name) ?? {};
    const app = owners.get(namespace);
    const found = readable.get(name);
    const words = pluginTranslationFor(app?.declaredManifest.translations, reader);
    return {
      name,
      app: app ? words?.name ?? app.declaredManifest.name : null,
      type: found ? words?.objects?.[type]?.name ?? found.type.name : null,
      state: !found ? "absent" as const : readsAppObject(installation.agreedAppObjects, name, readable) ? "agreed" as const : "asked" as const,
    };
  });
}

/** Each declared feature with its state and what turning it on asks for. */
async function featureRows(installation: PluginInstallation, rights: Awaited<ReturnType<typeof heldRights>>, reader: string | null) {
  const declared = installation.declaredManifest;
  const owners = pluginFeatureOwners(declared);
  const owned = (map: Map<string, string>, id: string) => [...map].filter(([, owner]) => owner === id).map(([key]) => key);
  const pageIds = new Set(declared.admin.pages.map((page) => page.id));
  // A right may lend a scope only this feature brings: that is approved with it, so its dialog lists it.
  const lentWith = (id: string) => {
    const without = pluginGrantRequest(declared, installation.features.filter((feature) => feature !== id)).lentScopes;
    const lent = pluginGrantRequest(declared, [...installation.features, id]).lentScopes;
    return rights.flatMap(({ id: right, name, holders, lends = [] }) => lends
      .filter((scope) => lent.includes(pluginLentScopeKey(right, scope)) && !without.includes(pluginLentScopeKey(right, scope)))
      .map((scope) => ({ right: { id: right, name, holders }, scope })));
  };
  return Promise.all(declared.features.map(async (feature) => {
    const enabled = installation.features.includes(feature.id);
    const request = pluginFeatureRequest(declared, feature.id)!;
    return {
      id: feature.id,
      name: feature.name,
      description: feature.description,
      enabled,
      recommended: feature.recommended,
      request: {
        ...request,
        scopes: await scopeRows(request.scopes, reader),
        lentScopes: lentWith(feature.id),
        providers: request.providers.map((provider) => ({
          id: qualifiedProviderId(installation.pluginId, provider.id),
          kind: provider.kind as (typeof PROVIDER_KINDS)[number],
          name: provider.name,
          icon: providerIconUrl(installation.pluginId, declared, provider.id, installation.bundleSha256),
        })),
      },
      grantKey: enabled ? null : pluginGrantKey(pluginGrantRequest(declared, [...installation.features, feature.id])),
      settings: owned(owners.settings, feature.id),
      pages: feature.admin.filter((id) => pageIds.has(id)),
    };
  }));
}

/** The parts of the published theme an app draws, named by its manifest. */
async function themeUsage(db: Database, installation: PluginInstallation, reader: string | null) {
  const references = (await publishedThemeAppReferences(db)).filter((reference) => reference.pluginId === installation.pluginId);
  return storefrontThemeAppParts(references, [{ pluginId: installation.pluginId, manifest: installation.declaredManifest }], { reader });
}

async function detail(c: Context<{ Bindings: Env }>, installation: PluginInstallation) {
  const db = c.get("db");
  const { manifest } = installation;
  const reader = staffLanguage(c.req.raw);
  // What approval would approve: blockings the store turned off are given back only by the store.
  const request = pluginApprovableRequest(installation, installation.features);
  const rights = await heldRights(db, installation, reader);
  const readable = await readableAppObjects(db, request.readAppObjects);
  const added = pluginGrantAdditions(installation.grant, request);
  const described = describePluginSettings(installation);
  const caps = storeLimits().plugins;
  const [approver, lastRuns, scopes, registrySettings, features, uses, connections, usage, circuits, refusing, peopleAtMessageLimit, appObjects] = await Promise.all([
    installation.activatedBy
      ? db.select({ id: userTable.id, name: userTable.name }).from(userTable).where(eq(userTable.id, installation.activatedBy)).get()
      : Promise.resolve(undefined),
    latestPluginCronRuns(db, installation.pluginId, manifest.cron.map((job) => job.name)),
    scopeRows(request.scopes, reader),
    installation.signerKeyId ? pluginRegistrySettingsDocument.read(db) : Promise.resolve({ registries: [], trustedKeys: [] }),
    featureRows(installation, rights, reader),
    providerUse(db, [installation]),
    providerConnections(db, installation, manifest.providers, reader),
    themeUsage(db, installation, reader),
    listFunctionCircuits(db, installation.pluginId),
    listRefusingFunctions(db, installation.pluginId, { includeFailedOnce: true }),
    countPeopleAtAppMessageLimit(db, installation.pluginId),
    appObjectRows(db, installation, request.readAppObjects, readable, reader),
  ]);
  const available = runtimeAvailable(c, installation);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const themeProblems = storefrontAppThemeProblems(manifest.storefront, manifest.id);
  const said = (words: AppWords) => wordsIn(words, reader);
  return {
    ...summary(installation, readable),
    ...listingDetail(installation.pluginId, manifest, installation.bundleSha256),
    grantKey: pluginGrantKey(request),
    request,
    granted: installation.grant,
    added: { ...added, readAppObjects: [...added.readAppObjects, ...waitingAppObjects(installation, readable)].sort() },
    appObjects,
    goneEvents: goneEventsOf(installation.declaredManifest),
    peopleAtMessageLimit,
    merchantHosts: installation.merchantHosts.map(({ host, at }) => ({ host, at: iso(at) })),
    rights: rights.map(({ id, name, holders }) => ({ id, name, holders })),
    requiredQuestions: pluginRequiredQuestions(installation.declaredManifest),
    checkoutContinues: installation.checkoutContinues.map((entry) => ({ point: entry.point, at: new Date(entry.at * 1000).toISOString() })),
    scopes,
    features,
    activatedBy: approver ? { id: approver.id, name: approver.name } : null,
    runtime: installation.source === "bundled" ? "bundled" as const : "sandbox" as const,
    runtimeAvailable: available,
    takesDevices: takesDevices(manifest),
    functionCircuits: circuits.map((circuit) => ({
      point: circuit.point,
      failures: circuit.failures,
      open: functionCircuitOpen(circuit, nowSeconds),
      openUntil: circuit.openUntil === null ? null : new Date(circuit.openUntil * 1000).toISOString(),
      blocking: manifest.functions.some((fn) => fn.point === circuit.point && fn.onError === "block")
        && Boolean(installation.grant?.blockingFunctions.some((point) => point === circuit.point)),
      failure: circuit.failure,
      since: circuit.since === null ? null : new Date(circuit.since * 1000).toISOString(),
    })),
    refusing: refusing[0]
      ? {
        refusals: refusing[0].refusals,
        since: new Date(refusing[0].since * 1000).toISOString(),
        lastAt: new Date(refusing[0].lastAt * 1000).toISOString(),
        reason: refusing[0].reason,
        failing: refusing[0].failing,
        failedOnce: refusing[0].failedOnce,
        point: refusing[0].point,
        ...(refusing[0].failure ? { failure: refusing[0].failure } : {}),
        // The app's own text, from its log: this page is read with apps.view.
        ...(refusing[0].failing || refusing[0].failedOnce
          ? { lastError: (await latestPluginErrorLine(db, installation.pluginId, `function:${refusing[0].point}:`))?.message ?? null }
          : {}),
      }
      : null,
    settings: {
      fields: manifest.settings.map(settingField),
      values: described.values,
      secrets: described.secrets,
      translations: described.translations,
      missing: missingSettings(installation, described),
      invalid: pluginSettingIssues(manifest.settings, installation.storedSettings),
      sections: appSettingsSections(manifest),
    },
    providers: manifest.providers.map((provider) => ({
      ...providerEntry(installation, provider),
      settings: providerSettingKeys(manifest, provider.id),
      own: providerOwnSettingKeys(manifest, provider.id).length > 0,
      required: provider.settings ? [...provider.settings] : manifest.settings.filter((field) => field.required).map((field) => field.key),
      connection: connections.get(qualifiedProviderId(installation.pluginId, provider.id))!,
      use: uses.get(qualifiedProviderId(installation.pluginId, provider.id)) ?? null,
    })),
    routes: {
      admin: manifest.routes.admin.map((route) => ({ name: route.name, methods: [...route.methods] })),
      public: manifest.routes.public.map((route) => ({ name: route.name, methods: [...route.methods] })),
      webhooks: manifest.routes.webhooks.map((route) => ({ name: route.name, methods: [...route.methods] })),
    },
    cron: manifest.cron.map((job) => {
      const run = lastRuns[job.name] ?? null;
      return {
        name: job.name,
        schedule: job.schedule,
        lastRun: run
          ? {
            scheduledFor: iso(run.scheduledFor),
            status: run.status,
            finishedAt: isoOrNull(run.finishedAt),
            durationMs: run.durationMs,
            error: run.error,
          }
          : null,
      };
    }),
    objects: Object.keys(manifest.objects),
    customFields: manifest.customFields.map((field) => ({ ownerType: field.ownerType, key: field.key, name: field.name, type: field.type })),
    storefront: {
      proxy: manifest.storefront.proxy,
      head: manifest.storefront.head,
      sections: manifest.storefront.sections.map((section) => ({ type: section.type, name: said(section.name) })),
      components: manifest.storefront.components.map((component) => ({ type: component.type, name: said(component.name), targets: [...component.targets] })),
      skins: manifest.storefront.skins.map((skin) => ({ id: skin.id, name: said(skin.name), target: skin.target })),
      // Only the ones the template library lists (a template the theme cannot use is a theme problem instead).
      templates: manifest.storefront.templates
        .filter((template) => !themeProblems.some((problem) => problem.kind === "template" && problem.id === template.id))
        .map((template) => ({ id: template.id, name: said(template.name), description: template.description ? said(template.description) : null })),
      scripts: manifest.storefront.scripts.map((script) => ({ src: script.src, placement: script.placement, pages: [...script.pages], consent: scriptConsent(script.consent) })),
      // The first reason each; the app's developer sees every refused value in `scalius-plugin validate`.
      themeProblems: themeProblems.map(({ kind, id, name, problem }) => ({ kind, id, name, problem })),
    },
    admin: {
      pages: manifest.admin.pages.map(pageEntry),
      cards: manifest.admin.cards.map((card) => ({ id: card.id, target: card.target, title: card.title })),
      actions: manifest.admin.actions.map((action) => ({ id: action.id, target: action.target, label: action.label, bulk: action.bulk })),
      widgets: manifest.admin.widgets.map((widget) => ({ id: widget.id, title: widget.title })),
      screens: manifest.admin.screens.map(screenEntry),
    },
    limits: {
      cpuMs: Math.min(manifest.limits.cpuMs, caps.cpuMs),
      wallMs: Math.min(manifest.limits.wallMs, caps.wallMs),
      subrequests: caps.subrequests,
      invocationsPerMinute: caps.invocationsPerMinute,
      storageBytes: caps.storageBytes,
    },
    storageUsage: { bytes: installation.storageBytes, measuredAt: isoOrNull(installation.storageMeasuredAt) },
    signer: installation.signerKeyId
      ? {
        keyId: installation.signerKeyId,
        name: trustedPluginKeys(registrySettings).find((key) => key.id === installation.signerKeyId)?.name ?? null,
        official: isOfficialPluginKey(installation.signerKeyId),
      }
      : null,
    migrations: {
      declared: manifest.migrations.map((migration) => ({ version: migration.version, description: migration.description })),
      applied: installation.migratedVersion,
    },
    themeUsage: usage,
  };
}

function deliveryResponse(view: PluginEventDeliveryView) {
  return {
    id: view.id,
    eventId: view.eventId,
    topic: view.topic,
    resourceType: view.resourceType,
    resourceId: view.resourceId,
    status: view.status,
    attempts: view.attempts,
    maxAttempts: view.maxAttempts,
    durationMs: view.durationMs,
    error: view.error,
    nextAttemptAt: isoOrNull(view.nextAttemptAt),
    lastAttemptAt: isoOrNull(view.lastAttemptAt),
    deliveredAt: isoOrNull(view.deliveredAt),
    createdAt: iso(view.createdAt),
  };
}

function lifecycleContext(c: Context<{ Bindings: Env }>) {
  let ctx: ExecutionContext;
  try {
    ctx = c.executionCtx as unknown as ExecutionContext;
  } catch {
    ctx = detachedExecutionContext();
  }
  return { db: c.get("db"), env: c.env, ctx, language: staffLanguage(c.req.raw) };
}

/** The app as stored, after bringing a bundled one in step with the deployed code. */
async function loadApp(c: Context<{ Bindings: Env }>, id: string): Promise<PluginInstallation> {
  const db = c.get("db");
  await syncBundledPlugin(db, id);
  return requirePluginInstallation(db, id);
}

const idParams = z.object({ id: z.string().regex(PLUGIN_ID_PATTERN).openapi({ description: "The app's id (vendor.name)." }) });
const revisionSchema = z.number().int().min(1).openapi({ description: "The app's current revision (every change advances it)." });

// ── List ──

const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.apps.list",
  permission: PERMISSIONS.APPS_VIEW,
  agent: { limits: { response: 65_536 }, stability: "internal" },
  when: "Use when asked which apps or integrations are installed and running in the store.",
  tags: ["Admin - Apps"],
  summary: "List installed apps",
  description: "Apps compiled into this deployment appear as installed (not running) until a Super Admin activates them.",
  responses: {
    200: jsonResponse("Installed apps", successEnvelope(z.object({
      apps: z.array(appSummarySchema),
      available: z.array(appListingSchema).openapi({ description: "First-party apps not bundled into this deployment: each installs with its installCommand, then a deploy." }),
      liveInstalls: z.boolean(),
    }))),
  },
  onlyErrors: [401, 403],
});

app.openapi(listRoute, async (c) => {
  const db = c.get("db");
  await syncBundledPlugins(db);
  const { installations, unreadable } = await readPluginInstallations(db);
  const readable = await readableAppObjects(db, installations.flatMap((installation) => installation.grant?.readAppObjects ?? []));
  const apps = [...installations.map((installation) => summary(installation, readable)), ...unreadable.map(unreadableSummary)].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const installed = new Set(apps.map((entry) => entry.id));
  const available = PLUGIN_CATALOG.filter((entry) => !installed.has(entry.id)).map(catalogListing);
  return ok(c, { apps, available, liveInstalls: liveInstalls(c) });
});

/**
 * An installed app whose saved manifest this release cannot read: it cannot
 * run, so it is listed as failed with the reason instead of vanishing from
 * the page (a bundled one is rewritten from the deployed code by the sync).
 */
function unreadableSummary(installation: UnreadablePluginInstallation): ReturnType<typeof summary> {
  return {
    id: installation.pluginId,
    name: installation.name ?? installation.pluginId,
    version: installation.version,
    description: "",
    translations: null,
    author: { name: "", url: null },
    homepage: null,
    tagline: null,
    icon: null,
    categories: [],
    countries: null,
    source: installation.source,
    status: "failed",
    needsApproval: false,
    signed: false,
    failureReason: installation.failureReason
      ?? `Reinstall needed: this release cannot read the saved version ${installation.version} of this app, so it is not running.`,
    revision: installation.revision,
    installedAt: iso(installation.installedAt),
    activatedAt: isoOrNull(installation.activatedAt),
    updatedAt: iso(installation.updatedAt),
    featureCount: { on: 0, total: 0 },
    deliveryPlaces: [],
    functions: [],
    extensions: [],
  };
}

function catalogListing(entry: (typeof PLUGIN_CATALOG)[number]) {
  const { listing } = entry;
  return {
    id: entry.id,
    name: listing.name,
    version: listing.version,
    description: listing.description,
    translations: listing.translations ?? null,
    author: { name: listing.author.name, url: listing.author.url ?? null },
    homepage: listing.homepage ?? null,
    ...listingSummary(entry.id, listing, entry.sha256),
    ...listingDetail(entry.id, listing, entry.sha256),
    installCommand: `pnpm plugin add ${entry.source}`,
  };
}

// ── Listing images ──

const assetRoute = createRoute({
  method: "get",
  path: "/{id}/assets/{asset}",
  operationId: "dashboard.apps.asset_get",
  // An app's icon and screenshots: any staff member, since Settings pages
  // (payments, shipping) show the icon of the app behind a method.
  permission: { anyOf: ANY_STAFF },
  agent: {
    exposure: "excluded",
    reason: "Image bytes for the dashboard's app cards and app pages; agents read an app's listing from dashboard.apps.list and dashboard.apps.get.",
    stability: "internal",
  },
  tags: ["Admin - Apps"],
  summary: "Read an app's icon, one of its screenshots or a provider's icon",
  description: "The image the listing names, checked again before it is served (an SVG cannot run code or load anything). A `v` equal to the app's current fingerprint is cached for a year.",
  request: {
    params: idParams.extend({ asset: z.string().regex(PLUGIN_ASSET_NAME).openapi({ description: "icon, screenshot-1 to screenshot-6, or provider-<provider id>." }) }),
    query: z.object({ v: z.string().max(64).optional().openapi({ description: "The fingerprint from the listing's address." }) }),
  },
  responses: {
    200: {
      description: "The image",
      content: {
        "image/svg+xml": { schema: z.string().openapi({ format: "binary" }) },
        "image/png": { schema: z.string().openapi({ format: "binary" }) },
        "image/jpeg": { schema: z.string().openapi({ format: "binary" }) },
        "image/webp": { schema: z.string().openapi({ format: "binary" }) },
      },
    },
  },
  onlyErrors: [401, 403, 404],
});

app.openapi(assetRoute, async (c) => {
  const { id, asset } = c.req.valid("param");
  const version = c.req.valid("query").v ?? "";
  const missing = () => new Response(JSON.stringify({ success: false, error: { code: "not_found", message: "Image not found" } }), {
    status: 404,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });
  const installation = await requirePluginInstallation(c.get("db"), id).catch(() => null);
  let response: Response | null = null;
  if (installation) {
    // Off features' provider marks too: the features list shows them.
    const target = pluginAssetPath(installation.declaredManifest, asset);
    if (!target) return missing();
    const current = version.length >= 16 && installation.bundleSha256.startsWith(version);
    const file = await installedPluginAsset(c.env, installation, target.path);
    // The deployed images belong to the deployed code; another installed version is not cached.
    if (file) response = pluginAssetResponse(file.bytes, target.path, target.role, current && file.deployed);
  } else {
    const entry = PLUGIN_CATALOG.find((candidate) => candidate.id === id);
    const target = entry ? pluginAssetPath(entry.listing, asset) : null;
    const bytes = entry && target ? await compiledPluginAsset(id, target.path) : null;
    if (entry && target && bytes) {
      response = pluginAssetResponse(bytes, target.path, target.role, version.length >= 16 && entry.sha256.startsWith(version));
    }
  }
  return response ?? missing();
});

// ── Dashboard surfaces of active apps ──

const surfaceRouteSchema = z.object({
  name: z.string(),
  methods: z.array(z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"])),
});

const appAdminSurfacesSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable().openapi({ description: "Same-origin address of the app's icon (SVG or PNG), or null." }),
  storeChat: z.boolean().openapi({ description: "Turned on the store's chat: the dashboard shows its button, with this app's icon and name, beside the search." }),
  pages: z.array(appPageSchema),
  cards: z.array(z.object({ id: z.string(), target: z.enum(PLUGIN_ADMIN_TARGETS), title: z.string(), route: z.string() })),
  actions: z.array(z.object({
    id: z.string(),
    target: z.enum(PLUGIN_ADMIN_TARGETS),
    label: z.string(),
    route: z.string(),
    bulk: z.boolean(),
    destructive: z.boolean(),
  })),
  widgets: z.array(z.object({ id: z.string(), title: z.string(), route: z.string() })),
  rights: z.array(z.string()).openapi({ description: "The app's own rights the caller has, by id: what its full screens show them. Each route asks again." }),
  screens: z.array(appScreenSchema).openapi({ description: "Full screens (the app's own code in a sealed frame) the caller may open, each at /app-screen/<app id>/<screen id> of the dashboard." }),
  /** Columns (and filters) on the products, orders and customers lists; ask for them with appColumns / appFilter. */
  listColumns: z.array(z.object({
    key: z.string().openapi({ description: "<app id>/<column id>: what appColumns and appFilter name." }),
    id: z.string(),
    target: z.enum(PLUGIN_LIST_RESOURCES),
    title: z.string(),
    type: z.enum(PLUGIN_LIST_COLUMN_TYPES),
    filterable: z.boolean(),
  })),
  /** The app's admin routes: buttons and forms in its UI may call only these, with these methods. */
  routes: z.array(surfaceRouteSchema),
  /** Its providers: dashboard search opens each one's setup where its capability lives. */
  providers: z.array(appProviderEntrySchema),
  merchantHosts: z.array(z.string()).nullable().openapi({ description: "Hosts the store owner agreed the app sends to, for its forms' address fields; null: the app does not ask for any." }),
  imageHosts: z.array(z.string()).openapi({ description: "Hosts whose images the app's pages may draw: its approved outside hosts and the store's media." }),
  translations: appTranslationsSchema.optional(),
}).openapi("AppAdminSurfaces");

const surfacesRoute = createRoute({
  method: "get",
  path: "/surfaces",
  operationId: "dashboard.apps.surfaces",
  permission: { permission: PERMISSIONS.APPS_VIEW, orOfApp: true },
  agent: { limits: { response: 65_536 }, stability: "internal" },
  when: "Use when asked what pages, cards, actions or widgets active apps add to the dashboard.",
  tags: ["Admin - Apps"],
  summary: "List what active apps add to the dashboard",
  description: "Pages (navigation entries, with their tabs), full screens, resource cards, actions, home widgets and providers of every active app, from their manifests, as far as the caller may open them. Their content comes from each app's own admin routes.",
  responses: { 200: jsonResponse("Dashboard surfaces of active apps", successEnvelope(z.object({ apps: z.array(appAdminSurfacesSchema) }))) },
  onlyErrors: [401, 403],
});

app.openapi(surfacesRoute, async (c) => {
  const installations = await listPluginInstallations(c.get("db"));
  const held = c.get("adminPermissions");
  const viewsApps = held.has(PERMISSIONS.APPS_VIEW);
  const media = resolveMediaUrl("image", c.env.CDN_DOMAIN_URL);
  const mediaHosts = URL.canParse(media) ? [new URL(media).host] : [];
  const apps = installations
    .filter((installation) => installation.status === "active" && installation.grant !== null)
    .map((installation) => {
      const { admin, routes, name, translations } = installation.manifest;
      const staff = staffInApp(installation, held);
      // What draws on a route follows it. An action stays listed for who may only look: the dashboard offers it to who may act.
      const opens = (routeName: string, methods = ["GET"]) =>
        routes.admin.some((route) => route.name === routeName && methods.some((method) => staff.opens(route, method)));
      return {
        id: installation.pluginId,
        name,
        icon: listingSummary(installation.pluginId, installation.declaredManifest, installation.bundleSha256).icon,
        storeChat: admin.storeChat !== undefined,
        rights: staff.rights("GET"),
        pages: admin.pages.map(pageEntry).flatMap((page) => {
          if (!page.tabs) return opens(page.route) ? [page] : [];
          const tabs = page.tabs.filter((tab) => opens(tab.route));
          return tabs[0] ? [{ ...page, route: tabs[0].route, tabs }] : [];
        }),
        cards: admin.cards.filter((card) => opens(card.route)).map((card) => ({ id: card.id, target: card.target, title: card.title, route: card.route })),
        actions: admin.actions.filter((action) => opens(action.route, ["GET", "POST"])).map((action) => ({
          id: action.id,
          target: action.target,
          label: action.label,
          route: action.route,
          bulk: action.bulk,
          destructive: action.destructive,
        })),
        widgets: admin.widgets.filter((widget) => opens(widget.route)).map((widget) => ({ id: widget.id, title: widget.title, route: widget.route })),
        screens: admin.screens.filter((screen) => staff.opens(screen, "GET")).map(screenEntry),
        listColumns: (viewsApps ? admin.listColumns : []).map((column) => ({
          key: `${installation.pluginId}/${column.id}`,
          id: column.id,
          target: column.target,
          title: column.title,
          type: column.type,
          filterable: column.filterable,
        })),
        routes: routes.admin.map((route) => ({ name: route.name, methods: [...route.methods] })),
        providers: (viewsApps ? installation.manifest.providers : []).map((provider) => providerEntry(installation, provider)),
        merchantHosts: installation.manifest.merchantHosts ? installation.merchantHosts.map(({ host }) => host) : null,
        imageHosts: [...installation.manifest.allowedHosts, ...mediaHosts],
        translations: translations ?? null,
      };
    })
    .filter((surfaces) => surfaces.pages.length + surfaces.cards.length + surfaces.actions.length + surfaces.widgets.length
      + surfaces.screens.length + surfaces.listColumns.length + surfaces.providers.length > 0 || surfaces.storeChat)
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  return ok(c, { apps });
});

// ── Storefront problems (before `/{id}`) ──

const storefrontProblemSchema = z.object({
  /** The app. */
  id: z.string(),
  /** What the store could not show, why, and what it showed instead (the app's log line). */
  message: z.string(),
  kind: z.enum(["section", "component", "skin"]).nullable(),
  /** The section type, component type or skin id. */
  type: z.string().nullable(),
  /** A component's slot or a skin's target (`product_card`, `section:usp_strip`). */
  target: z.string().nullable(),
  /** Why: the store cannot run this version here, the app answered late, its code failed, what it drew broke the limits, or it left the part out. */
  reason: z.enum(STOREFRONT_INCIDENT_REASONS).nullable(),
  at: z.string(),
}).openapi("AppStorefrontProblem");

const storefrontProblemsRoute = createRoute({
  method: "get",
  path: "/storefront-problems",
  operationId: "dashboard.apps.storefront_problems_list",
  // Which apps' storefront parts the store recently drew without: the app
  // pages and the theme editor (where those parts are placed) both show it.
  permission: { anyOf: [PERMISSIONS.APPS_VIEW, PERMISSIONS.SETTINGS_THEME_EDIT] },
  agent: { limits: { response: 65_536 }, stability: "internal" },
  when: "Use when an app is slow, or its section or block does not show on the website: which apps' parts the store drew without in the last day, and why.",
  tags: ["Admin - Apps"],
  summary: "List apps whose storefront parts the store recently drew without",
  description: "The newest storefront render problem of each installed app with storefront parts in the last 24 hours: a section, block or skin a page was drawn without (unavailable, late, failed or refused), as written in the app's log. Pages never fail because of it; the store draws its own instead.",
  responses: { 200: jsonResponse("Recent storefront problems, newest first", successEnvelope(z.object({ problems: z.array(storefrontProblemSchema) }))) },
  onlyErrors: [401, 403],
});

app.openapi(storefrontProblemsRoute, async (c) => {
  const db = c.get("db");
  const installations = await listPluginInstallations(db);
  const withStorefront = installations.filter((installation) => pluginHasStorefrontModule(installation.manifest.storefront));
  const { recentStorefrontProblems } = await import("../../plugins/storefront-incidents");
  const problems = await recentStorefrontProblems(db, withStorefront.map((installation) => installation.pluginId));
  const kinds = new Set(["section", "component", "skin"]);
  return ok(c, {
    problems: problems.map((problem) => ({
      id: problem.pluginId,
      message: problem.message,
      kind: problem.kind !== null && kinds.has(problem.kind) ? problem.kind as "section" | "component" | "skin" : null,
      type: problem.type,
      target: problem.target,
      reason: problem.reason,
      at: iso(problem.at),
    })),
  });
});

// ── Registry, upload, update and emergency stop (apps-lifecycle.ts; before `/{id}`) ──

registerAppLifecycleRoutes(app, { detail, detailSchema: appDetailSchema, lifecycleContext: lifecycleContext as never });

// ── Data from removed apps (apps-removed-data.ts; before `/{id}`) ──

registerRemovedAppDataRoutes(app);

// ── Checkout order of apps at function points (apps-function-order.ts; before `/{id}`) ──

registerFunctionOrderRoutes(app);

// ── Files staff give an app's admin form (apps-uploads.ts) ──

registerAppUploadRoutes(app);

// ── An app's full screens (apps-screens.ts) ──

registerAppScreenRoutes(app);

// ── Get ──

const getRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "dashboard.apps.get",
  permission: PERMISSIONS.APPS_VIEW,
  agent: { limits: { response: 65_536 }, stability: "internal" },
  when: "Use when inspecting one installed app: what it asks to access, its settings and its scheduled jobs.",
  tags: ["Admin - Apps"],
  summary: "Get one app: what it asks to access, its settings and its jobs",
  request: { params: idParams },
  responses: { 200: jsonResponse("The app", successEnvelope(z.object({ app: appDetailSchema }))) },
  onlyErrors: [401, 403, 404],
});

app.openapi(getRoute, async (c) => {
  const installation = await loadApp(c, c.req.valid("param").id);
  return ok(c, { app: await detail(c, installation) });
});

// ── Activate (approve the grant) ──

const activateRoute = createRoute({
  method: "post",
  path: "/{id}/activate",
  operationId: "dashboard.apps.activate",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    batch: "forbidden",
    revision: "required",
    limits: { request: 131_072, response: 65_536 },
    reason: "Approving an app's access to store data, network hosts and the storefront is a Super Admin's consent in the dashboard; agents can read the request and stop or remove apps.",
    stability: "internal",
  },
  tags: ["Admin - Apps"],
  summary: "Approve an app's access and start it (Super Admin)",
  description: "Records the approved grant and the approving Super Admin; the app's API writes are recorded as theirs. Runs the app's install (first time) and activate hooks; a failing hook is reported, not fatal.",
  request: { params: idParams, body: jsonBody(z.object({
    expectedRevision: revisionSchema,
    grantKey: z.string().min(2).max(65_536),
    appObjects: z.array(z.string().max(192)).max(PLUGIN_READ_APP_OBJECTS_MAX).optional()
      .openapi({ description: "The other apps' types that were shown as there to read (`appObjects`, asked or agreed): only these are agreed to. Left out: none." }),
  })) },
  responses: { 200: jsonResponse("Active", successEnvelope(z.object({ app: appDetailSchema, hookError: z.string().nullable(), services: serviceAnswersSchema }))) },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(activateRoute, async (c) => {
  const actor = c.get("user") as { id?: string; isSuperAdmin?: boolean } | undefined;
  // Consent is a person's: a Super Admin in the dashboard, never an agent or a plugin.
  if (!actor?.id || actor.isSuperAdmin !== true || c.get("agentPrincipal") || c.get("pluginPrincipal")) {
    throw new ForbiddenError("Only the store owner can approve an app's access.");
  }
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const current = await loadApp(c, id);
  if (!runtimeAvailable(c, current)) {
    throw new ConflictError(current.source === "bundled"
      ? "This app's code is not in this deployment. Add it with pnpm plugin add, then deploy."
      : "This store runs only built-in apps now. Turn live installs on with a deploy, or build this app in.");
  }
  const { activatePluginWithHooks } = await lifecycle();
  const result = await activatePluginWithHooks(lifecycleContext(c), id, {
    actorUserId: actor.id,
    expectedRevision: body.expectedRevision,
    expectedGrantKey: body.grantKey,
    shownAppObjects: body.appObjects ?? [],
  });
  return ok(c, { app: await detail(c, result.installation), hookError: result.hookError, services: result.services });
});

// ── Hosts the merchant types ──

const allowHostRoute = createRoute({
  method: "post",
  path: "/{id}/merchant-hosts",
  operationId: "dashboard.apps.merchant_hosts.allow",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    batch: "forbidden",
    reason: "Letting an app send store data to a new address is a Super Admin's consent in the dashboard, asked at that moment.",
    stability: "internal",
  },
  tags: ["Admin - Apps"],
  summary: "Let an app send to the host of an address the merchant typed (Super Admin)",
  description: "Only for an app approved to ask (`merchantHosts`). Keeps the exact host, who agreed and when; at most 20.",
  request: { params: idParams, body: jsonBody(z.object({ address: z.string().min(1).max(OUTBOUND_URL_MAX_LENGTH) })) },
  responses: { 200: jsonResponse("The hosts agreed to", successEnvelope(z.object({ hosts: z.array(z.string()) }))) },
  onlyErrors: [400, 401, 403, 404, 409],
});

app.openapi(allowHostRoute, async (c) => {
  const actor = c.get("user") as { id?: string; isSuperAdmin?: boolean } | undefined;
  // Consent is a person's: a Super Admin in the dashboard, never an agent or a plugin.
  if (!actor?.id || actor.isSuperAdmin !== true || c.get("agentPrincipal") || c.get("pluginPrincipal")) {
    throw new ForbiddenError("Only the store owner can let an app send to a new address.");
  }
  const host = merchantHostOf(c.req.valid("json").address);
  if (!host) throw new PluginError("merchant_host_invalid", "Use a public https address, such as https://hooks.example.com/orders.");
  const next = await setMerchantHost(c.get("db"), c.req.valid("param").id, { host, allowed: true, actorUserId: actor.id, audit: `The store owner agreed that the app sends to ${host}.` });
  return ok(c, { hosts: next.merchantHosts.map((entry) => entry.host) });
});

const removeHostRoute = createRoute({
  method: "delete",
  path: "/{id}/merchant-hosts/{host}",
  operationId: "dashboard.apps.merchant_hosts.remove",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: { risk: "write", batch: "forbidden", stability: "internal" },
  when: "Use when an app should no longer send to an address the merchant typed.",
  tags: ["Admin - Apps"],
  summary: "Stop an app from sending to a host the merchant agreed to",
  description: "Ends at the app's next request, also in a run that has begun.",
  request: { params: idParams.extend({ host: z.string().min(1).max(260) }) },
  responses: { 200: jsonResponse("The hosts left", successEnvelope(z.object({ hosts: z.array(z.string()) }))) },
  onlyErrors: [401, 403, 404, 409],
});

app.openapi(removeHostRoute, async (c) => {
  const { id, host } = c.req.valid("param");
  const actor = c.get("user") as { id?: string } | undefined;
  const next = await setMerchantHost(c.get("db"), id, { host, allowed: false, actorUserId: actor?.id ?? null, audit: `The app may no longer send to ${host}.` });
  return ok(c, { hosts: next.merchantHosts.map((entry) => entry.host) });
});

// ── Deactivate ──

const deactivateRoute = createRoute({
  method: "post",
  path: "/{id}/deactivate",
  operationId: "dashboard.apps.deactivate",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: { risk: "security", batch: "forbidden", revision: "required", limits: { request: 16_384, response: 65_536 }, stability: "internal" },
  when: "Use when the merchant wants an installed app stopped while keeping its data and settings.",
  tags: ["Admin - Apps"],
  summary: "Stop an app (its data and settings stay)",
  request: { params: idParams, body: jsonBody(z.object({ expectedRevision: revisionSchema })) },
  responses: { 200: jsonResponse("Stopped", successEnvelope(z.object({ app: appDetailSchema, hookError: z.string().nullable() }))) },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(deactivateRoute, async (c) => {
  const { id } = c.req.valid("param");
  const { deactivatePluginWithHooks } = await lifecycle();
  const result = await deactivatePluginWithHooks(lifecycleContext(c), id, { expectedRevision: c.req.valid("json").expectedRevision });
  return ok(c, { app: await detail(c, result.installation), hookError: result.hookError });
});

// ── A blocking function's failure policy (the store's override) ──

const functionBlockingRoute = createRoute({
  method: "post",
  path: "/{id}/functions/{point}/blocking",
  operationId: "dashboard.apps.function_blocking_update",
  // A blocking function's failure policy: letting checkout continue narrows
  // (manage); blocking again is also Super Admin only (enforced by the route).
  permission: PERMISSIONS.APPS_MANAGE,
  // A blocking function's failure policy: letting checkout continue when it
  // fails only narrows the app's grant, so agents may (the route refuses
  // blocking again to anyone but a Super Admin in the dashboard).
  agent: { risk: "security", batch: "forbidden", revision: "required", limits: { request: 4096, response: 65_536 }, stability: "internal" },
  when: "Use when an app's blocking checkout function is failing and the merchant wants checkout to take orders without it (blocking false); approving it as blocking again is the store owner's step in the dashboard.",
  tags: ["Admin - Apps"],
  summary: "Let checkout continue when an app's function fails, or let it block checkout again",
  description: "For a function the app asks to run as blocking (`onError: \"block\"`). `blocking: false` lets checkout continue when it fails: the store's approval of that blocking is withdrawn (it never grants more), the function keeps running as an optional one, and an update keeps the choice. `blocking: true` approves it as blocking again, a Super Admin's consent like activation. Either change is written to the app's log with who made it.",
  request: {
    params: idParams.extend({ point: z.enum(PLUGIN_FUNCTION_POINTS).openapi({ description: "The function point (`cart.validate`, `cart.line_prices`, …)." }) }),
    body: jsonBody(z.object({ blocking: z.boolean(), expectedRevision: revisionSchema }).strict()),
  },
  responses: {
    200: jsonResponse("Saved", successEnvelope(z.object({ app: appDetailSchema, changed: z.boolean().openapi({ description: "False when it was already so." }) }))),
  },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(functionBlockingRoute, async (c) => {
  const actor = c.get("user") as { id?: string; name?: string | null; isSuperAdmin?: boolean } | undefined;
  const { id, point } = c.req.valid("param");
  const body = c.req.valid("json");
  // Blocking again approves the app pausing checkout: a person's consent, as activation is.
  if (body.blocking && (!actor?.id || actor.isSuperAdmin !== true || c.get("agentPrincipal") || c.get("pluginPrincipal"))) {
    throw new ForbiddenError("Only the store owner can let an app block checkout.");
  }
  await loadApp(c, id);
  const who = actor?.name?.trim() || actor?.id || (c.get("agentPrincipal") ? "an agent" : "a staff member");
  // The change and its record in the app's log are one write; the store's list keeps who and when.
  const result = await setPluginFunctionBlocking(c.get("db"), id, {
    point,
    blocking: body.blocking,
    expectedRevision: body.expectedRevision,
    actorUserId: actor?.id ?? null,
    audit: body.blocking
      ? `${point}: approved as blocking again by ${who}; checkout refuses orders when it fails.`
      : `${point}: ${who} let checkout continue when it fails; it runs as an optional function until the store owner lets it block again.`,
  });
  return ok(c, { app: await detail(c, result.installation), changed: result.changed });
});

// ── Features ──

const featureParams = idParams.extend({
  featureId: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/).openapi({ description: "The feature's id (manifest.features[].id)." }),
});
const featureResultSchema = successEnvelope(z.object({
  app: appDetailSchema,
  changed: z.boolean().openapi({ description: "False when the feature was already in that state." }),
  hookError: z.string().nullable(),
  services: serviceAnswersSchema,
}));

const featuresListRoute = createRoute({
  method: "get",
  path: "/{id}/features",
  operationId: "dashboard.apps.features_list",
  // Features: listing is a read; turning one on is also Super Admin only
  // (enforced by the route: it approves the feature's access).
  permission: PERMISSIONS.APPS_VIEW,
  // Features (`manifest.features`): reading them is a plain read; turning one
  // on approves its access, a Super Admin's consent in the dashboard like
  // activation; turning one off only narrows access, so agents may.
  agent: { limits: { response: 65_536 }, stability: "internal" },
  when: "Use when asked what an app's optional features are, which are on and what access each needs.",
  tags: ["Admin - Apps"],
  summary: "List an app's features: which are on, and what each asks for",
  description: "Each feature starts off. Turning one on asks a Super Admin to approve that feature's own access (dashboard.apps.feature_enable); turning one off revokes it at once.",
  request: { params: idParams },
  responses: {
    200: jsonResponse("Features", successEnvelope(z.object({ revision: z.number().int(), status: z.enum(["installed", "active", "disabled", "failed"]), features: z.array(appFeatureSchema) }))),
  },
  onlyErrors: [401, 403, 404],
});

app.openapi(featuresListRoute, async (c) => {
  const installation = await loadApp(c, c.req.valid("param").id);
  return ok(c, { revision: installation.revision, status: installation.status, features: await featureRows(installation, await heldRights(c.get("db"), installation, staffLanguage(c.req.raw)), staffLanguage(c.req.raw)) });
});

const featureEnableRoute = createRoute({
  method: "post",
  path: "/{id}/features/{featureId}/enable",
  operationId: "dashboard.apps.feature_enable",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    batch: "forbidden",
    revision: "required",
    limits: { request: 131_072, response: 65_536 },
    reason: "Turning on an app feature approves its access to store data and outside services: a Super Admin's consent in the dashboard. Agents list features and turn them off.",
    stability: "internal",
  },
  tags: ["Admin - Apps"],
  summary: "Turn on one of an app's features and approve its access (Super Admin)",
  description: "The app must be on. Approves only this feature's scopes and hosts (grantKey: the feature's, as shown), records the approving Super Admin as the app's acting user, then runs the app's enable hook. Its providers, settings, routes and jobs start with the write.",
  request: { params: featureParams, body: jsonBody(z.object({ expectedRevision: revisionSchema, grantKey: z.string().min(2).max(65_536) })) },
  responses: { 200: jsonResponse("On", featureResultSchema) },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(featureEnableRoute, async (c) => {
  const actor = c.get("user") as { id?: string; isSuperAdmin?: boolean } | undefined;
  // Consent is a person's: a Super Admin in the dashboard, never an agent or a plugin.
  if (!actor?.id || actor.isSuperAdmin !== true || c.get("agentPrincipal") || c.get("pluginPrincipal")) {
    throw new ForbiddenError("Only the store owner can approve a feature's access.");
  }
  const { id, featureId } = c.req.valid("param");
  const body = c.req.valid("json");
  await loadApp(c, id);
  const { setPluginFeatureWithHooks } = await lifecycle();
  const result = await setPluginFeatureWithHooks(lifecycleContext(c), id, {
    feature: featureId,
    enabled: true,
    expectedRevision: body.expectedRevision,
    expectedGrantKey: body.grantKey,
    actorUserId: actor.id,
  });
  return ok(c, { app: await detail(c, result.installation), changed: result.changed, hookError: result.hookError, services: result.services });
});

const featureDisableRoute = createRoute({
  method: "post",
  path: "/{id}/features/{featureId}/disable",
  operationId: "dashboard.apps.feature_disable",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: { risk: "security", batch: "forbidden", revision: "required", limits: { request: 16_384, response: 65_536 }, stability: "internal" },
  when: "Use when turning off one feature of an installed app and revoking that feature's access.",
  tags: ["Admin - Apps"],
  summary: "Turn off one of an app's features (its access is revoked)",
  description: "Runs the app's disable hook while the feature is still on, then revokes the feature's scopes and hosts and stops its providers, routes and jobs. Its settings stay for when it is turned on again.",
  request: { params: featureParams, body: jsonBody(z.object({ expectedRevision: revisionSchema })) },
  responses: { 200: jsonResponse("Off", featureResultSchema) },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(featureDisableRoute, async (c) => {
  const { id, featureId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { setPluginFeatureWithHooks } = await lifecycle();
  const result = await setPluginFeatureWithHooks(lifecycleContext(c), id, {
    feature: featureId,
    enabled: false,
    expectedRevision: body.expectedRevision,
  });
  return ok(c, { app: await detail(c, result.installation), changed: result.changed, hookError: result.hookError, services: result.services });
});

// ── Settings ──

const settingsRoute = createRoute({
  method: "put",
  path: "/{id}/settings",
  operationId: "dashboard.apps.settings_update",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: { risk: "security", batch: "forbidden", revision: "required", limits: { request: 131_072, response: 65_536 }, stability: "internal" },
  when: "Use when changing an installed app's settings (API keys, options); replaces its whole settings document.",
  tags: ["Admin - Apps"],
  summary: "Save an app's settings",
  description: "The whole settings document, validated against the app's schema. A secret is write-only: send a new value to set it, null to clear it, or leave it out to keep it. `translations` (translatable settings only, store language code → key → text) replaces the stored translations; left out, they stay.",
  request: {
    params: idParams,
    body: jsonBody(z.object({
      expectedRevision: revisionSchema,
      values: z.record(z.string(), settingValueSchema),
      translations: z.record(z.string(), z.record(z.string(), z.string().nullable())).optional().openapi({ description: "Translatable settings in the store's other languages (code → key → text; empty or null: that language falls back)." }),
    })),
  },
  responses: { 200: jsonResponse("Saved", successEnvelope(z.object({ app: appDetailSchema, services: serviceAnswersSchema }))) },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(settingsRoute, async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const context = lifecycleContext(c);
  // The services buyers already meet keep working: new keys are tried before they replace the old ones.
  let asked: Awaited<ReturnType<typeof tryServicesInUse>> = { tried: [], services: [] };
  const installation = await writePluginSettings(c.get("db"), id, body.values, {
    expectedRevision: body.expectedRevision,
    check: async (candidate, current) => { asked = await tryServicesInUse(context, candidate, current); },
    ...(body.translations !== undefined ? { translations: body.translations } : {}),
    credentialEncryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
  });
  for (const { declaration, result } of asked.tried) await recordProviderConnectionTest(c.get("db"), installation, declaration, result);
  // Saving keys can make a waiting SMS provider ready; features adopt in the lifecycle.
  // One that just gave no answer is not asked again in the same breath.
  if (asked.services.length === 0) await putServicesToUse(context, installation);
  return ok(c, { app: await detail(c, installation), services: asked.services });
});

// ── Uninstall ──

const uninstallRoute = createRoute({
  method: "post",
  path: "/{id}/uninstall",
  operationId: "dashboard.apps.uninstall",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: { risk: "security", batch: "forbidden", revision: "required", limits: { request: 16_384, response: 16_384 }, stability: "internal" },
  when: "Use when the merchant wants an app removed, keeping or deleting its stored data.",
  tags: ["Admin - Apps"],
  summary: "Uninstall an app, keeping or deleting its data",
  description: "keepData true keeps everything the app owns, its settings included, and a reinstall takes it back; until then dashboard.apps.removed_data_list lists it. keepData false permanently deletes it: stored records, key/value data, custom fields (with their values), the roles it granted customers, its jobs, logs, delivery history, settings and files; catalogue items it created stay, and those in the trash are permanently deleted unless the store must keep them (inventory history, orders, a file still shown). Confirm that choice in plain words first. An app compiled into this deployment appears again as installed; remove it from the deployment with pnpm plugin remove.",
  request: { params: idParams, body: jsonBody(z.object({ expectedRevision: revisionSchema, keepData: z.boolean() })) },
  responses: {
    200: jsonResponse("Uninstalled", successEnvelope(z.object({
      id: z.string(),
      uninstalled: z.literal(true),
      keepData: z.boolean(),
      hookError: z.string().nullable(),
      catalogDeleted: z.number().int().openapi({ description: "Trashed catalogue items it created that were permanently deleted (keepData false)." }),
      catalogKept: z.number().int().openapi({ description: "Trashed ones the store must keep; they stay in the trash." }),
    }))),
  },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(uninstallRoute, async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const { uninstallPluginWithHooks } = await lifecycle();
  const result = await uninstallPluginWithHooks(lifecycleContext(c), id, body);
  return ok(c, {
    id,
    uninstalled: true as const,
    keepData: body.keepData,
    hookError: result.hookError,
    catalogDeleted: result.catalogDeleted,
    catalogKept: result.catalogKept,
  });
});

// ── Logs ──

const logsRoute = createRoute({
  method: "get",
  path: "/{id}/logs",
  operationId: "dashboard.apps.logs_list",
  permission: PERMISSIONS.APPS_VIEW,
  agent: { limits: { response: 65_536 }, stability: "internal" },
  when: "Use when debugging an app: its newest masked log lines.",
  tags: ["Admin - Apps"],
  summary: "An app's newest log lines (masked), newest first",
  request: {
    params: idParams,
    query: z.object({
      before: z.string().min(1).max(64).optional().openapi({ description: "`nextCursor` of the previous page." }),
      limit: z.coerce.number().int().min(1).max(APP_LOG_PAGE_MAX).default(50),
    }),
  },
  responses: { 200: jsonResponse("Log lines", successEnvelope(z.object({ lines: z.array(appLogLineSchema), nextCursor: z.string().nullable() }))) },
  onlyErrors: [400, 401, 403, 404],
});

app.openapi(logsRoute, async (c) => {
  const { id } = c.req.valid("param");
  const query = c.req.valid("query");
  await requirePluginInstallation(c.get("db"), id);
  const lines = await listPluginLogs(c.get("db"), id, { limit: query.limit, before: query.before ?? null });
  return ok(c, {
    lines: lines.map((line) => ({ ...line, createdAt: iso(line.createdAt) })),
    nextCursor: lines.length === query.limit ? lines[lines.length - 1]!.id : null,
  });
});

// ── Deliveries ──

const deliveriesRoute = createRoute({
  method: "get",
  path: "/{id}/deliveries",
  operationId: "dashboard.apps.deliveries_list",
  permission: PERMISSIONS.APPS_VIEW,
  agent: { limits: { response: 65_536 }, stability: "internal" },
  when: "Use when checking what events were delivered to an app and which failed.",
  tags: ["Admin - Apps"],
  summary: "List an app's deliveries, newest first",
  request: {
    params: idParams,
    query: z.object({
      status: z.enum(PLUGIN_EVENT_DELIVERY_STATUSES).optional(),
      cursor: z.string().min(1).max(64).optional().openapi({ description: "`nextCursor` of the previous page." }),
      limit: z.coerce.number().int().min(1).max(PLUGIN_DELIVERY_LIST_MAX_LIMIT).default(25),
    }),
  },
  responses: { 200: jsonResponse("Deliveries", successEnvelope(z.object({ deliveries: z.array(appDeliverySchema), nextCursor: z.string().nullable() }))) },
  onlyErrors: [400, 401, 403, 404],
});

app.openapi(deliveriesRoute, async (c) => {
  const { id } = c.req.valid("param");
  await requirePluginInstallation(c.get("db"), id);
  const page = await listPluginEventDeliveries(c.get("db"), id, c.req.valid("query"));
  return ok(c, { deliveries: page.deliveries.map(deliveryResponse), nextCursor: page.nextCursor });
});

const retryRoute = createRoute({
  method: "post",
  path: "/{id}/deliveries/{deliveryId}/retry",
  operationId: "dashboard.apps.delivery_retry",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: { risk: "security", openWorld: true, batch: "forbidden", limits: { request: 16_384, response: 16_384 }, stability: "internal" },
  when: "Use when a failed or exhausted event delivery to an app should be sent again.",
  tags: ["Admin - Apps"],
  summary: "Send a failed, exhausted or cancelled delivery to the app again",
  request: { params: idParams.extend({ deliveryId: z.string().min(1).max(64) }) },
  responses: { 200: jsonResponse("The delivery, queued for a fresh retry cycle", successEnvelope(z.object({ delivery: appDeliverySchema }))) },
  onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(retryRoute, async (c) => {
  const { id, deliveryId } = c.req.valid("param");
  const db = c.get("db");
  const delivery = await retryPluginEventDelivery(db, id, deliveryId);
  await afterResponse(c, "app delivery retry", async () => {
    const { sendEventDeliveries } = await import("../../events/dispatch");
    await sendEventDeliveries(db, c.env, executionContextOf(c), [{ type: "plugins.deliver", deliveryId }]);
  });
  return ok(c, { delivery: deliveryResponse(delivery) });
});

export { app as adminAppRoutes };
