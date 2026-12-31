import { CATALOG_CHANNEL_IDS } from "@scalius/shared/sales-channels";
import { storeLimits } from "@scalius/shared/capacity";
import { FEED_FILE_START_PATTERN } from "@scalius/shared/catalog-feed-files";

/** Feed files the dashboard lists at most: 2,000 files hold 2M products at small capacity, 10M at standard capacity. */
const FEED_FILES_MAX = 2_000;
import type { Database } from "@scalius/database/client";
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";

import {
  resolveStorefrontAppTemplateTheme,
  storefrontTemplateReleaseOf,
  resolveStorefrontPagePresetSections,
  storefrontAppTemplateCardFields,
  storefrontThemeSections,
  storefrontThemeSkinValues,
  withStorefrontCardFields,
  storefrontThemeTranslationsSchema,
  type StorefrontHandleLookup,
  type StorefrontLanguages,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import {
  THEME_VERSION_CHANGES_MAX,
  storefrontLandingSlugSchema,
  themeDocumentChangeSchema,
} from "@scalius/shared/storefront-theme";
import { SUPPORTED_CURRENCY_CODES } from "@scalius/shared/currency";
import { STOREFRONT_DEFAULT_LISTING_SORTS } from "@scalius/shared/listing-sorts";
import { normalizeStorefrontOrigin } from "@scalius/shared/storefront-url";
import {
  runSeoDiscoveryLiveProbe,
  type SeoDiscoveryLiveProbeResult,
} from "@scalius/shared/seo-discovery-live-probe";
import { ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import {
  isCurrencyCodeLocked,
  saveCurrencySettings,
  getThemeWorkspace,
  readThemeUndo,
  themeStatus,
  saveThemeDraft,
  publishThemeDraft,
  listThemeTemplateDesigns,
  listThemeVersions,
  getThemeVersion,
  restoreThemeVersion,
  discardThemeDraft,
  getThemeRestorePoint,
  saveThemePageDraft,
  patchThemeDraft,
  THEME_SET_OPS_MAX,
  createThemePreviewSession,
  THEME_PUBLISH_NOTE_MAX,
  THEME_TEMPLATE_DESIGN_LIMIT,
  THEME_VERSION_HISTORY_LIMIT,
  type ThemePublishApps,
  THEME_VERSION_PAGE_LIMIT,
  isValidMediaHostInput,
  saveMediaOptimizationSettings,
  getSeoSettings,
  saveSeoSettings,
  saveAllowedCountries,
  readSettingsForEdit,
  currencyDocument,
  customerCountriesDocument,
  mediaDocument,
  seoDocument,
  catalogDocument,
  readStorefrontCardFields,
  businessDocument,
} from "@scalius/core/modules/settings";
import { listOwnMarketCurrencies, readStoreCurrency, resetBackupPriceIncrement } from "@scalius/core/modules/markets";
import { settingsMirror } from "@scalius/core/settings-store";
import { platformDocument } from "@scalius/core/modules/platform";
import { getStorefrontUrlSetting, saveStorefrontUrl } from "@scalius/core/modules/platform";
import {
  PRODUCT_FEED_DIAGNOSTIC_MAX_SAMPLE_LIMIT,
  PRODUCT_FEED_DIAGNOSTIC_MAX_SCAN_LIMIT,
  PRODUCT_FEED_DIAGNOSTIC_REASONS,
  getProductFeedDiagnostics,
  listFeedFiles,
  markFeedFilesRegistered,
} from "@scalius/core/modules/catalog";

import { ok } from "../../../utils/api-response";
import { rebuildCatalogProjectionsAfterWrite } from "../../../background/catalog";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../../schemas/responses";
import {
  storeShapeApiSchema,
  storefrontLandingPageApiSchema,
  storefrontSectionListApiSchema,
  storefrontThemeDocumentApiSchema,
} from "../../../schemas/storefront-theme";
import { appSettingField, appSettingFieldSchema } from "../../../schemas/app-settings";
import {
  boundedThemeStatus,
  themeDateTimeSchema,
  themeDraftReceipt,
  themeDraftReceiptSchema,
  themeIso,
  themeStatusSchema,
} from "./theme-contract";
import { readStoreShape, readThemeHandleLookup, readThemeMedia } from "@scalius/core/modules/storefront";
import { readStoreLocales } from "@scalius/core/modules/translations";
import { wordsIn, type AppWords } from "@scalius/shared/plugins/reader-text";
import { storefrontSettingsIn, type StorefrontSettingsSchema } from "@scalius/shared/plugins/settings-schema";
import { pluginTranslationFor } from "@scalius/shared/plugins/manifest-text";
import { pluginAssetUrl } from "../../../plugins/listing";
import { staffLanguage } from "../../../plugins/providers/runtime";
import {
  activePluginInstallationsFromRows,
  activePluginStorefrontExtensions,
  listPluginInstallations,
  selectActivePluginInstallations,
} from "@scalius/core/modules/plugins";
import { STOREFRONT_SECTION_WORD_KEYS } from "@scalius/shared/storefront-theme";
import { STOREFRONT_COMPONENT_TARGETS, pluginSurfaceKey, storefrontSettingNeeds, type PluginSettingsSchema } from "@scalius/shared/plugins";
import { projectSeoSettings, saveSeoSchema, seoSettingsSchema } from "../../../schemas/seo-settings";
import { requestActorId } from "../request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { ANY_STAFF, STORE_FACTS_READ } from "@scalius/core/auth/rbac/route-permissions/shared";
const app = adminRouter();
const revisionSchema = z.number().int().nonnegative();
/** A save answers with the document revision the next save must send back. */
const savedRevisionResponse = successEnvelope(z.object({ message: z.string(), revision: revisionSchema }));
// ─────────────────────────────────────────
// CURRENCY
// ─────────────────────────────────────────

const CURRENCY_SYMBOL_MAX_LENGTH = 16;

const supportedCurrencyCodeSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toUpperCase() : value),
  z.enum(SUPPORTED_CURRENCY_CODES, {
    error: "Select a supported three-letter currency code.",
  }),
);

const priceIncrementMinorSchema = z.number().int().positive().max(1_000).openapi({
  description: "The backup market's price increment in minor units of the currency (read-only here; Settings → Markets edits it): every price is a multiple of it and derived amounts round to it. 1 is the minor unit (paisa, cents); 10^decimals is whole units (a BDT store's default: 100, whole taka).",
});

const currencySettingsSchema = z.object({
  currencyCode: z.enum(SUPPORTED_CURRENCY_CODES),
  currencySymbol: z.string().max(CURRENCY_SYMBOL_MAX_LENGTH),
  priceIncrementMinor: priceIncrementMinorSchema,
  currencyCodeLocked: z.boolean(),
  revision: revisionSchema,
});

const getCurrencyRoute = createRoute({
  method: "get",
  path: "/currency",
  tags: ["Admin - Settings"],
  summary: "Get currency settings",
  operationId: "dashboard.settings.currency_get",
  permission: STORE_FACTS_READ,
  agent: { limits: { request: 16_384, response: 8192 } },
  when: "Use when asked which currency the store prices in and how amounts show.",
  responses: { 200: jsonResponse("Currency settings", successEnvelope(currencySettingsSchema)) },
});

app.openapi(getCurrencyRoute, async (c) => {
  const db = c.get("db");
  const [{ value: result, revision }, currencyCodeLocked, store] = await Promise.all([
    readSettingsForEdit(db, currencyDocument),
    isCurrencyCodeLocked(db),
    readStoreCurrency(db),
  ]);
  return ok(c, {
    currencyCode: result.currencyCode,
    revision,
    currencySymbol: result.currencySymbol.slice(0, CURRENCY_SYMBOL_MAX_LENGTH),
    // The money every dashboard form enters is priced at it (useCurrency).
    priceIncrementMinor: store.priceIncrementMinor,
    currencyCodeLocked,
  });
});

const saveCurrencySchema = z.object({
  expectedRevision: revisionSchema,
  currencyCode: supportedCurrencyCodeSchema.optional(),
  currencySymbol: z.string().max(CURRENCY_SYMBOL_MAX_LENGTH).optional(),
});

const saveCurrencyRoute = createRoute({
  method: "post",
  path: "/currency",
  tags: ["Admin - Settings"],
  summary: "Save currency settings",
  operationId: "dashboard.settings.currency_update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { impact: "money", revision: "required", limits: { request: 16_384, response: 8192 } },
  when: "Use when changing the shop currency or its display format.",
  request: { body: jsonBody(saveCurrencySchema) },
  responses: { 200: jsonResponse("Settings saved", savedRevisionResponse) },
  errors: [409],
});

app.openapi(saveCurrencyRoute, async (c) => {
  const { expectedRevision, ...body } = c.req.valid("json");
  const db = c.get("db");
  const [before, marketCurrencies] = await Promise.all([readStoreCurrency(db), listOwnMarketCurrencies(db)]);
  // Market rates are units per shop currency unit: a new shop currency would
  // make every one of them wrong. Markets go back to the shop currency first.
  const requested = typeof body.currencyCode === "string" ? body.currencyCode.trim().toUpperCase() : before.code;
  if (requested !== before.code && marketCurrencies.length > 0) {
    throw new ValidationError(`Markets sell in ${marketCurrencies.join(", ")} at rates against ${before.code}. Set those markets to ${before.code} in Settings → Markets, then change the shop currency.`);
  }
  const { revision, currencyChanged, value } = await saveCurrencySettings(db, body, { expectedRevision });
  // A new shop currency prices at its own default increment (the backup
  // market's, Settings → Markets). Every stored card price follows the
  // increment: rebuild the catalogue projections off the request path; the
  // database triggers advance the dependencies whose prices change.
  if (currencyChanged && await resetBackupPriceIncrement(db, value.currencyCode, before.priceIncrementMinor)) {
    await rebuildCatalogProjectionsAfterWrite(c, c.get("db"), "settings");
  }

  return ok(c, { message: "Currency settings saved successfully", revision });
});

// ─────────────────────────────────────────
// THEME
// ─────────────────────────────────────────
//
// One route per theme operation, for the editor and agents alike. Reads that
// carry whole documents are the editor's bundle (`editor_get`, not an agent
// operation) and `document_get` (an authenticated JSON artifact for agents);
// every command answers revisions only, so each agent result stays small.

const dateTimeSchema = themeDateTimeSchema;
const iso = themeIso;
const draftReceipt = themeDraftReceipt;
const boundedStatus = boundedThemeStatus;

const themeStatusResponses = {
  200: jsonResponse("Theme revisions", successEnvelope(themeStatusSchema)),
};

/** An active app's storefront sections and product blocks, with the settings the editor draws for each. */
const themeAppSurfacesSchema = z.object({
  id: z.string(),
  name: z.string(),
  sections: z.array(z.object({
    /** `<app id>/<type>`: what a theme's app section names. */
    key: z.string(),
    type: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    settings: z.array(appSettingFieldSchema),
  })),
  /** Skins the app draws: a core-owned unit (header, footer, product card, product page, listing, a core section), with their settings. */
  skins: z.array(z.object({
    /** `<app id>/<skin id>`: what the theme's `apps.skins.<unit>` or a core section's `skin` names. */
    key: z.string(),
    id: z.string(),
    target: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    settings: z.array(appSettingFieldSchema),
    /** A section design: which of the section's `heading`, `eyebrow`, `text` and `cta` it draws, where the section has them. */
    draws: z.array(z.enum(STOREFRONT_SECTION_WORD_KEYS)),
  })),
  /** Ready-made looks the template library applies (`applyStorefrontAppTemplate`); only ones this document version accepts. */
  templates: z.array(z.object({
    key: z.string(),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    /** What a shop on it sells: its answers to "What do you sell?", in this language. */
    sells: z.array(z.string()).max(6),
    /** Its home page as a computer and as a phone shows it (dashboard paths); null: the app brings none. */
    pictures: z.object({ computer: z.string(), phone: z.string().nullable() }).nullable(),
    theme: z.record(z.string(), z.unknown()),
    /** Which release of it this is (`apps.templateRelease` of a theme that stands on it). */
    release: z.string().max(32),
    /** Card fields (`<namespace>.<key>`) the template names that are not storefront-visible product fields here: left out of `theme`. */
    omittedCardFields: z.array(z.string()).max(3),
  })),
  /** Ready-made landing pages a new landing page can start from; only ones this document version accepts. */
  pagePresets: z.array(z.object({
    key: z.string(),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    sections: z.array(z.record(z.string(), z.unknown())),
    /** The sections' words in the store's other languages: a page made from it adds them to the theme's translations. */
    translations: storefrontThemeTranslationsSchema,
  })),
  /** Components (`storefront.components`): one with a product slot is a product page app block the merchant places. */
  components: z.array(z.object({
    key: z.string(),
    type: z.string(),
    name: z.string(),
    targets: z.array(z.enum(STOREFRONT_COMPONENT_TARGETS)),
    settings: z.array(appSettingFieldSchema),
  })),
}).openapi("ThemeAppSurfaces");

type PluginInstallations = Awaited<ReturnType<typeof listPluginInstallations>>;

/** The templates and page presets the theme editor may list: what their catalogue handles are read from. */
function themeAppDeclarations(installations: PluginInstallations): unknown[] {
  return installations
    .filter((installation) => installation.status === "active" && installation.grant?.storefrontSurfaces === true && installation.grant.storefrontCode === true)
    .flatMap((installation) => [
      ...installation.manifest.storefront.templates.map((template) => template.theme),
      ...installation.manifest.storefront.pagePresets.map((preset) => preset.sections),
    ]);
}

/** The product card fields the listed templates name: what their `blocks.card.fields` are checked against. */
function themeAppCardFields(installations: PluginInstallations): string[] {
  return installations
    .filter((installation) => installation.status === "active" && installation.grant?.storefrontSurfaces === true && installation.grant.storefrontCode === true)
    .flatMap((installation) => installation.manifest.storefront.templates.flatMap((template) => storefrontAppTemplateCardFields(template.theme)));
}

/** An app's name in the staff member's language. */
const appNameIn = ({ manifest }: PluginInstallations[number], reader: string | null) =>
  pluginTranslationFor(manifest.translations, reader ?? "en")?.name ?? manifest.name;

/** Whether an app's parts show in a theme now: it runs, and its approved grant covers storefront code. */
const drawsInThemes = ({ status, grant }: PluginInstallations[number]) =>
  status === "active" && grant?.storefrontSurfaces === true && grant.storefrontCode === true;

const screenshotUrl = ({ pluginId, manifest, bundleSha256 }: PluginInstallations[number], path: string) =>
  pluginAssetUrl(pluginId, `screenshot-${manifest.screenshots.indexOf(path) + 1}`, bundleSha256);

/** An app that draws nothing now: its name, and the themes it would bring. */
const stoppedThemeApp = (installation: PluginInstallations[number], reader: string | null) => ({
  id: installation.pluginId,
  name: appNameIn(installation, reader),
  themes: installation.manifest.storefront.templates.map((template) => ({
    key: pluginSurfaceKey(installation.pluginId, template.id),
    name: wordsIn(template.name, reader),
    description: template.description ? wordsIn(template.description, reader) : null,
    picture: template.pictures ? screenshotUrl(installation, template.pictures.computer) : null,
  })),
});

/**
 * Active apps whose approved grant covers storefront code, with what they
 * offer the theme. A template keeps only the card fields in `cardFields`
 * (this store's storefront-visible product fields). What the editor says
 * about a part comes in the staff member's language (`reader`); a text
 * default and a template's words in the store's.
 */
function themeAppSurfaces(
  installations: PluginInstallations,
  lookup: StorefrontHandleLookup,
  cardFields: ReadonlySet<string>,
  languages: StorefrontLanguages,
  reader: string | null,
) {
  const said = (words: AppWords) => wordsIn(words, reader);
  const named = (part: { name: AppWords; description?: AppWords | undefined }) => ({ name: said(part.name), description: part.description ? said(part.description) : null });
  const settingsOf = (settings: StorefrontSettingsSchema) => storefrontSettingsIn(settings, [languages.defaultLocale], reader).map(appSettingField);
  return installations
    .filter(drawsInThemes)
    .map((installation) => {
      const { storefront } = installation.manifest;
      const name = appNameIn(installation, reader);
      const picture = (path: string) => screenshotUrl(installation, path);
      return {
        id: installation.pluginId,
        name,
        sections: storefront.sections.map((section) => ({
          key: pluginSurfaceKey(installation.pluginId, section.type),
          type: section.type,
          ...named(section),
          settings: settingsOf(section.settings),
        })),
        skins: storefront.skins.map((skin) => ({
          key: pluginSurfaceKey(installation.pluginId, skin.id),
          id: skin.id,
          target: skin.target,
          ...named(skin),
          settings: settingsOf(skin.settings),
          draws: skin.draws ?? [],
        })),
        templates: storefront.templates.flatMap((template) => {
          // Catalogue handles resolve against this store; a section naming one it lacks is left out.
          const read = resolveStorefrontAppTemplateTheme(template.theme, template.themeVersion, lookup, installation.pluginId, template.id, languages);
          if (!read.ok) return [];
          // A card field naming a product field this store lacks is left out; the library says which.
          const { theme, omitted } = withStorefrontCardFields(read.value, (field) => cardFields.has(field));
          return [{
            key: pluginSurfaceKey(installation.pluginId, template.id),
            id: template.id,
            ...named(template),
            sells: (template.sells ?? []).map(said),
            pictures: template.pictures ? { computer: picture(template.pictures.computer), phone: template.pictures.phone ? picture(template.pictures.phone) : null } : null,
            theme: theme as Record<string, unknown>,
            release: storefrontTemplateReleaseOf(template),
            omittedCardFields: omitted,
          }];
        }),
        pagePresets: storefront.pagePresets.flatMap((preset) => {
          const read = resolveStorefrontPagePresetSections(preset.sections, preset.themeVersion, lookup, languages);
          return read.ok ? [{
            key: pluginSurfaceKey(installation.pluginId, preset.id),
            id: preset.id,
            ...named(preset),
            sections: read.value as unknown as Array<Record<string, unknown>>,
            translations: read.translations,
          }] : [];
        }),
        components: storefront.components.map((component) => ({
          key: pluginSurfaceKey(installation.pluginId, component.type),
          type: component.type,
          name: said(component.name),
          targets: [...component.targets],
          settings: settingsOf(component.settings),
        })),
      };
    })
    .filter((surfaces) => surfaces.sections.length + surfaces.components.length + surfaces.skins.length + surfaces.templates.length + surfaces.pagePresets.length > 0)
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

/**
 * The images the theme's app sections name (`image` settings and
 * images in `list` items) and its unit skins' `image` settings, read with
 * each active app's own schema, so the editor previews them like the
 * theme's own images.
 */
function themeAppMediaIds(theme: StorefrontThemeDocument, installations: PluginInstallations): string[] {
  const sections = new Map<string, PluginSettingsSchema>();
  const put = (key: string, settings: StorefrontSettingsSchema) => sections.set(key, storefrontSettingsIn(settings, null));
  for (const installation of installations) {
    if (installation.status !== "active") continue;
    const { storefront } = installation.manifest;
    for (const section of storefront.sections) put(pluginSurfaceKey(installation.pluginId, section.type), section.settings);
    for (const skin of storefront.skins) put(`skin:${pluginSurfaceKey(installation.pluginId, skin.id)}`, skin.settings);
  }
  const placed = storefrontThemeSections(theme).flatMap((section) => (section.type === "app" ? [{ schema: sections.get(section.settings.app), values: section.settings.values }] : []));
  // The designs of units and layouts name top-level images (section skins and lists never do).
  for (const skin of storefrontThemeSkinValues(theme)) {
    if (skin) placed.push({ schema: sections.get(`skin:${skin.app}`), values: skin.values });
  }
  return [...new Set(placed.flatMap(({ schema, values }) => (schema ? storefrontSettingNeeds(schema, values).mediaIds : [])))];
}

const getThemeEditorRoute = createRoute({
  method: "get",
  path: "/theme/editor",
  tags: ["Admin - Settings"],
  summary: "Get what the theme editor opens with: live and draft documents, store shape, images and app surfaces",
  operationId: "dashboard.theme.editor_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: {
    exposure: "excluded",
    reason: "The editor's opening bundle (both documents, image previews, app surfaces); agents read workspace_get and document_get.",
  },
  responses: {
    200: jsonResponse("Theme editor workspace", successEnvelope(themeStatusSchema.extend({
      published: z.object({
        theme: storefrontThemeDocumentApiSchema,
        revision: revisionSchema,
        /** The stored live theme did not read, and why: `theme` is the default one shoppers see. */
        unreadable: z.string().max(500).nullable(),
        /** What the read of the stored live theme repaired (a link or a tab left out, an unknown member): shoppers see it repaired. */
        repairs: z.array(z.object({ path: z.string().max(240), reason: z.string().max(48) })).max(50),
      }),
      /**
       * The shared draft, and who saved it last (the editor's conflict notice names them):
       * the staff member's name, or the plugin id of the app that saved it. A staff id is never sent.
       */
      draft: themeDraftReceiptSchema.extend({
        theme: storefrontThemeDocumentApiSchema,
        updatedByName: z.string().max(200).nullable(),
        updatedByApp: z.string().max(160).nullable(),
      }),
      /** What the theme's fit rules read, as the storefront reads it. */
      storeShape: storeShapeApiSchema,
      /** Every image the draft names (brand, hero slides, section images), for the editor's previews. */
      media: z.array(z.object({
        id: z.string(),
        url: z.string(),
        alt: z.string(),
        width: z.number().int().nullable(),
        height: z.number().int().nullable(),
      })),
      /** Sections and product blocks the store's active apps offer (the editor adds them; the apps draw them). */
      apps: z.array(themeAppSurfacesSchema),
      /** Installed apps that draw nothing now (turned off, or waiting for approval): their parts in a theme show again once they do. */
      stoppedApps: z.array(z.object({
        id: z.string(),
        name: z.string(),
        themes: z.array(z.object({ key: z.string(), name: z.string(), description: z.string().nullable(), picture: z.string().nullable() })).openapi({ description: "The themes it brings once it is on." }),
      })),
      /** Templates whose last design the store keeps, and the start it was made from: switching to that one brings the design back. */
      templateDesigns: z.array(z.object({ template: z.string().max(200), start: z.string().max(40).nullable(), updatedAt: dateTimeSchema })).max(THEME_TEMPLATE_DESIGN_LIMIT),
      /** The restore point that takes back the draft's last change; null when it was an edit, which the editor undoes. */
      undo: z.object({ id: z.string().max(40) }).nullable(),
    }))),
  },
});

app.openapi(getThemeEditorRoute, async (c) => {
  const db = c.get("db");
  const installations = listPluginInstallations(db);
  const [[workspace, media, undo], storeShape, apps, templateDesigns, stoppedApps] = await Promise.all([
    Promise.all([getThemeWorkspace(db), installations]).then(async ([workspace, installed]) =>
      [workspace, ...await Promise.all([
        readThemeMedia(db, workspace.draft.theme, themeAppMediaIds(workspace.draft.theme, installed)),
        readThemeUndo(db, workspace.draft.revision),
      ])] as const),
    readStoreShape(db),
    installations.then(async (installed) => {
      const [lookup, cardFields, languages] = await Promise.all([
        readThemeHandleLookup(db, themeAppDeclarations(installed)),
        readStorefrontCardFields(db, themeAppCardFields(installed)),
        readStoreLocales(db),
      ]);
      return themeAppSurfaces(installed, lookup, cardFields, languages, staffLanguage(c.req.raw));
    }),
    listThemeTemplateDesigns(db),
    installations.then((installed) => installed
      .filter((installation) => !drawsInThemes(installation))
      .map((installation) => stoppedThemeApp(installation, staffLanguage(c.req.raw)))),
  ]);
  const { lastPublished } = boundedStatus(themeStatus(workspace));
  const { updatedBy, updatedByName, ...draft } = workspace.draft;
  return ok(c, {
    ...workspace,
    published: {
      theme: workspace.published.theme,
      revision: workspace.published.revision,
      unreadable: workspace.published.unreadable ?? null,
      repairs: (workspace.published.repairs ?? []).map((repair) => ({ path: repair.path.slice(0, 240), reason: repair.reason.slice(0, 48) })),
    },
    draft: {
      ...draftReceipt(draft),
      updatedByName: updatedByName?.slice(0, 200) ?? null,
      updatedByApp: updatedBy?.startsWith("app:") ? updatedBy.slice(4, 164) : null,
    },
    lastPublished,
    storeShape,
    media,
    undo,
    apps,
    stoppedApps,
    templateDesigns: templateDesigns.map((design) => ({ template: design.template, start: design.start, updatedAt: iso(design.updatedAt) })),
  });
});

app.openapi(createRoute({
  method: "get",
  path: "/theme/workspace",
  tags: ["Admin - Settings"],
  summary: "Get the live and draft theme revisions, who published last and the landing pages",
  operationId: "dashboard.theme.workspace_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { response: 16_384 } },
  when: "Use when starting a theme edit: live and draft revisions, last publisher, landing pages.",
  responses: {
    200: jsonResponse("Theme status", successEnvelope(themeStatusSchema.extend({
      /** The draft's landing pages (`/pages/<slug>`). */
      landingPages: z.array(z.object({ slug: z.string().max(100), title: z.string().max(120), sections: z.number().int().nonnegative() })).max(20),
    }))),
  },
}), async (c) => {
  const workspace = await getThemeWorkspace(c.get("db"));
  return ok(c, {
    ...boundedStatus(themeStatus(workspace)),
    landingPages: Object.entries(workspace.draft.theme.pages.landing)
      .map(([slug, page]) => ({ slug, title: page.title, sections: page.sections.length })),
  });
});

app.openapi(createRoute({
  method: "get",
  path: "/theme/document",
  tags: ["Admin - Settings"],
  summary: "Read the whole draft, live, one published version's or one restore point's theme document",
  operationId: "dashboard.theme.document_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: {
    batch: "forbidden",
    artifact: {
      mediaTypes: ["application/json"],
      disposition: "inline",
      filenamePolicy: "content-disposition",
      maxArtifactBytes: 1024 * 1024,
      delivery: "authenticated-handle",
      inlineMaxBytes: 65_536,
    },
  },
  when: "Use when reading the whole theme draft or live theme as a file (colours, fonts, every page and template).",
  request: {
    query: z.object({
      source: z.enum(["draft", "published", "version", "restore-point"]).default("draft"),
      /** The published version, with `source=version`. */
      revision: z.coerce.number().int().positive().optional(),
      /** The restore point, with `source=restore-point`. */
      id: z.string().regex(/^themerp_[A-Za-z0-9_-]{4,32}$/).optional(),
    }),
  },
  responses: {
    200: jsonResponse("Theme document", successEnvelope(z.object({
      source: z.enum(["draft", "published", "version", "restore-point"]),
      revision: revisionSchema,
      document: storefrontThemeDocumentApiSchema,
    }))),
  },
}), async (c) => {
  const query = c.req.valid("query");
  if ((query.source === "version") !== (query.revision !== undefined)) {
    throw new ValidationError("Choose a revision exactly when reading a published version.");
  }
  if ((query.source === "restore-point") !== (query.id !== undefined)) {
    throw new ValidationError("Choose a restore point exactly when reading one.");
  }
  const db = c.get("db");
  const source = query.source === "version"
    ? await getThemeVersion(db, query.revision!)
    : query.source === "restore-point"
      ? await getThemeRestorePoint(db, query.id!).then((point) => ({ revision: point.draftRevision, theme: point.theme }))
      : (await getThemeWorkspace(db))[query.source];
  // Agents receive this as an authenticated artifact; the editor reads it as JSON.
  c.header("Content-Disposition", `inline; filename="theme-${query.source}-${query.id ?? source.revision}.json"`);
  return ok(c, { source: query.source, revision: source.revision, document: source.theme });
});

const themePageQuerySchema = z.object({
  page: z.enum(["home", "landing"]),
  /** The landing page, with `page=landing`. */
  slug: storefrontLandingSlugSchema.optional(),
});

app.openapi(createRoute({
  method: "get",
  path: "/theme/page-draft",
  tags: ["Admin - Settings"],
  summary: "Read the homepage sections or one landing page of the shared draft, with the revisions a save and a publish need",
  description: "The read half of `page_draft_update`: change a section's settings in `value` and send it back with `expectedDraftRevision` and `basePublishedRevision` as returned; `publish` then takes `publishedRevision` as `expectedPublishedRevision`. A landing page that does not exist reads null.",
  operationId: "dashboard.theme.page_draft_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { response: 65_536 } },
  when: "Use when reading the homepage sections or a landing page to change a section (the hero headline, a banner, a collection row) before saving it.",
  request: { query: themePageQuerySchema },
  responses: {
    200: jsonResponse("The draft page", successEnvelope(z.discriminatedUnion("page", [
      z.object({ page: z.literal("home"), value: storefrontSectionListApiSchema }),
      z.object({ page: z.literal("landing"), slug: storefrontLandingSlugSchema, value: z.union([storefrontLandingPageApiSchema, z.null()]) }),
    ]).and(z.object({
      expectedDraftRevision: revisionSchema,
      basePublishedRevision: revisionSchema,
      publishedRevision: revisionSchema,
    })))),
  },
}), async (c) => {
  const query = c.req.valid("query");
  if ((query.page === "landing") !== (query.slug !== undefined)) {
    throw new ValidationError("Choose a slug exactly when reading a landing page.");
  }
  const { draft, published } = await getThemeWorkspace(c.get("db"));
  const revisions = {
    expectedDraftRevision: draft.revision,
    basePublishedRevision: draft.basePublishedRevision,
    publishedRevision: published.revision,
  };
  return ok(c, query.page === "home"
    ? { page: "home" as const, value: draft.theme.pages.home, ...revisions }
    : { page: "landing" as const, slug: query.slug!, value: draft.theme.pages.landing[query.slug!] ?? null, ...revisions });
});

const themeVersionSummarySchema = z.object({
  id: z.string().max(128),
  revision: revisionSchema,
  source: z.enum(["publish", "rollback", "migration"]),
  sourceRevision: z.number().int().positive().nullable(),
  publishedBy: z.string().max(160).nullable(),
  publishedByName: z.string().max(200).nullable(),
  createdAt: dateTimeSchema,
  changes: z.array(themeDocumentChangeSchema).max(THEME_VERSION_CHANGES_MAX),
  moreChanges: z.number().int().nonnegative(),
  note: z.string().max(THEME_PUBLISH_NOTE_MAX).nullable(),
}).openapi("ThemeVersionSummary");

app.openapi(createRoute({
  method: "get",
  path: "/theme/versions",
  tags: ["Admin - Settings"],
  summary: "List published theme versions, newest first: who, when, what changed and the note",
  operationId: "dashboard.theme.versions_list",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: 65_536 } },
  when: "Use when listing published theme versions and who published them.",
  request: {
    query: z.object({
      limit: z.coerce.number().int().min(1).max(THEME_VERSION_PAGE_LIMIT).default(THEME_VERSION_PAGE_LIMIT),
      beforeRevision: z.coerce.number().int().positive().optional(),
    }),
  },
  responses: {
    200: jsonResponse("A page of theme versions", successEnvelope(z.object({
      versions: z.array(themeVersionSummarySchema).max(THEME_VERSION_PAGE_LIMIT),
      /** Pass as `beforeRevision` for the next page; null on the last. */
      nextBeforeRevision: z.number().int().positive().nullable(),
      /** How many versions publishing keeps. */
      retained: z.number().int().positive(),
    }))),
  },
}), async (c) => {
  const { limit, beforeRevision } = c.req.valid("query");
  const versions = await listThemeVersions(c.get("db"), { limit, beforeRevision });
  const last = versions.at(-1);
  return ok(c, {
    versions: versions.map((version) => ({
      ...version,
      id: version.id.slice(0, 128),
      publishedBy: version.publishedBy?.slice(0, 160) ?? null,
      publishedByName: version.publishedByName?.slice(0, 200) ?? null,
      createdAt: iso(version.createdAt),
    })),
    nextBeforeRevision: versions.length === limit && last && last.revision > 1 ? last.revision : null,
    retained: THEME_VERSION_HISTORY_LIMIT,
  });
});

const draftRevisionFields = { expectedDraftRevision: revisionSchema, basePublishedRevision: revisionSchema };

app.openapi(createRoute({
  method: "post",
  path: "/theme/draft",
  tags: ["Admin - Settings"],
  summary: "Save the whole theme document as the shared draft",
  operationId: "dashboard.theme.draft_save",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { response: 4096 } },
  when: "Use when replacing the whole theme document (colours, fonts, every page) in the shared draft; for one or a few values use dashboard.theme.draft_patch.",
  request: { body: jsonBody(z.object({ theme: storefrontThemeDocumentApiSchema, ...draftRevisionFields })) },
  responses: { 200: jsonResponse("Draft saved", successEnvelope(themeDraftReceiptSchema)) },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  const { revision, basePublishedRevision, updatedAt } = await saveThemeDraft(
    c.get("db"), body.theme, body.expectedDraftRevision, body.basePublishedRevision, actor,
  );
  return ok(c, draftReceipt({ revision, basePublishedRevision, updatedAt }));
});

app.openapi(createRoute({
  method: "post",
  path: "/theme/page-draft",
  tags: ["Admin - Settings"],
  summary: "Replace the homepage sections or one landing page in the shared draft (null removes the landing page)",
  operationId: "dashboard.theme.page_draft_update",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { response: 4096 } },
  when: "Use when changing what the front page shows and in what order (headline, banner, products first), or one landing page, in the theme draft.",
  request: {
    body: jsonBody(z.discriminatedUnion("page", [
      z.object({ ...draftRevisionFields, page: z.literal("home"), value: storefrontSectionListApiSchema }).strict(),
      z.object({ ...draftRevisionFields, page: z.literal("landing"), slug: storefrontLandingSlugSchema, value: z.union([storefrontLandingPageApiSchema, z.null()]) }).strict(),
    ])),
  },
  responses: { 200: jsonResponse("Page saved to the draft", successEnvelope(themeDraftReceiptSchema)) },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  const edit = body.page === "home"
    ? { page: "home" as const, value: body.value }
    : { page: "landing" as const, slug: body.slug, value: body.value };
  const { revision, basePublishedRevision, updatedAt } = await saveThemePageDraft(
    c.get("db"), edit, body.expectedDraftRevision, body.basePublishedRevision, actor,
  );
  return ok(c, draftReceipt({ revision, basePublishedRevision, updatedAt }));
});

/** Any JSON value, required (a theme value the set puts at its path). */
const themeSetValueSchema = z.union([
  z.string(), z.number(), z.boolean(), z.null(), z.array(z.unknown()), z.record(z.string(), z.unknown()),
]);

app.openapi(createRoute({
  method: "post",
  path: "/theme/draft-patch",
  tags: ["Admin - Settings"],
  summary: "Set a few values in the theme draft by path (a colour, the top bar text) without sending the whole theme",
  description: "Each `set` item puts `value` at `path`, an RFC 6901 JSON Pointer into the theme document (/tokens/colors/primary, /blocks/topBar/settings/text). The path must exist up to its last segment; a list takes an existing index, or a dash (-) to add at the end. The changed draft is checked exactly as a whole-theme save is.",
  operationId: "dashboard.theme.draft_patch",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { response: 4096 } },
  when: "Use when changing one thing of the website's look: a colour, the logo, the announcement in the top bar (closed for Eid), the footer line.",
  request: {
    body: jsonBody(z.object({
      expectedDraftRevision: z.number().int().min(1),
      basePublishedRevision: revisionSchema,
      set: z.array(z.object({
        path: z.string().min(1).max(512).describe("RFC 6901 JSON Pointer into the theme document, such as /tokens/colors/primary"),
        value: themeSetValueSchema.describe("The JSON value to put at the path"),
      }).strict()).min(1).max(THEME_SET_OPS_MAX),
    }).strict()),
  },
  responses: { 200: jsonResponse("Values set in the draft", successEnvelope(themeDraftReceiptSchema)) },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  const { revision, basePublishedRevision, updatedAt } = await patchThemeDraft(
    c.get("db"), body.set, body.expectedDraftRevision, body.basePublishedRevision, actor,
  );
  return ok(c, draftReceipt({ revision, basePublishedRevision, updatedAt }));
});

/** The active apps' storefront parts, exactly as the storefront's layout read builds them. */
async function themePublishApps(db: Database): Promise<ThemePublishApps> {
  return { extensions: activePluginStorefrontExtensions(activePluginInstallationsFromRows(await selectActivePluginInstallations(db)).values()) };
}

app.openapi(createRoute({
  method: "post",
  path: "/theme/publish",
  tags: ["Admin - Settings"],
  summary: "Publish the exact saved draft revision, with an optional note for the version history",
  operationId: "dashboard.theme.publish",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  // No app publishes the theme: write_themes changes the draft only, so even a
  // bundled first-party app holding settings.theme.edit cannot call this (agents ignore the tier).
  // What every buyer sees changes at once: an assistant steered by a stranger's words never does it alone.
  agent: { stability: "internal", impact: "security", revision: "required", limits: { response: 4096 } },
  when: "Use when the theme draft (hero headline, sections, look) should go live: publishes it.",
  request: {
    body: jsonBody(z.object({
      expectedPublishedRevision: revisionSchema,
      expectedDraftRevision: z.number().int().positive(),
      note: z.string().trim().max(THEME_PUBLISH_NOTE_MAX).optional(),
    })),
  },
  responses: themeStatusResponses,
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  const db = c.get("db");
  return ok(c, boundedStatus(await publishThemeDraft(
    db, body.expectedPublishedRevision, body.expectedDraftRevision, actor, body.note ?? null, await themePublishApps(db),
  )));
});

app.openapi(createRoute({
  method: "post",
  path: "/theme/restore",
  tags: ["Admin - Settings"],
  summary: "Put a published version in the draft (it goes live only when the draft is published)",
  description: "A version that names images deleted from Files since is refused with theme_version_images_missing (details.missingImages: how many); send withoutMissingImages to restore it without them (slides, cards and tiles showing one are left out, other images become empty).",
  operationId: "dashboard.theme.version_restore",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { response: 4096 } },
  when: "Use when putting an earlier published theme back into the draft.",
  request: {
    body: jsonBody(z.object({
      ...draftRevisionFields,
      sourceRevision: z.number().int().positive(),
      withoutMissingImages: z.boolean().optional(),
    })),
  },
  responses: themeStatusResponses,
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  return ok(c, boundedStatus(await restoreThemeVersion(
    c.get("db"), body.sourceRevision, body.expectedDraftRevision, body.basePublishedRevision, actor,
    { withoutMissingImages: body.withoutMissingImages === true },
  )));
});

app.openapi(createRoute({
  method: "post",
  path: "/theme/discard",
  tags: ["Admin - Settings"],
  summary: "Discard the draft's unpublished changes: the draft becomes the live theme again",
  operationId: "dashboard.theme.draft_discard",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { risk: "destructive", revision: "required", limits: { response: 4096 } },
  when: "Use when throwing away unpublished theme changes.",
  request: { body: jsonBody(z.object(draftRevisionFields)) },
  responses: themeStatusResponses,
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  return ok(c, boundedStatus(await discardThemeDraft(
    c.get("db"), body.expectedDraftRevision, body.basePublishedRevision, actor,
  )));
});

const createThemePreviewRoute = createRoute({
  method: "post",
  path: "/theme/preview-session",
  tags: ["Admin - Settings"],
  summary: "Create a short-lived storefront preview session of the saved draft or of one published version",
  operationId: "dashboard.theme.preview_session_create",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: {
    exposure: "continuation",
    risk: "read",
    transport: "continuation",
    limits: { request: 65_536, response: 8192 },
    sensitive: true,
    continuation: {
      method: "POST",
      urlJsonPointer: "/data/continuation/url",
      fieldsJsonPointer: "/data/continuation/fields",
      sensitiveFields: ["continuationCode"],
    },
  },
  when: "Use when the merchant wants to preview the theme draft on the storefront.",
  request: {
    body: jsonBody(z.object({
      expectedDraftRevision: revisionSchema,
      /** A published version to preview instead of the draft. */
      sourceRevision: z.number().int().positive().max(2_147_483_647).optional(),
      path: z.string().trim().min(1).max(512).default("/"),
      device: z.enum(["full", "desktop", "mobile"]).default("full"),
    })),
  },
  responses: {
    200: jsonResponse("Preview handoff", successEnvelope(
      z.object({
        continuation: z.object({
          url: z.url().max(512),
          method: z.literal("POST"),
          fields: z.object({
            continuationCode: z.string().length(52).regex(/^tpc_[A-Za-z0-9_-]{48}$/),
            path: z.string().min(1).max(512),
            device: z.enum(["full", "desktop", "mobile"]),
          }),
        }),
        draftRevision: z.number().int().positive(),
        basePublishedRevision: z.number().int().nonnegative(),
        expiresAt: dateTimeSchema,
      }),
    )),
  },
  errors: [503],
});

app.openapi(createThemePreviewRoute, async (c) => {
  const actor = requestActorId(c);
  const body = c.req.valid("json");
  const storefrontOrigin = normalizeStorefrontOrigin(c.env.STOREFRONT_URL);
  if (!storefrontOrigin) {
    throw new ServiceUnavailableError(
      "Configure a valid HTTPS Storefront URL before opening a draft preview.",
    );
  }
  const preview = await createThemePreviewSession(
    c.get("db"),
    body.expectedDraftRevision,
    actor,
    body.sourceRevision ?? null,
  );
  const continuationUrl = new URL("/theme-preview/continue", storefrontOrigin);
  if (continuationUrl.toString().length > 512) {
    throw new ServiceUnavailableError(
      "Configure a shorter Storefront URL before opening a draft preview.",
    );
  }
  c.header("Cache-Control", "private, no-cache, no-store, must-revalidate");
  c.header("Referrer-Policy", "no-referrer");
  return ok(c, {
    continuation: {
      url: continuationUrl.toString(),
      method: "POST" as const,
      fields: {
        continuationCode: preview.continuationId,
        path: body.path,
        device: body.device,
      },
    },
    draftRevision: preview.draftRevision,
    basePublishedRevision: preview.basePublishedRevision,
    expiresAt: iso(preview.expiresAt),
  });
});

// ─────────────────────────────────────────
// MEDIA DELIVERY
// ─────────────────────────────────────────

const MEDIA_HOST_MAX_LENGTH = 253;
const MEDIA_HOST_LIST_MAX_COUNT = 24;

const mediaHostFields = {
  canonicalCdnUrl: z.string().max(MEDIA_HOST_MAX_LENGTH).refine(isValidMediaHostInput, {
    message:
      "Use a hostname only, without paths, queries, wildcards, or credentials.",
  }),
  canonicalHostAliases: z
    .array(
      z.string().max(MEDIA_HOST_MAX_LENGTH).refine(isValidMediaHostInput, {
        message:
          "Use hostnames only, without paths, queries, wildcards, or credentials.",
      }),
    ).max(MEDIA_HOST_LIST_MAX_COUNT),
};
const mediaOptimizationSchema = z.object(mediaHostFields);

function projectMediaOptimizationSettings(
  settings: { canonicalCdnUrl: string; canonicalHostAliases: string[] },
) {
  return {
    canonicalCdnUrl: settings.canonicalCdnUrl.slice(0, MEDIA_HOST_MAX_LENGTH),
    canonicalHostAliases: settings.canonicalHostAliases.slice(
      0,
      MEDIA_HOST_LIST_MAX_COUNT,
    ).map((host) => host.slice(0, MEDIA_HOST_MAX_LENGTH)),
  };
}
const mediaOptimizationDocumentSchema = mediaOptimizationSchema.extend({
  revision: revisionSchema,
});
const mediaOptimizationSaveResponseSchema = mediaOptimizationDocumentSchema.extend({
  message: z.string(),
});

const getMediaOptimizationRoute = createRoute({
  method: "get",
  path: "/media",
  tags: ["Admin - Settings"],
  summary: "Get media delivery host settings",
  operationId: "dashboard.settings.media_delivery_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: 16_384 } },
  when: "Use when reading the media delivery host settings.",
  responses: { 200: jsonResponse("Media settings", successEnvelope(mediaOptimizationDocumentSchema)) },
});

app.openapi(getMediaOptimizationRoute, async (c) => {
  const { value, revision } = await readSettingsForEdit(c.get("db"), mediaDocument);
  return ok(c, { ...projectMediaOptimizationSettings(value), revision });
});

const saveMediaOptimizationRoute = createRoute({
  method: "post",
  path: "/media",
  tags: ["Admin - Settings"],
  summary: "Save media delivery host settings",
  operationId: "dashboard.settings.media_delivery_update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  // Every picture of the shop comes from this host: a foreign one sees each visitor and may show them anything.
  agent: { impact: "security", revision: "required", limits: { request: 16_384, response: 16_384 } },
  when: "Use when changing the media delivery host.",
  request: {
    // A field left out stays as it is: neither may fall back to a default (`.partial()` would keep one).
    body: jsonBody(z.object({ ...mediaHostFields, expectedRevision: revisionSchema }).partial({ canonicalCdnUrl: true, canonicalHostAliases: true })),
  },
  responses: { 200: jsonResponse("Media settings saved", successEnvelope(mediaOptimizationSaveResponseSchema)) },
  errors: [409],
});

app.openapi(saveMediaOptimizationRoute, async (c) => {
  const { expectedRevision, ...body } = c.req.valid("json");
  const saved = await saveMediaOptimizationSettings(c.get("db"), body, { expectedRevision });

  return ok(c, {
    message: "Media settings saved successfully",
    ...projectMediaOptimizationSettings(saved.value),
    revision: saved.revision,
  });
});

// ─────────────────────────────────────────
// SEO
// ─────────────────────────────────────────

const getSeoRoute = createRoute({
  method: "get",
  path: "/seo",
  tags: ["Admin - Settings"],
  summary: "Get SEO settings",
  operationId: "dashboard.seo.settings_get",
  permission: { anyOf: ANY_STAFF },
  agent: { limits: { request: 16_384 } },
  when: "Use when reading SEO settings: homepage title, social image, feeds, return policy schema.",
  responses: { 200: jsonResponse("SEO settings", successEnvelope(seoSettingsSchema)) },
});

app.openapi(getSeoRoute, async (c) => {
  const { value, revision } = await readSettingsForEdit(c.get("db"), seoDocument);
  return ok(c, { ...projectSeoSettings(value), revision });
});

const productFeedDiagnosticReasonSchema = z.enum(
  PRODUCT_FEED_DIAGNOSTIC_REASONS,
);
const PRODUCT_FEED_DIAGNOSTIC_ID_MAX_LENGTH = 128;
const PRODUCT_FEED_DIAGNOSTIC_NAME_MAX_LENGTH = 200;
const PRODUCT_FEED_DIAGNOSTIC_SLUG_MAX_LENGTH = 200;

const productFeedDiagnosticSampleSchema = z.object({
  id: z.string().max(PRODUCT_FEED_DIAGNOSTIC_ID_MAX_LENGTH),
  name: z.string().max(PRODUCT_FEED_DIAGNOSTIC_NAME_MAX_LENGTH),
  slug: z.string().max(PRODUCT_FEED_DIAGNOSTIC_SLUG_MAX_LENGTH),
  reason: productFeedDiagnosticReasonSchema,
});

const productFeedDiagnosticReasonSummarySchema = z.object({
  reason: productFeedDiagnosticReasonSchema,
  products: z.number(),
  rows: z.number(),
  samples: z
    .array(productFeedDiagnosticSampleSchema)
    .max(PRODUCT_FEED_DIAGNOSTIC_MAX_SAMPLE_LIMIT),
});

const feedFilesSchema = z.object({
  perFile: z.number().int().min(1).openapi({ description: "Products one feed file lists (the store's `feedProductsPerRequest`)." }),
  files: z.array(z.object({
    number: z.number().int().min(1),
    from: z.string().openapi({ description: "The file's stored start, its URL's `from` (`<seconds>` or `<seconds>.<product id>`); `0` is the bare feed URL." }),
    to: z.string().nullable().openapi({ description: "The next file's start; null for the newest file." }),
    last: z.boolean(),
    overfull: z.boolean().openapi({ description: "Holds more products than a file lists until the maintenance splits it (within a minute); its feed lists what fits." }),
    registered: z.boolean().openapi({ description: "A person confirmed adding this file's links to Google and Meta (`dashboard.seo.feed_files_register`); the bare first link counts as added." }),
  })).max(FEED_FILES_MAX),
  checking: z.boolean().openapi({ description: "The maintenance is still checking every file (after the capacity changes or on its first run): new links may still appear." }),
  unregistered: z.number().int().min(0).openapi({ description: "Links no person has confirmed adding to Google and Meta." }),
});

const productFeedDiagnosticsSchema = z.object({
  policy: z.object({
    productCatalogEnabled: z.boolean(),
    includeUnavailableProducts: z.boolean(),
    variantStrategy: z.enum(["products", "variants"]),
  }),
  scan: z.object({
    limit: z.number(),
    scannedProducts: z.number(),
    truncated: z.boolean(),
    sampleLimitPerReason: z.number(),
  }),
  totals: z.object({
    emittedRows: z.number(),
    emittedProductRows: z.number(),
    emittedVariantRows: z.number(),
    productsWithIssues: z.number(),
    skippedRows: z.number(),
  }),
  reasons: z
    .array(productFeedDiagnosticReasonSummarySchema)
    .max(PRODUCT_FEED_DIAGNOSTIC_REASONS.length),
  files: feedFilesSchema.optional().openapi({
    description: "With `files=true`: every feed file. Google and Meta fetch one file per registered URL, so each must be registered.",
  }),
  newFeedLinks: z.number().int().min(0).openapi({ description: "Feed file links no person has confirmed adding to Google and Meta (the home to-do)." }),
});

function projectProductFeedDiagnostics(
  diagnostics: Awaited<ReturnType<typeof getProductFeedDiagnostics>>,
) {
  return {
    ...diagnostics,
    reasons: diagnostics.reasons
      .slice(0, PRODUCT_FEED_DIAGNOSTIC_REASONS.length)
      .map((summary) => ({
        ...summary,
        samples: summary.samples
          .slice(0, PRODUCT_FEED_DIAGNOSTIC_MAX_SAMPLE_LIMIT)
          .map((sample) => ({
            id: sample.id.slice(0, PRODUCT_FEED_DIAGNOSTIC_ID_MAX_LENGTH),
            name: sample.name.slice(0, PRODUCT_FEED_DIAGNOSTIC_NAME_MAX_LENGTH),
            slug: sample.slug.slice(0, PRODUCT_FEED_DIAGNOSTIC_SLUG_MAX_LENGTH),
            reason: sample.reason,
          })),
      })),
  };
}

const productFeedDiagnosticsQuerySchema = z.object({
  scanLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PRODUCT_FEED_DIAGNOSTIC_MAX_SCAN_LIMIT)
    .optional(),
  sampleLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PRODUCT_FEED_DIAGNOSTIC_MAX_SAMPLE_LIMIT)
    .optional(),
  channel: z.enum(CATALOG_CHANNEL_IDS).optional().openapi({
    description: "The catalogue channel to diagnose: `sc_google` (default), `sc_meta` or `sc_agents`.",
  }),
  files: z.enum(["true"]).optional().openapi({
    description: "Also list every feed file (`files`).",
  }),
});

const seoDiscoveryLiveProbeCountsSchema = z.object({
  robotsSitemapLines: z.number().optional(),
  sitemapLocs: z.number().optional(),
  feedItems: z.number().optional(),
  feedLinks: z.number().optional(),
  absoluteFeedLinks: z.number().optional(),
  imageLinks: z.number().optional(),
  absoluteImageLinks: z.number().optional(),
  availabilityValues: z.number().optional(),
  ucpValidJson: z.number().optional(),
  ucpVersion: z.string().optional(),
  ucpShoppingRestServices: z.number().optional(),
  ucpCatalogCapabilities: z.number().optional(),
  ucpForbiddenCapabilities: z.number().optional(),
  ucpPaymentHandlers: z.number().optional(),
});

const seoDiscoveryLiveProbeResourceSchema = z.object({
  key: z.enum([
    "robots",
    "sitemap",
    "productFeed",
    "facebookFeed",
    "ucpProfile",
    "staticPagesSitemap",
    "productsSitemap",
    "categoriesSitemap",
    "collectionsSitemap",
    "pagesSitemap",
    "articlesSitemap",
  ]),
  kind: z.enum(["robots", "sitemap", "feed", "ucpProfile", "sitemapChild"]),
  label: z.string(),
  path: z.string(),
  href: z.string().nullable(),
  ok: z.boolean(),
  status: z.number().int().nullable(),
  contentType: z.string().nullable(),
  cacheControl: z.string().nullable(),
  counts: seoDiscoveryLiveProbeCountsSchema,
  bodyTruncated: z.boolean().optional(),
  disabledReason: z.string().optional(),
  error: z.string().optional(),
  expectedRobotsSitemapLines: z.number().int().optional(),
  minimumSitemapLocs: z.number().int().optional(),
});

const seoDiscoveryLiveProbeResultSchema = z.object({
  baseUrl: z.string().nullable(),
  checkedAt: z.string(),
  ok: z.boolean(),
  error: z.string().optional(),
  resources: z.array(seoDiscoveryLiveProbeResourceSchema),
});

const getSeoFeedDiagnosticsRoute = createRoute({
  method: "get",
  path: "/seo/feed-diagnostics",
  tags: ["Admin - Settings"],
  summary: "Get product feed diagnostics",
  operationId: "dashboard.seo.feed_diagnostics",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384 } },
  when: "Use when products do not show in Google or Facebook shopping: what is wrong in the product feed.",
  request: { query: productFeedDiagnosticsQuerySchema },
  responses: { 200: jsonResponse("Product feed diagnostics", successEnvelope(productFeedDiagnosticsSchema)) },
});

app.openapi(getSeoFeedDiagnosticsRoute, async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const [seo, currency] = await Promise.all([
    getSeoSettings(db),
    readStoreCurrency(db),
  ]);
  const files = await listFeedFiles(db);
  const diagnostics = await getProductFeedDiagnostics(db, seo.discovery.feeds, {
    scanLimit: query.scanLimit,
    sampleLimitPerReason: query.sampleLimit,
    storefrontBaseUrl: c.env.STOREFRONT_URL,
    currencyCode: currency.code,
    priceIncrementMinor: currency.priceIncrementMinor,
    channel: query.channel,
  });
  return ok(c, {
    ...projectProductFeedDiagnostics(diagnostics),
    newFeedLinks: files.unregistered,
    ...(query.files === "true"
      ? { files: { ...files, perFile: storeLimits().lists.feedProductsPerRequest, files: files.files.slice(0, FEED_FILES_MAX) } }
      : {}),
  });
});

const registerSeoFeedFilesRoute = createRoute({
  method: "post",
  path: "/seo/feed-files/registered",
  tags: ["Admin - Settings"],
  summary: "Confirm feed file links were added to Google and Meta",
  description: "A person confirms they added these files' links in Google Merchant Center and Meta Commerce Manager; the home to-do counts the links nobody has confirmed. Only listed file starts are accepted, and a repeat changes nothing.",
  operationId: "dashboard.seo.feed_files_register",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  agent: { limits: { request: 16_384 } },
  when: "Use when the merchant says they added product feed file links to Google Merchant Center and Meta Commerce Manager.",
  request: {
    body: jsonBody(z.object({
      starts: z.array(z.string().max(80).regex(FEED_FILE_START_PATTERN)).min(1).max(FEED_FILES_MAX).openapi({ description: "The files' starts (`from`) whose links were added." }),
    }).strict()),
  },
  responses: { 200: jsonResponse("The feed files after the confirmation", successEnvelope(feedFilesSchema)) },
});

app.openapi(registerSeoFeedFilesRoute, async (c) => {
  const { starts } = c.req.valid("json");
  const files = await markFeedFilesRegistered(c.get("db"), starts);
  return ok(c, { ...files, perFile: storeLimits().lists.feedProductsPerRequest, files: files.files.slice(0, FEED_FILES_MAX) });
});

const getSeoLiveProbeRoute = createRoute({
  method: "get",
  path: "/seo/live-probe",
  tags: ["Admin - Settings"],
  summary: "Probe bounded public discovery resources",
  operationId: "dashboard.seo.live_probe",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { openWorld: true, batch: "sequential", limits: { request: 16_384 } },
  when: "Use when checking the live robots.txt, sitemap and product feed.",
  responses: { 200: jsonResponse("Bounded live discovery probe", successEnvelope(seoDiscoveryLiveProbeResultSchema)) },
});

app.openapi(getSeoLiveProbeRoute, async (c) => {
  const db = c.get("db");
  const result: SeoDiscoveryLiveProbeResult = await runSeoDiscoveryLiveProbe({
    getDiscoveryPolicy: async () => getSeoSettings(db),
    getStorefrontUrl: async () => getStorefrontUrlSetting(db),
  });
  return ok(c, result);
});


const saveSeoRoute = createRoute({
  method: "post",
  path: "/seo",
  tags: ["Admin - Settings"],
  summary: "Save SEO settings",
  operationId: "dashboard.seo.settings_update",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  agent: { revision: "required", limits: { request: 65_536, response: 16_384 } },
  when: "Use when changing store SEO settings: homepage title and description, social image, feed options.",
  request: { body: jsonBody(saveSeoSchema) },
  responses: { 200: jsonResponse("SEO saved", savedRevisionResponse) },
  errors: [409],
});

app.openapi(saveSeoRoute, async (c) => {
  const { expectedRevision, ...data } = c.req.valid("json");
  const { revision } = await saveSeoSettings(c.get("db"), data, { expectedRevision });

  return ok(c, { message: "SEO settings saved successfully", revision });
});

// ─────────────────────────────────────────
// CATALOGUE (Online store -> Preferences: how listings behave)
// ─────────────────────────────────────────

const defaultListingSortSchema = z.enum(STOREFRONT_DEFAULT_LISTING_SORTS).openapi({
  description: "The order category, collection, brand and search listings open in when their address names none: orders that page by cursor. A collection with picked products keeps its own order; a search with words opens best match first. The list may grow.",
});

const catalogSettingsSchema = z.object({
  revision: revisionSchema,
  defaultListingSort: defaultListingSortSchema,
});

const getCatalogSettingsRoute = createRoute({
  method: "get",
  path: "/catalog",
  tags: ["Admin - Settings"],
  summary: "Get catalogue settings",
  operationId: "dashboard.catalog.settings_get",
  // Online store -> Preferences, beside the SEO settings: the same people save the page.
  permission: { anyOf: ANY_STAFF },
  agent: { limits: { request: 16_384 } },
  when: "Use when reading how storefront listings behave: the order listings open in.",
  responses: { 200: jsonResponse("Catalogue settings", successEnvelope(catalogSettingsSchema)) },
});

app.openapi(getCatalogSettingsRoute, async (c) => {
  const { value, revision } = await readSettingsForEdit(c.get("db"), catalogDocument);
  return ok(c, { defaultListingSort: value.defaultListingSort, revision });
});

const saveCatalogSettingsRoute = createRoute({
  method: "post",
  path: "/catalog",
  tags: ["Admin - Settings"],
  summary: "Save catalogue settings",
  operationId: "dashboard.catalog.settings_update",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  agent: { revision: "required", limits: { request: 16_384, response: 16_384 } },
  when: "Use when changing the order category, collection, brand and search listings open in.",
  request: { body: jsonBody(z.object({ expectedRevision: revisionSchema, defaultListingSort: defaultListingSortSchema }).strict()) },
  responses: { 200: jsonResponse("Catalogue settings saved", savedRevisionResponse) },
  errors: [409],
});

app.openapi(saveCatalogSettingsRoute, async (c) => {
  const { expectedRevision, defaultListingSort } = c.req.valid("json");
  const { revision } = await catalogDocument.write(c.get("db"), { defaultListingSort }, {}, { expectedRevision });
  return ok(c, { message: "Catalogue settings saved", revision });
});

// ─────────────────────────────────────────
// STOREFRONT URL
// ─────────────────────────────────────────

const STOREFRONT_URL_MAX_LENGTH = 2_048;
const STORE_NAME_MAX_LENGTH = 200;

const getStorefrontUrlRoute = createRoute({
  method: "get",
  path: "/storefront-url",
  tags: ["Admin - Settings"],
  summary: "Get storefront URL",
  operationId: "dashboard.settings.storefront_url_get",
  permission: { anyOf: ANY_STAFF },
  agent: { limits: { request: 16_384, response: 8192 } },
  when: "Use when reading the storefront URL.",
  responses: {
    200: jsonResponse("Storefront URL", successEnvelope(
      z.object({
        storefrontUrl: z.string().max(STOREFRONT_URL_MAX_LENGTH),
        /**
         * The store's public name (Business settings), "" while unset. Buyers
         * see it on every page, so every signed-in staff member may read it here.
         */
        storeName: z.string().max(STORE_NAME_MAX_LENGTH),
        /** The platform document's revision (the storefront origin lives there). */
        revision: revisionSchema,
      }),
    )),
  },
});

app.openapi(getStorefrontUrlRoute, async (c) => {
  const db = c.get("db");
  const [{ value, revision }, business] = await Promise.all([
    readSettingsForEdit(db, platformDocument),
    readSettingsForEdit(db, businessDocument),
  ]);
  const storefrontUrl = normalizeStorefrontOrigin(value.storefrontUrl);
  return ok(c, {
    storefrontUrl:
      storefrontUrl && storefrontUrl.length <= STOREFRONT_URL_MAX_LENGTH
        ? storefrontUrl
        : "",
    storeName: business.value.companyName.trim().slice(0, STORE_NAME_MAX_LENGTH),
    revision,
  });
});

const saveStorefrontUrlSchema = z.object({
  expectedRevision: revisionSchema,
  storefrontUrl: z
    .string()
    .trim()
    .min(1, "Enter the public store origin.")
    .max(STOREFRONT_URL_MAX_LENGTH)
    .refine(
      (value) => normalizeStorefrontOrigin(value) !== null,
      "Use an HTTPS origin without credentials, a path, query, or fragment. HTTP is limited to loopback development.",
    ),
});

const saveStorefrontUrlRoute = createRoute({
  method: "post",
  path: "/storefront-url",
  tags: ["Admin - Settings"],
  summary: "Save storefront URL",
  operationId: "dashboard.settings.storefront_url_update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { impact: "security", revision: "required", limits: { request: 16_384, response: 8192 } },
  when: "Use when the shop's web address or domain changed.",
  request: { body: jsonBody(saveStorefrontUrlSchema) },
  responses: { 200: jsonResponse("URL saved", savedRevisionResponse) },
  errors: [409],
});

app.openapi(saveStorefrontUrlRoute, async (c) => {
  const { storefrontUrl, expectedRevision } = c.req.valid("json");
  const { revision } = await saveStorefrontUrl(c.get("db"), storefrontUrl, settingsMirror(c.env), { expectedRevision });

  return ok(c, { message: "Storefront URL saved successfully", revision });
});

// ── Allowed Countries ──

const COUNTRY_CODE_MAX_COUNT = 249;
const countryCodeSchema = z.string().regex(/^[A-Z]{2}$/);

function projectAllowedCountries(settings: {
  allowedCountries: unknown[];
  allowedCountriesMode: unknown;
}): {
  allowedCountries: string[];
  allowedCountriesMode: "include" | "exclude";
} {
  return {
    allowedCountries: [
      ...new Set(
        settings.allowedCountries
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim().toUpperCase())
          .filter((value) => /^[A-Z]{2}$/.test(value)),
      ),
    ].slice(0, COUNTRY_CODE_MAX_COUNT),
    allowedCountriesMode: settings.allowedCountriesMode === "exclude"
      ? ("exclude" as const)
      : ("include" as const),
  };
}

const getAllowedCountriesRoute = createRoute({
  method: "get",
  path: "/allowed-countries",
  tags: ["Admin - Settings"],
  summary: "Get allowed countries for phone numbers",
  operationId: "dashboard.settings.customer_countries_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: 16_384 } },
  when: "Use when asked which countries' phone numbers checkout accepts.",
  responses: {
    200: jsonResponse("Allowed countries list", successEnvelope(
      z
        .object({
          allowedCountries: z
            .array(countryCodeSchema)
            .max(COUNTRY_CODE_MAX_COUNT),
          allowedCountriesMode: z.enum(["include", "exclude"]),
          revision: revisionSchema,
        })
        .strict(),
    )),
  },
});

app.openapi(getAllowedCountriesRoute, async (c) => {
  const db = c.get("db");
  const { value, revision } = await readSettingsForEdit(db, customerCountriesDocument);
  return ok(c, { ...projectAllowedCountries(value), revision });
});

const saveAllowedCountriesRoute = createRoute({
  method: "put",
  path: "/allowed-countries",
  tags: ["Admin - Settings"],
  summary: "Save allowed countries for phone numbers",
  operationId: "dashboard.settings.customer_countries_update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { revision: "required", limits: { request: 16_384, response: 8192 } },
  when: "Use when changing which countries' phone numbers checkout accepts.",
  request: {
    body: jsonBody(z.object({
      allowedCountries: z
        .array(countryCodeSchema)
        .max(COUNTRY_CODE_MAX_COUNT),
      mode: z.enum(["include", "exclude"]).openapi({ description: "include: only these countries; exclude: every country but these." }),
      expectedRevision: revisionSchema,
    })),
  },
  responses: { 200: jsonResponse("Countries saved", savedRevisionResponse) },
  errors: [409],
});

app.openapi(saveAllowedCountriesRoute, async (c) => {
  const db = c.get("db");
  const { allowedCountries, mode, expectedRevision } = c.req.valid("json");
  const projected = projectAllowedCountries({
    allowedCountries,
    allowedCountriesMode: mode,
  });
  const { revision } = await saveAllowedCountries(
    db,
    projected.allowedCountries,
    projected.allowedCountriesMode,
    { expectedRevision },
  );

  return ok(c, { message: "Allowed countries saved", revision });
});

export { app as siteSettingsRoutes };
