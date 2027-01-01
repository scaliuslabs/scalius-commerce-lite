// src/modules/settings/site-settings.service.ts
// Store presentation and store-detail settings: currency, the theme workflow
// (everything that shapes how the storefront looks: brand, announcement,
// footer words, homepage sections and what `/` shows), media hosts, SEO,
// storefront URL, and customer countries. Storage lives in ./documents;
// cache effects stay in the routes.

import {
  media,
  orders,
  pluginInstallations,
  products,
  shippingMethods,
  themePreviewSessions,
  themeSettings,
  themeSettingsDrafts,
  themeSettingsVersions,
  themeRestorePoints,
  themeTemplateReleases,
  themeTemplateDesigns,
  user,
} from "@scalius/database/schema";
import { eq, and, desc, gt, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import {
  buildBatchGuard,
  isBatchGuardError,
  safeBatch,
  type Database,
  holdRows,
} from "@scalius/database/client";
import {
  AppError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from "@scalius/core/errors";
import { urlsNotReadyFilesImages } from "../media-references";
import { themeRefusal, themeRefusalDetails } from "./theme-refusal";
import { applyThemeSetOps, type ThemeSetOp } from "./theme-set-ops";
import { normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import {
  DEFAULT_STOREFRONT_THEME,
  THEME_VERSION_CHANGES_MAX,
  compareThemeDocuments,
  checkStorefrontThemeSave,
  compileStorefrontPrivatePages,
  privatePagesPolicyCurrent,
  privatePagesCompiledCurrent,
  privatePagesPending,
  PRIVATE_ANATOMY_VERSION,
  PRIVATE_CHECKER_VERSION,
  PRIVATE_POLICY_VERSION,
  storedRowWithCompiled,
  privatePagesContextOf,
  privateTokenApps,
  filledPrivatePages,
  parseStoredStorefrontThemeDocument,
  readStoredStorefrontThemeDocument,
  upgradeStorefrontThemeDocument,
  withHeldRefusals,
  storefrontRenderPrivatePages,
  storefrontThemeAppReferences,
  storefrontThemeTemplateKey,
  storefrontThemeMediaIds,
  storefrontThemeMediaReferences,
  storefrontThemeWithoutMedia,
  storefrontNextSectionId,
  storefrontSectionSchema,
  switchStorefrontTemplate,
  planStorefrontTemplateUpdate,
  storefrontPartWords,
  storefrontSkinGone,
  storefrontTemplateReleaseOf,
  storefrontTemplateUpdateCounts,
  storefrontTemplateUpdateDefaults,
  storefrontTemplateUpdateDigest,
  storefrontTexts,
  storefrontThemeAsShipped,
  storefrontThemeWithoutGoneSkins,
  takeStorefrontTemplateUpdate,
  themeDocumentChangeSchema,
  type StorefrontAppTemplateTheme,
  type StorefrontSkinGone,
  type StorefrontSwitchHome,
  type StorefrontTemplateUpdateInput,
  type StorefrontTemplateUpdateItem,
  type StorefrontTemplateUpdateLeftOut,
  type PrivatePageKey,
  type PrivatePageRefusal,
  type StorefrontLandingPage,
  type StorefrontLogoDrawing,
  type StorefrontPageTemplate,
  type StorefrontSection,
  type StorefrontTemplateChoice,
  type StorefrontTemplateSwitchPlan,
  type StorefrontThemeDocument,
  type StorefrontThemeSaveIssue,
  storefrontLayoutOf,
  storefrontThemeFromLayoutView,
  storefrontThemeWithLayout,
  type StorefrontThemeSaveReason,
  type StorefrontThemeReadRepair,
  type ThemeDocumentChange,
} from "@scalius/shared/storefront-theme";
import type { StorefrontExtension } from "@scalius/shared/plugins/storefront-components";
import type { PluginSettingsSchema } from "@scalius/shared/plugins/settings-schema";
import { mergeSeoDiscoverySettings, type SeoDiscoverySettings } from "@scalius/shared/seo-discovery";
import { mergeSeoReturnPolicySettings, type SeoReturnPolicySettings } from "@scalius/shared/seo-return-policy";
import {
  currencyDocument,
  customerCountriesDocument,
  mediaDocument,
  normalizeMediaHost,
  seoDocument,
  type CurrencySettings,
  type MediaOptimizationSettings,
} from "./documents";
import type { SettingsDocument, SettingsDocumentWriteResult } from "../../settings-store";
import { assertThemeBindings, cardFieldsLive, isCardFieldGone } from "./theme-bindings";

export { applyThemeSetOps, THEME_SET_OPS_MAX, type ThemeSetOp } from "./theme-set-ops";

/** The revision the merchant's editor loaded; a stale one is a 409 conflict. */
export interface SettingsSaveOptions {
  expectedRevision?: number;
}

/** A document as an editor loads it: its value and the revision a save must send back. */
export async function readSettingsForEdit<T extends object>(
  db: Database,
  document: SettingsDocument<T>,
): Promise<SettingsDocumentWriteResult<T>> {
  const { value, revision } = await document.readDetailed(db, {}, { skipCache: true });
  return { value, revision };
}

type PartialSeoDiscoverySettings = {
  feeds?: Partial<SeoDiscoverySettings["feeds"]>;
};
type PartialSeoReturnPolicySettings = Partial<SeoReturnPolicySettings>;

// ─────────────────────────────────────────
// Currency
// ─────────────────────────────────────────

const CURRENCY_CHANGE_CONFLICT_MESSAGE =
  "Currency code cannot be changed after products or orders exist. You can still update the currency symbol.";

/** Catalog, shipping and order amounts are minor units of this currency, so it locks once any exist. */
export async function isCurrencyCodeLocked(db: Database): Promise<boolean> {
  const [productRows, orderRows, shippingRows] = await safeBatch(db, [
    db.select({ id: products.id }).from(products).limit(1),
    db.select({ id: orders.id }).from(orders).limit(1),
    db.select({ id: shippingMethods.id }).from(shippingMethods).limit(1),
  ]);

  return Boolean(productRows?.length || orderRows?.length || shippingRows?.length);
}

export async function getCurrencySettings(db: Database): Promise<CurrencySettings> {
  return currencyDocument.read(db);
}

export async function saveCurrencySettings(
  db: Database,
  data: {
    currencyCode?: string;
    currencySymbol?: string;
  },
  options: SettingsSaveOptions = {},
) {
  const current = await getCurrencySettings(db);
  const currencyCode = data.currencyCode === undefined
    ? current.currencyCode
    : normalizeSupportedCurrencyCode(data.currencyCode);

  if (!currencyCode) {
    throw new ValidationError("Select a supported three-letter currency code.");
  }

  const currencySymbol = typeof data.currencySymbol === "string" && data.currencySymbol.trim()
    ? data.currencySymbol.trim()
    : current.currencySymbol;

  if (currencyCode !== current.currencyCode && await isCurrencyCodeLocked(db)) {
    throw new ConflictError(CURRENCY_CHANGE_CONFLICT_MESSAGE);
  }

  const saved = await currencyDocument.write(
    db,
    { currencyCode, currencySymbol },
    {},
    { ...options, replace: true },
  );
  // A new currency prices at its own default increment: the caller resets the
  // backup market's (markets domain), which owns it.
  return { ...saved, currencyChanged: currencyCode !== current.currencyCode };
}
// ─────────────────────────────────────────
// Theme
// ─────────────────────────────────────────
//
// One published document (`theme_settings`), one shared draft
// (`theme_settings_drafts`) and immutable published versions
// (`theme_settings_versions`). Every write is a guarded batch on revisions:
// the draft revision only ever grows (no ABA), publish writes the live row,
// its version row, the history prune and the rebased draft at once, and
// restore/discard replace only the draft. A version row stores
// `{"meta": {changes, moreChanges, note}, "theme": <document>}`; rows written
// before history metadata hold the bare document and read with no changes.

const THEME_SETTINGS_ID = "default";

/** Published versions kept for history and restore, pruned in the publish batch. */
export const THEME_VERSION_HISTORY_LIMIT = 20;
/** Most versions one history page lists: metadata only, and five worst-case entries stay under the 64 KiB agent result ceiling. */
export const THEME_VERSION_PAGE_LIMIT = 5;
/** A publication note's length. */
export const THEME_PUBLISH_NOTE_MAX = 500;

export interface ThemeSettingsDocument {
  theme: StorefrontThemeDocument;
  revision: number;
  /** The stored live theme did not read, and why: the theme here is the default one shoppers see. */
  unreadable?: string;
  /** What the read of the stored live theme repaired (a link left out, an unknown member): shoppers see it repaired. */
  repairs?: StorefrontThemeReadRepair[];
}

export interface ThemeDraftDocument {
  theme: StorefrontThemeDocument;
  revision: number;
  basePublishedRevision: number;
  updatedAt: Date | null;
  /** The stored draft did not read: it opens as the live theme, never published as it is (the next save replaces it). */
  unreadable?: boolean;
  /** Who saved the draft last (the editor's conflict notice names them). */
  updatedBy?: string | null;
  updatedByName?: string | null;
}

/** Who published the live theme, and when. */
export interface ThemePublication {
  revision: number;
  publishedBy: string | null;
  publishedByName: string | null;
  createdAt: Date;
}

/** Revisions and status only: what a save, publish, restore or discard answers. */
export interface ThemeStatus {
  published: { revision: number };
  draft: { revision: number; basePublishedRevision: number; updatedAt: Date | null };
  draftDiffersFromLive: boolean;
  lastPublished: ThemePublication | null;
}

export interface ThemeWorkspaceDocument {
  published: ThemeSettingsDocument;
  draft: ThemeDraftDocument;
  draftDiffersFromLive: boolean;
  lastPublished: ThemePublication | null;
}

/** A published version as the history lists it (no document). */
export interface ThemeVersionSummary {
  id: string;
  revision: number;
  source: "publish" | "rollback" | "migration";
  sourceRevision: number | null;
  publishedBy: string | null;
  publishedByName: string | null;
  createdAt: Date;
  changes: ThemeDocumentChange[];
  /** Changes past the stored list. */
  moreChanges: number;
  note: string | null;
}

export interface ThemeVersionDocument extends ThemeVersionSummary {
  theme: StorefrontThemeDocument;
}

/** What a live preview renders: the saved draft (or one version) as it is when the preview reads it. */
export interface ThemePreviewSessionDocument {
  theme: StorefrontThemeDocument;
  draftRevision: number;
  basePublishedRevision: number;
  expiresAt: Date;
}

export interface ThemePreviewContinuationDocument {
  continuationId: string;
  draftRevision: number;
  basePublishedRevision: number;
  expiresAt: Date;
}

const themeVersionMetaSchema = z.object({
  changes: z.array(themeDocumentChangeSchema).max(THEME_VERSION_CHANGES_MAX),
  moreChanges: z.number().int().nonnegative(),
  note: z.string().max(THEME_PUBLISH_NOTE_MAX).nullable(),
}).strict();
type ThemeVersionMeta = z.infer<typeof themeVersionMetaSchema>;
const NO_VERSION_META: ThemeVersionMeta = { changes: [], moreChanges: 0, note: null };

/** Stored theme rows are read strictly; an unreadable one fails closed. */
function parseAuthoritativeThemeSettings(value: string): StorefrontThemeDocument {
  const theme = parseStoredStorefrontThemeDocument(value);
  if (!theme) {
    throw new ServiceUnavailableError(
      "Published storefront style is unreadable. Re-save it before editing.",
    );
  }
  return theme;
}

function parseVersionMeta(value: unknown): ThemeVersionMeta {
  if (value === null || value === undefined) return NO_VERSION_META;
  const parsed = themeVersionMetaSchema.safeParse(typeof value === "string" ? JSON.parse(value) : value);
  if (!parsed.success) throw new ServiceUnavailableError("Storefront style history is unreadable.");
  return parsed.data;
}

/** A version row's document and metadata; a bare document is a version from before metadata. */
function parseVersionRow(serialized: string): { theme: StorefrontThemeDocument; meta: ThemeVersionMeta } {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new ServiceUnavailableError("Storefront style history is unreadable.");
  }
  const envelope = value && typeof value === "object" && "meta" in value && "theme" in value
    ? value as { meta: unknown; theme: unknown }
    : null;
  if (!envelope) return { theme: parseAuthoritativeThemeSettings(serialized), meta: NO_VERSION_META };
  return { theme: parseAuthoritativeThemeSettings(JSON.stringify(envelope.theme)), meta: parseVersionMeta(envelope.meta) };
}

function assertNonnegativeRevision(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new ValidationError(`A non-negative ${label} revision is required.`);
  }
}

/**
 * The document as it is stored, through the one shared save checker
 * (`checkStorefrontThemeSave`: schema and contrast, translations, private
 * pages, size), the same one `scalius-plugin validate` runs on an app's templates.
 */
function serializeThemeSettings(theme: StorefrontThemeDocument, baseline?: StorefrontThemeDocument): {
  theme: StorefrontThemeDocument;
  serialized: string;
} {
  // What the store already holds and this write does not touch is not refused (`baseline`).
  const checked = checkStorefrontThemeSave(theme, baseline === undefined ? {} : { baseline });
  if (!checked.ok) {
    throw themeRefusal(checked.refusal.message, checked.refusal.issues);
  }
  return { theme: checked.theme, serialized: checked.serialized };
}

const THEME_REVISION_CONFLICT_SENTINEL = "theme_revision_conflict";
const DRAFT_CONFLICT = "The storefront style or its draft changed in another session. Reload the latest draft before continuing.";

function isThemeRevisionConflict(error: unknown): boolean {
  return isBatchGuardError(error, THEME_REVISION_CONFLICT_SENTINEL);
}

function themeConflict(message = DRAFT_CONFLICT): ConflictError {
  return new ConflictError(message);
}

async function hashThemePreviewToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function selectThemeSettingsRows(db: Database) {
  return db
    .select({ colors: themeSettings.colors, revision: themeSettings.revision })
    .from(themeSettings)
    .where(eq(themeSettings.id, THEME_SETTINGS_ID))
    .limit(1);
}

function selectThemeDraftRows(db: Database) {
  return db
    .select({
      theme: themeSettingsDrafts.theme,
      revision: themeSettingsDrafts.revision,
      basePublishedRevision: themeSettingsDrafts.basePublishedRevision,
      updatedAt: themeSettingsDrafts.updatedAt,
      updatedBy: themeSettingsDrafts.updatedBy,
      updatedByName: user.name,
    })
    .from(themeSettingsDrafts)
    .leftJoin(user, eq(user.id, themeSettingsDrafts.updatedBy))
    .where(eq(themeSettingsDrafts.id, THEME_SETTINGS_ID))
    .limit(1);
}

type ThemeDraftRow = { theme: string; revision: number; basePublishedRevision: number; updatedAt: Date; updatedBy: string | null; updatedByName: string | null };

/** Version rows without their documents: metadata comes out of the stored JSON in the database. */
function selectThemeVersionSummaries(db: Database) {
  return db
    .select({
      id: themeSettingsVersions.id,
      revision: themeSettingsVersions.publishedRevision,
      source: themeSettingsVersions.source,
      sourceRevision: themeSettingsVersions.sourceRevision,
      publishedBy: themeSettingsVersions.publishedBy,
      publishedByName: user.name,
      createdAt: themeSettingsVersions.createdAt,
      meta: sql<string | null>`json_extract(${themeSettingsVersions.theme}, '$.meta')`,
    })
    .from(themeSettingsVersions)
    .leftJoin(user, eq(user.id, themeSettingsVersions.publishedBy));
}

type ThemeVersionSummaryRow = Omit<ThemeVersionSummary, "changes" | "moreChanges" | "note"> & { meta: string | null };

function themeVersionSummary(row: ThemeVersionSummaryRow): ThemeVersionSummary {
  const { meta, ...version } = row;
  return { ...version, publishedByName: version.publishedByName ?? null, ...parseVersionMeta(meta) };
}

/** No published row yet: revision 0 lets the first writer claim revision 1. */
function unpublishedThemeSettings(): ThemeSettingsDocument {
  return { theme: structuredClone(DEFAULT_STOREFRONT_THEME), revision: 0 };
}

export async function getThemeSettings(db: Database): Promise<ThemeSettingsDocument> {
  const current = (await selectThemeSettingsRows(db))[0];
  return current
    ? { theme: parseAuthoritativeThemeSettings(current.colors), revision: current.revision }
    : unpublishedThemeSettings();
}

/** What the maintenance compile did; `refused` names the pages this compile refused (each now draws the store's default look). */
export type PrivatePagesRecompile =
  | { outcome: "none" | "current" | "recompiled" | "unreadable" | "raced" }
  | { outcome: "refused"; pages: PrivatePageKey[]; reasons: string[] };

/**
 * The published theme's private pages compiled by this build when its
 * compiler or its checks did not make them (the first maintenance run after
 * a deploy; a buyer's request never compiles). Until then a compile an older
 * compiler made serves the store's default look, and one only an older policy
 * passed keeps being served (`PRIVATE_POLICY_VERSION`). One read, and one
 * write only then, at the same revision (it is the same document): the
 * row's cache dependency moves with the write. The compile reads the theme as
 * the read gives it (repaired) and only `privatePages.compiled` is written,
 * its fingerprint over the stored row (`storedRowWithCompiled`): no value the
 * read repaired is ever written. A page this compile refuses keeps its source,
 * draws the store's default look and records why (`compiled.refused`, the
 * save's own issues, shown to the merchant on the theme page); so does a page
 * a field a theme cannot set reached (`withHeldRefusals`). Every other page
 * keeps the theme's look.
 */
export async function recompilePublishedPrivatePages(db: Database): Promise<PrivatePagesRecompile> {
  const row = (await selectThemeSettingsRows(db))[0];
  if (!row) return { outcome: "none" };
  // A document this build cannot read is left as it is (the merchant re-saves it); nothing to compile.
  const read = readStoredStorefrontThemeDocument(row.colors);
  if (!read.ok) return { outcome: "unreadable" };
  const theme = read.document;
  if (privatePagesPolicyCurrent(theme.privatePages)) return { outcome: "current" };
  // Every path draws arrangements filled for this anatomy: a newly mandatory part is never missing.
  const compiled = compileStorefrontPrivatePages(filledPrivatePages(theme.privatePages), privatePagesContextOf(theme)).value;
  const privatePages = withHeldRefusals(compiled, read.held ?? []);
  const stored = storedRowWithCompiled(upgradeStorefrontThemeDocument(JSON.parse(row.colors) as unknown), privatePages.compiled, theme.privatePages);
  const written = await db.update(themeSettings)
    .set({ colors: JSON.stringify(stored), updatedAt: sql`unixepoch()` })
    .where(and(eq(themeSettings.id, THEME_SETTINGS_ID), eq(themeSettings.revision, row.revision)))
    .returning({ id: themeSettings.id });
  // A publish moved the revision in between: nothing was written, so the version is not settled (tried again next run).
  if (written.length === 0) return { outcome: "raced" };
  const refused = Object.entries(privatePages.compiled.refused ?? {}) as Array<[PrivatePageKey, PrivatePageRefusal[]]>;
  if (refused.length === 0) return { outcome: "recompiled" };
  return { outcome: "refused", pages: refused.map(([page]) => page), reasons: [...new Set(refused.flatMap(([, issues]) => issues.map((issue) => issue.reason)))] };
}

/** The refusal a page records when no maintenance run finished its compile for this build. */
export const PRIVATE_COMPILE_UNFINISHED = "compile_unfinished";

/**
 * When no maintenance run finished the compile in its tries (it threw, raced
 * a publish, or ran past a run's CPU), the pages still waiting for this
 * build's compile are recorded as refused, with why, where the theme page
 * shows refusals (`compiled.refused`): each keeps drawing the store's default
 * look, as it did while waiting, and the merchant's next publish compiles it.
 * Nothing is compiled here: one read and one write at the same revision. A
 * compile this build still serves (only an older policy passed it) is left
 * as it is. Returns the pages it recorded.
 */
export async function refuseUnfinishedPrivatePages(db: Database): Promise<PrivatePageKey[]> {
  const row = (await selectThemeSettingsRows(db))[0];
  if (!row) return [];
  const read = readStoredStorefrontThemeDocument(row.colors);
  if (!read.ok || privatePagesCompiledCurrent(read.document.privatePages)) return [];
  const pages = privatePagesPending(read.document.privatePages);
  if (pages.length === 0) return [];
  const refusal: PrivatePageRefusal = {
    path: "privatePages",
    reason: PRIVATE_COMPILE_UNFINISHED,
    message: "The store could not finish checking this page's design after its update. Publish the theme to check it again.",
  };
  const compiled = {
    anatomy: PRIVATE_ANATOMY_VERSION,
    sanitizer: PRIVATE_CHECKER_VERSION,
    policy: PRIVATE_POLICY_VERSION,
    css: {},
    refused: Object.fromEntries(pages.map((page) => [page, [refusal]])),
  };
  const stored = storedRowWithCompiled(upgradeStorefrontThemeDocument(JSON.parse(row.colors) as unknown), compiled, read.document.privatePages);
  const written = await db.update(themeSettings)
    .set({ colors: JSON.stringify(stored), updatedAt: sql`unixepoch()` })
    .where(and(eq(themeSettings.id, THEME_SETTINGS_ID), eq(themeSettings.revision, row.revision)))
    .returning({ id: themeSettings.id });
  return written.length === 0 ? [] : pages;
}

/** The live document, the shared draft (the live one until a draft is saved) and who published last. */
/**
 * The live theme as the dashboard opens it, never closed: what the read
 * repaired (`repairs`), or, when the row does not read at all, the default
 * theme with why (`unreadable`), which is what shoppers see; the merchant
 * fixes it by saving (a template, or the editor) and publishing.
 */
/**
 * What the running apps of these documents' designs no longer have, or null
 * when none of them names an app's design. An app that is off keeps its
 * designs: they come back with it.
 */
async function goneSkins(db: Database, themes: readonly StorefrontThemeDocument[]): Promise<StorefrontSkinGone | null> {
  const named = [...new Set(themes.flatMap((theme) => storefrontThemeAppReferences(theme).flatMap((part) => (part.target ? [part.pluginId] : []))))];
  if (named.length === 0) return null;
  const rows = await db.select({
    pluginId: pluginInstallations.pluginId,
    skins: sql<string | null>`json_extract(${pluginInstallations.manifestJson}, '$.storefront.skins')`,
  }).from(pluginInstallations).where(and(
    eq(pluginInstallations.status, "active"),
    sql`${pluginInstallations.pluginId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(named)}))`,
  ));
  return storefrontSkinGone(rows.map(({ pluginId, skins }) => ({ pluginId, skins: JSON.parse(skins ?? "[]") as Array<{ id: string; target: string }> })));
}

/**
 * These documents without the designs their running apps no longer have: the
 * store draws those parts anyway (`storefrontThemeWithoutGoneSkins`). Every
 * read of a draft, a version, a restore point or a remembered design comes
 * through here, so a dead design is gone from the draft with its next save.
 * One that holds words the merchant wrote stays; the theme's own are those of
 * the releases the store keeps.
 */
async function withoutGoneSkins(db: Database, themes: readonly StorefrontThemeDocument[]): Promise<StorefrontThemeDocument[]> {
  const gone = await goneSkins(db, themes);
  if (!gone) return [...themes];
  const left = themes.map((theme) => storefrontThemeWithoutGoneSkins(theme, gone));
  // What still stands holds words: whose they are, the releases the store keeps say.
  const wordy = left.filter((theme) => theme.apps?.template && storefrontThemeAppReferences(theme).some((part) => part.target && gone(`${part.pluginId}/${part.type}`, part.target)));
  if (wordy.length === 0) return left;
  const keys = [...new Set(wordy.map((theme) => theme.apps!.template!))];
  const bases = await db.select({ theme: themeTemplateReleases.theme }).from(themeTemplateReleases)
    .where(sql`${themeTemplateReleases.template} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(keys)}))`);
  const words = storefrontTexts(bases.map((base) => JSON.parse(base.theme) as unknown));
  return left.map((theme) => storefrontThemeWithoutGoneSkins(theme, gone, words));
}

function readPublishedTheme(row: { colors: string; revision: number }): ThemeSettingsDocument {
  const read = readStoredStorefrontThemeDocument(row.colors);
  if (!read.ok) return { theme: structuredClone(DEFAULT_STOREFRONT_THEME), revision: row.revision, unreadable: read.reason.slice(0, 500) };
  return { theme: read.document, revision: row.revision, ...(read.repairs ? { repairs: read.repairs.slice(0, 50) } : {}) };
}

export async function getThemeWorkspace(db: Database): Promise<ThemeWorkspaceDocument> {
  const [publishedRows, draftRows, latestRows] = await safeBatch(db, [
    selectThemeSettingsRows(db),
    selectThemeDraftRows(db),
    selectThemeVersionSummaries(db).orderBy(desc(themeSettingsVersions.publishedRevision)).limit(1),
  ]);
  const publishedRow = (publishedRows as Array<{ colors: string; revision: number }>)[0];
  const live = publishedRow ? readPublishedTheme(publishedRow) : unpublishedThemeSettings();
  const draftRow = (draftRows as ThemeDraftRow[])[0];
  // A draft this build cannot read opens as the live theme: the merchant's next save replaces it.
  const storedDraft = draftRow ? parseStoredStorefrontThemeDocument(draftRow.theme) : null;
  const [liveTheme, draftTheme = null] = await withoutGoneSkins(db, [live.theme, ...(storedDraft ? [storedDraft] : [])]);
  const published = { ...live, theme: liveTheme! };
  const draft: ThemeDraftDocument = draftRow
    ? {
      theme: draftTheme ?? published.theme,
      ...(draftTheme ? {} : { unreadable: true }),
      revision: draftRow.revision,
      basePublishedRevision: draftRow.basePublishedRevision,
      updatedAt: draftRow.updatedAt,
      updatedBy: draftRow.updatedBy ?? null,
      updatedByName: draftRow.updatedByName ?? null,
    }
    : { theme: published.theme, revision: 0, basePublishedRevision: published.revision, updatedAt: null, updatedBy: null, updatedByName: null };
  const latest = (latestRows as ThemeVersionSummaryRow[])[0];
  return {
    published,
    draft,
    draftDiffersFromLive: compareThemeDocuments(published.theme, draft.theme).length > 0,
    lastPublished: latest
      ? { revision: latest.revision, publishedBy: latest.publishedBy, publishedByName: latest.publishedByName ?? null, createdAt: latest.createdAt }
      : null,
  };
}

/** A workspace without its documents. */
export function themeStatus(workspace: ThemeWorkspaceDocument): ThemeStatus {
  return {
    published: { revision: workspace.published.revision },
    draft: {
      revision: workspace.draft.revision,
      basePublishedRevision: workspace.draft.basePublishedRevision,
      updatedAt: workspace.draft.updatedAt,
    },
    draftDiffersFromLive: workspace.draftDiffersFromLive,
    lastPublished: workspace.lastPublished,
  };
}

/**
 * What a theme names must exist when it is saved: every image (brand,
 * slides, section photos on the homepage and landing pages) a ready or
 * trashed image in Files, and a product homepage's product, not in trash.
 * Each problem is reported against its document path (`brand.logo`,
 * `pages.landing.eid.sections.0.settings.slides.1.image`). The storefront
 * still renders only what is public when it reads the theme.
 */
async function assertThemeReferences(db: Database, theme: StorefrontThemeDocument): Promise<void> {
  await assertThemeBindings(db, theme);
  const references = storefrontThemeMediaReferences(theme);
  const mediaIds = [...new Set(references.map((reference) => reference.mediaId))];
  const productId = theme.pages.homeMode.kind === "product" ? theme.pages.homeMode.productId : null;
  // The apps a private page's tokens style by id (`ui.<kind>@<app>`): only installed ones (read only when named).
  const apps = privateTokenApps(Object.fromEntries(Object.values(theme.privatePages.tokens).flatMap((page) => Object.keys(page ?? {}).map((key) => [key, true]))));
  if (mediaIds.length === 0 && productId === null && apps.length === 0) return;
  const [mediaRows, productRows, appRows] = await safeBatch(db, [
    db.select({ id: media.id, kind: media.kind }).from(media).where(and(
      sql`${media.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(mediaIds)}))`,
      notInArray(media.status, ["deleting", "deleted"]),
    )),
    db.select({ id: products.id }).from(products)
      .where(and(eq(products.id, productId ?? ""), isNull(products.deletedAt)))
      .limit(1),
    db.select({ id: pluginInstallations.pluginId }).from(pluginInstallations)
      .where(sql`${pluginInstallations.pluginId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(apps)}))`),
  ]);
  const installed = new Set((appRows as Array<{ id: string }>).map((row) => row.id));
  const missing = apps.filter((app) => !installed.has(app));
  if (missing.length > 0) {
    const message = `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not installed: a private page styles only installed apps' blocks. Remove the ui.*@${missing[0]} tokens or install the app.`;
    throw themeRefusal(message, missing.map((app) => ({ path: "privatePages.tokens", message: `${app} is not installed.`, reason: "unknown_app" })), { apps: missing });
  }
  const images = new Set((mediaRows as Array<{ id: string; kind: string }>)
    .filter((row) => row.kind === "image")
    .map((row) => row.id));
  const issues = references
    .filter((reference) => !images.has(reference.mediaId))
    .map((reference): StorefrontThemeSaveIssue => ({ path: reference.path, message: "That image is not in Files any more. Choose another image.", reason: "media_missing" }));
  if (productId !== null && (productRows as unknown[]).length === 0) {
    issues.push({ path: "pages.homeMode.productId", message: "That product is unavailable or in trash. Choose another product.", reason: "home_product_unavailable" });
  }
  if (issues.length > 0) throw themeRefusal(issues[0]!.message, issues);
}

/** The images a theme names that are no longer (ready or trashed) images in Files. */
async function readMissingThemeImages(db: Database, theme: StorefrontThemeDocument): Promise<Set<string>> {
  const mediaIds = storefrontThemeMediaIds(theme);
  if (mediaIds.length === 0) return new Set();
  const rows = await db.select({ id: media.id, kind: media.kind }).from(media).where(and(
    sql`${media.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(mediaIds)}))`,
    notInArray(media.status, ["deleting", "deleted"]),
  ));
  const images = new Set(rows.filter((row) => row.kind === "image").map((row) => row.id));
  return new Set(mediaIds.filter((id) => !images.has(id)));
}

/** A restore refused because the version names images deleted from Files since (`details.missingImages`: how many). */
export const THEME_VERSION_IMAGES_MISSING = "theme_version_images_missing";

/** What the store's active apps draw, as the publishing route reads it: the layout's `appExtensions`. */
export interface ThemePublishApps {
  extensions: readonly StorefrontExtension[];
}

export const THEME_APP_SETTINGS_MISSING = "theme_app_settings_missing" satisfies StorefrontThemeSaveReason;

/**
 * A theme going live shows no app part without a setting its app requires:
 * no value and no default to fall back to (a featured product without its
 * product), read as the dashboard reads it. Hidden sections draw nothing.
 */
function assertThemeAppSettings(theme: StorefrontThemeDocument, apps: ThemePublishApps): void {
  const schemas = new Map<string, PluginSettingsSchema>();
  for (const extension of apps.extensions) {
    for (const [type, schema] of Object.entries(extension.sectionSettings)) schemas.set(`section:${extension.pluginId}/${type}`, schema);
    for (const skin of extension.skins) schemas.set(`skin:${extension.pluginId}/${skin.id}`, skin.settings);
    for (const component of extension.components) schemas.set(`product_block:${extension.pluginId}/${component.type}`, component.settings);
  }
  const missing = storefrontThemeAppReferences(theme).filter((reference) => {
    const schema = reference.hidden ? undefined : schemas.get(`${reference.kind === "section_skin" ? "skin" : reference.kind}:${reference.pluginId}/${reference.type}`);
    if (!schema) return false;
    let node: unknown = theme;
    for (const key of reference.path.replace(/\.app$/, ".values").split(".")) node = (node as Record<string, unknown> | undefined)?.[key];
    const values = typeof node === "object" && node !== null ? node as Record<string, unknown> : {};
    return schema.some((field) => {
      if (!field.required || field.type === "secret") return false;
      const value = Object.hasOwn(values, field.key) && values[field.key] !== undefined ? values[field.key] : (field as { default?: unknown }).default;
      return value === undefined || value === null || value === "" || (field.type === "multiselect" && Array.isArray(value) && value.length === 0);
    });
  });
  if (missing.length === 0) return;
  throw new AppError(
    400,
    THEME_APP_SETTINGS_MISSING,
    `${missing.length === 1 ? "An app part in this theme needs a setting" : `${missing.length} app parts in this theme need settings`} before it can go live. Open the theme editor and fix ${missing.length === 1 ? "it" : "them"}, or remove ${missing.length === 1 ? "it" : "them"}.`,
    { ...themeRefusalDetails(missing.map((reference) => ({ path: reference.path, message: "This app part needs a setting before it can go live.", reason: THEME_APP_SETTINGS_MISSING }))), paths: missing.map((reference) => reference.path) },
  );
}

function buildPublishedThemeRevisionGuard(db: Database, expectedRevision: number) {
  return buildBatchGuard(db, expectedRevision === 0
    ? sql`NOT EXISTS (SELECT 1 FROM ${themeSettings} WHERE ${themeSettings.id} = ${THEME_SETTINGS_ID})`
    : sql`EXISTS (
        SELECT 1 FROM ${themeSettings}
        WHERE ${themeSettings.id} = ${THEME_SETTINGS_ID} AND ${themeSettings.revision} = ${expectedRevision}
      )`, THEME_REVISION_CONFLICT_SENTINEL);
}

/** The draft is at this revision on this live revision; revision 0 means no draft row exists yet. */
function buildThemeDraftRevisionGuard(db: Database, expectedDraftRevision: number, basePublishedRevision: number) {
  return buildBatchGuard(db, expectedDraftRevision === 0
    ? sql`NOT EXISTS (SELECT 1 FROM ${themeSettingsDrafts} WHERE ${themeSettingsDrafts.id} = ${THEME_SETTINGS_ID})`
    : sql`EXISTS (
        SELECT 1 FROM ${themeSettingsDrafts}
        WHERE ${themeSettingsDrafts.id} = ${THEME_SETTINGS_ID}
          AND ${themeSettingsDrafts.revision} = ${expectedDraftRevision}
          AND ${themeSettingsDrafts.basePublishedRevision} = ${basePublishedRevision}
      )`, THEME_REVISION_CONFLICT_SENTINEL);
}

/** Writes the draft at the next revision (inserting revision 1 when there is none yet). */
function themeDraftWriteStatement(
  db: Database,
  serialized: string,
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null,
) {
  if (expectedDraftRevision === 0) {
    return db.insert(themeSettingsDrafts).values({
      id: THEME_SETTINGS_ID, theme: serialized, revision: 1, basePublishedRevision,
      updatedBy: actorId, createdAt: sql`unixepoch()`, updatedAt: sql`unixepoch()`,
    });
  }
  return db.update(themeSettingsDrafts).set({
    theme: serialized,
    revision: sql`${themeSettingsDrafts.revision} + 1`,
    basePublishedRevision,
    updatedBy: actorId,
    updatedAt: sql`unixepoch()`,
  }).where(and(eq(themeSettingsDrafts.id, THEME_SETTINGS_ID), eq(themeSettingsDrafts.revision, expectedDraftRevision)));
}

/**
 * Replaces the shared draft in one guarded batch: the live revision and the
 * draft revision the caller read must both still hold. Saving, restoring a
 * version and discarding all go through here; none of them touches the live
 * theme. Returns the new draft revision and its time.
 */
async function writeThemeDraft(
  db: Database,
  theme: StorefrontThemeDocument,
  expectedDraftRevision: number,
  expectedBasePublishedRevision: number,
  nextBasePublishedRevision: number,
  actorId: string | null,
  /** Keep the draft being replaced as a restore point (a restore, a discard or a template switch). */
  restorePoint?: { previous: StorefrontThemeDocument; reason: ThemeRestorePointReason; template?: string },
  /** More writes that commit with the draft or not at all (a template switch remembers the design it leaves). */
  also: Array<ReturnType<typeof rememberTemplateDesignStatements>[number] | ReturnType<typeof templateBaseStatements>[number]> = [],
  /** What the store already holds here: issues it already had are not this write's to fix (`checkStorefrontThemeSave`). */
  baseline?: StorefrontThemeDocument,
): Promise<{ theme: StorefrontThemeDocument; revision: number; updatedAt: Date }> {
  assertNonnegativeRevision(expectedDraftRevision, "draft");
  assertNonnegativeRevision(expectedBasePublishedRevision, "base published");
  const normalized = serializeThemeSettings(theme, baseline);
  await assertThemeReferences(db, normalized.theme);
  // A draft that was never saved has nothing to keep.
  const keep = [
    ...(restorePoint && expectedDraftRevision >= 1
      ? restorePointStatements(db, JSON.stringify(restorePoint.previous), expectedDraftRevision, restorePoint.reason, actorId, restorePoint.template ?? null)
      : []),
    ...also,
  ];
  let rows: Array<{ revision: number; updatedAt: Date }>;
  try {
    const fields = cardFieldsLive(db, normalized.theme);
    const results = await safeBatch(db, [
      ...fields,
      // The live theme stays the one this draft is made on until the batch commits.
      ...holdRows(db, themeSettings, THEME_SETTINGS_ID),
      buildPublishedThemeRevisionGuard(db, nextBasePublishedRevision),
      buildThemeDraftRevisionGuard(db, expectedDraftRevision, expectedBasePublishedRevision),
      ...keep,
      themeDraftWriteStatement(db, normalized.serialized, expectedDraftRevision, nextBasePublishedRevision, actorId) as never,
      selectThemeDraftRows(db),
    ]);
    rows = results[fields.length + 4 + keep.length] as Array<{ revision: number; updatedAt: Date }>;
  } catch (error) {
    if (isThemeRevisionConflict(error)) throw themeConflict();
    // Hidden or deleted since it was read: the read says which.
    if (isCardFieldGone(error)) await assertThemeBindings(db, normalized.theme);
    throw error;
  }
  const row = rows[0];
  if (!row || row.revision !== expectedDraftRevision + 1) throw themeConflict();
  return { theme: normalized.theme, revision: row.revision, updatedAt: row.updatedAt };
}

/** Saves the editor's whole document as the shared draft. */
export async function saveThemeDraft(
  db: Database,
  theme: StorefrontThemeDocument,
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
  /** The draft this replaces, when the caller already read it. */
  current?: StorefrontThemeDocument,
): Promise<ThemeDraftDocument> {
  // Only what this save changes is checked: what the draft already held is the merchant's to fix in their time.
  const baseline = current ?? await currentDraftTheme(db);
  const saved = await writeThemeDraft(db, theme, expectedDraftRevision, basePublishedRevision, basePublishedRevision, actorId, undefined, [], baseline ?? undefined);
  return { ...saved, basePublishedRevision };
}

/** The shared draft as stored (the live theme when no draft was saved), read leniently; null when neither reads. */
async function currentDraftTheme(db: Database): Promise<StorefrontThemeDocument | null> {
  const [draftRows, publishedRows] = await safeBatch(db, [selectThemeDraftRows(db), selectThemeSettingsRows(db)]);
  const draft = (draftRows as ThemeDraftRow[])[0];
  const published = (publishedRows as Array<{ colors: string }>)[0];
  return parseStoredStorefrontThemeDocument(draft?.theme ?? published?.colors ?? null);
}

/** The page an agent edits on its own: the homepage sections, or one landing page (null removes it). */
export type ThemePageEdit =
  | { page: "home"; value: StorefrontThemeDocument["pages"]["home"] }
  | { page: "landing"; slug: string; value: StorefrontLandingPage | null };

/** One page of the shared draft, with the same validation and revision authority as the editor. */
export async function saveThemePageDraft(
  db: Database,
  edit: ThemePageEdit,
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
): Promise<ThemeDraftDocument> {
  const workspace = await getThemeWorkspace(db);
  if (workspace.draft.revision !== expectedDraftRevision || workspace.draft.basePublishedRevision !== basePublishedRevision) {
    throw themeConflict();
  }
  const theme = structuredClone(workspace.draft.theme);
  if (edit.page === "home") theme.pages.home = edit.value;
  else if (edit.value === null) delete theme.pages.landing[edit.slug];
  else theme.pages.landing[edit.slug] = edit.value;
  return saveThemeDraft(db, theme, expectedDraftRevision, basePublishedRevision, actorId, workspace.draft.theme);
}

/**
 * A few values of the shared draft set by JSON Pointer (a colour, the top bar's
 * words), with the same revision authority and validation as a whole-document save.
 */
export async function patchThemeDraft(
  db: Database,
  ops: readonly ThemeSetOp[],
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
): Promise<ThemeDraftDocument> {
  const workspace = await getThemeWorkspace(db);
  if (workspace.draft.revision !== expectedDraftRevision || workspace.draft.basePublishedRevision !== basePublishedRevision) {
    throw themeConflict();
  }
  const theme = applyThemeSetOps(structuredClone(workspace.draft.theme), ops);
  return saveThemeDraft(db, theme, expectedDraftRevision, basePublishedRevision, actorId, workspace.draft.theme);
}

/** Puts a published version in the draft (never live), on the current live revision. */
export async function restoreThemeVersion(
  db: Database,
  sourceRevision: number,
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
  options: {
    /** Restore it anyway, leaving out the images deleted from Files since it was published. */
    withoutMissingImages?: boolean;
  } = {},
): Promise<ThemeStatus> {
  const version = await getThemeVersion(db, sourceRevision);
  const workspace = await getThemeWorkspace(db);
  if (workspace.published.revision !== basePublishedRevision) throw themeConflict();
  // A version may name images deleted from Files since: say so (with how many)
  // rather than fail on the first one, and restore without them when asked.
  const missing = await readMissingThemeImages(db, version.theme);
  if (missing.size > 0 && !options.withoutMissingImages) {
    throw new AppError(400, THEME_VERSION_IMAGES_MISSING, `This version uses ${missing.size === 1 ? "an image" : `${missing.size} images`} no longer in Files. Restore it without ${missing.size === 1 ? "it" : "them"}, or add ${missing.size === 1 ? "it" : "them"} back to Files first.`, { missingImages: missing.size });
  }
  const theme = storefrontThemeWithoutMedia(version.theme, missing);
  // A published version the store holds, written back: what it already held is not refused.
  const saved = await writeThemeDraft(db, theme, expectedDraftRevision, workspace.draft.basePublishedRevision, basePublishedRevision, actorId, {
    previous: workspace.draft.theme,
    reason: "restore",
  }, [], version.theme);
  return {
    ...themeStatus(workspace),
    draft: { revision: saved.revision, basePublishedRevision, updatedAt: saved.updatedAt },
    draftDiffersFromLive: compareThemeDocuments(workspace.published.theme, saved.theme).length > 0,
  };
}

/** Throws the draft's changes away: the draft becomes the live document again, at a new revision. */
export async function discardThemeDraft(
  db: Database,
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
): Promise<ThemeStatus> {
  const workspace = await getThemeWorkspace(db);
  if (workspace.published.revision !== basePublishedRevision) throw themeConflict();
  // The live theme written back as the draft: nothing changes, so nothing it already held is refused.
  const saved = await writeThemeDraft(db, workspace.published.theme, expectedDraftRevision, workspace.draft.basePublishedRevision, basePublishedRevision, actorId, {
    previous: workspace.draft.theme,
    reason: "discard",
  }, [], workspace.published.theme);
  return {
    ...themeStatus(workspace),
    draft: { revision: saved.revision, basePublishedRevision, updatedAt: saved.updatedAt },
    draftDiffersFromLive: false,
  };
}

function publishedThemeWriteStatement(db: Database, serialized: string, expectedRevision: number, revision: number) {
  if (expectedRevision === 0) {
    return db.insert(themeSettings).values({
      id: THEME_SETTINGS_ID, colors: serialized, revision, createdAt: sql`unixepoch()`, updatedAt: sql`unixepoch()`,
    });
  }
  return db.update(themeSettings)
    .set({ colors: serialized, revision, updatedAt: sql`unixepoch()` })
    .where(and(eq(themeSettings.id, THEME_SETTINGS_ID), eq(themeSettings.revision, expectedRevision)));
}

/**
 * Publishes the exact saved draft revision. One batch writes the live row,
 * its version row (with what changed since the previous live document and
 * the merchant's note), prunes history to THEME_VERSION_HISTORY_LIMIT and
 * moves the draft onto the new live revision, so the draft is always based
 * on what is live and nothing is half-published. A live look without a
 * version row is kept as one first (source `migration`): the look a store
 * starts with, before its first publish, becomes version 1. A part of an app
 * that is off, or that no longer has it, goes live as it is: the storefront
 * shows nothing there and the dashboard lists it (app-references.ts).
 */
export async function publishThemeDraft(
  db: Database,
  expectedPublishedRevision: number,
  expectedDraftRevision: number,
  actorId: string | null = null,
  note: string | null = null,
  apps: ThemePublishApps = { extensions: [] },
): Promise<ThemeStatus> {
  assertNonnegativeRevision(expectedPublishedRevision, "published");
  if (!Number.isInteger(expectedDraftRevision) || expectedDraftRevision < 1) {
    throw new ValidationError("Save the storefront style draft before publishing it.");
  }
  const trimmedNote = note?.trim() || null;
  if (trimmedNote && trimmedNote.length > THEME_PUBLISH_NOTE_MAX) {
    throw new ValidationError(`A publication note must be at most ${THEME_PUBLISH_NOTE_MAX} characters.`);
  }
  const workspace = await getThemeWorkspace(db);
  if (workspace.published.revision !== expectedPublishedRevision || workspace.draft.revision !== expectedDraftRevision
    || workspace.draft.basePublishedRevision !== expectedPublishedRevision) {
    throw themeConflict();
  }
  if (workspace.draft.unreadable) throw new ServiceUnavailableError("The storefront style draft is unreadable. Save the draft again before publishing.");
  // Publishing changes the live theme from what is live to the draft: what the live theme already held is not refused.
  const normalized = serializeThemeSettings(workspace.draft.theme, workspace.published.theme);
  await assertThemeReferences(db, normalized.theme);
  assertThemeAppSettings(normalized.theme, apps);
  const changes = compareThemeDocuments(workspace.published.theme, normalized.theme);
  const meta: ThemeVersionMeta = {
    changes: changes.slice(0, THEME_VERSION_CHANGES_MAX),
    moreChanges: Math.max(0, changes.length - THEME_VERSION_CHANGES_MAX),
    note: trimmedNote,
  };
  const versionId = `themev_${nanoid()}`;
  // The look being replaced always stays restorable, also the one nothing published.
  const outgoing = workspace.published.unreadable || (expectedPublishedRevision > 0 && workspace.lastPublished?.revision === expectedPublishedRevision)
    ? null
    : Math.max(1, expectedPublishedRevision);
  const publishedRevision = (outgoing ?? expectedPublishedRevision) + 1;
  let latestRows: ThemeVersionSummaryRow[];
  let draftRows: Array<{ updatedAt: Date }>;
  try {
    const results = await safeBatch(db, [
      ...cardFieldsLive(db, normalized.theme),
      buildPublishedThemeRevisionGuard(db, expectedPublishedRevision),
      buildThemeDraftRevisionGuard(db, expectedDraftRevision, expectedPublishedRevision),
      publishedThemeWriteStatement(db, normalized.serialized, expectedPublishedRevision, publishedRevision) as never,
      ...(outgoing === null ? [] : [db.insert(themeSettingsVersions).values({
        id: `themev_${nanoid()}`,
        publishedRevision: outgoing,
        theme: JSON.stringify({ meta: { changes: [], moreChanges: 0, note: null } satisfies ThemeVersionMeta, theme: workspace.published.theme }),
        source: "migration",
        sourceRevision: null,
        publishedBy: null,
        createdAt: sql`unixepoch()`,
      })]),
      db.insert(themeSettingsVersions).values({
        id: versionId,
        publishedRevision,
        theme: JSON.stringify({ meta, theme: normalized.theme }),
        source: "publish",
        sourceRevision: null,
        publishedBy: actorId,
        createdAt: sql`unixepoch()`,
      }),
      db.delete(themeSettingsVersions).where(sql`${themeSettingsVersions.publishedRevision} NOT IN (
        SELECT ${themeSettingsVersions.publishedRevision} FROM ${themeSettingsVersions}
        ORDER BY ${themeSettingsVersions.publishedRevision} DESC
        LIMIT ${sql.raw(String(THEME_VERSION_HISTORY_LIMIT))}
      )`),
      themeDraftWriteStatement(db, normalized.serialized, expectedDraftRevision, publishedRevision, actorId) as never,
      selectThemeVersionSummaries(db).where(eq(themeSettingsVersions.id, versionId)).limit(1),
      selectThemeDraftRows(db),
    ]);
    [latestRows, draftRows] = results.slice(-2) as [ThemeVersionSummaryRow[], Array<{ updatedAt: Date }>];
  } catch (error) {
    if (isThemeRevisionConflict(error)) throw themeConflict();
    if (isCardFieldGone(error)) await assertThemeBindings(db, normalized.theme);
    throw error;
  }
  const latest = latestRows[0]!;
  return {
    published: { revision: publishedRevision },
    draft: { revision: expectedDraftRevision + 1, basePublishedRevision: publishedRevision, updatedAt: draftRows[0]?.updatedAt ?? null },
    draftDiffersFromLive: false,
    lastPublished: { revision: publishedRevision, publishedBy: actorId, publishedByName: latest.publishedByName ?? null, createdAt: latest.createdAt },
  };
}

/** Published versions, newest first, without their documents; `beforeRevision` pages back. */
export async function listThemeVersions(
  db: Database,
  options: { limit?: number; beforeRevision?: number } = {},
): Promise<ThemeVersionSummary[]> {
  const limit = Math.min(THEME_VERSION_PAGE_LIMIT, Math.max(1, Math.trunc(options.limit ?? THEME_VERSION_PAGE_LIMIT)));
  const rows = await selectThemeVersionSummaries(db)
    .where(options.beforeRevision === undefined ? undefined : lt(themeSettingsVersions.publishedRevision, options.beforeRevision))
    .orderBy(desc(themeSettingsVersions.publishedRevision))
    .limit(limit);
  return (rows as ThemeVersionSummaryRow[]).map(themeVersionSummary);
}

/** One published version with its document. */
export async function getThemeVersion(db: Database, revision: number): Promise<ThemeVersionDocument> {
  if (!Number.isInteger(revision) || revision < 1) throw new ValidationError("Choose a published storefront style version.");
  const [summaryRows, documentRows] = await safeBatch(db, [
    selectThemeVersionSummaries(db).where(eq(themeSettingsVersions.publishedRevision, revision)).limit(1),
    db.select({ theme: themeSettingsVersions.theme }).from(themeSettingsVersions)
      .where(eq(themeSettingsVersions.publishedRevision, revision)).limit(1),
  ]);
  const summary = (summaryRows as ThemeVersionSummaryRow[])[0];
  const document = (documentRows as Array<{ theme: string }>)[0];
  if (!summary || !document) throw new NotFoundError("That storefront style version is no longer kept.");
  const [theme] = await withoutGoneSkins(db, [parseVersionRow(document.theme).theme]);
  return { ...themeVersionSummary(summary), theme: theme! };
}

// ─── Restore points ──────────────────────────────────────────────────────────
//
// A restore (of a version or of another restore point) and a discard replace
// the shared draft; the batch that does it first keeps the draft it replaces
// as a restore point. Publishing keeps its own versions. Restoring a point
// puts it in the draft, never live.

/** Restore points kept, newest first (pruned in the batch that writes one). */
export const THEME_RESTORE_POINT_LIMIT = 10;
/**
 * What replaced the draft a point keeps: a restore, a discard, an app
 * applying its template (`app`) or the merchant switching templates (`template`).
 */
export type ThemeRestorePointReason = "restore" | "discard" | "app" | "template";

export interface ThemeRestorePointSummary {
  id: string;
  reason: ThemeRestorePointReason;
  /** The template a switch went to (`template`, `app`); null otherwise. */
  template: string | null;
  draftRevision: number;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: Date;
}

export interface ThemeRestorePointDocument extends ThemeRestorePointSummary {
  theme: StorefrontThemeDocument;
}

function restorePointStatements(db: Database, serialized: string, draftRevision: number, reason: ThemeRestorePointReason, actorId: string | null, template: string | null) {
  return [
    db.insert(themeRestorePoints).values({
      id: `themerp_${nanoid()}`,
      theme: serialized,
      draftRevision,
      reason,
      template,
      createdBy: actorId,
      createdAt: sql`unixepoch()`,
    }),
    // The newest points stay: the one just written is among them.
    db.delete(themeRestorePoints).where(sql`${themeRestorePoints.id} NOT IN (
      SELECT ${themeRestorePoints.id} FROM ${themeRestorePoints}
      ORDER BY ${themeRestorePoints.createdAt} DESC, ${themeRestorePoints.id} DESC
      LIMIT ${sql.raw(String(THEME_RESTORE_POINT_LIMIT))}
    )`),
  ];
}

function selectRestorePointSummaries(db: Database) {
  return db.select({
    id: themeRestorePoints.id,
    reason: themeRestorePoints.reason,
    template: themeRestorePoints.template,
    draftRevision: themeRestorePoints.draftRevision,
    createdBy: themeRestorePoints.createdBy,
    createdByName: user.name,
    createdAt: themeRestorePoints.createdAt,
  }).from(themeRestorePoints).leftJoin(user, eq(user.id, themeRestorePoints.createdBy));
}

/** The restore points, newest first, without their documents. */
export async function listThemeRestorePoints(db: Database): Promise<ThemeRestorePointSummary[]> {
  const rows = await selectRestorePointSummaries(db)
    .orderBy(desc(themeRestorePoints.createdAt), desc(themeRestorePoints.id))
    .limit(THEME_RESTORE_POINT_LIMIT);
  return (rows as ThemeRestorePointSummary[]).map((row) => ({ ...row, createdByName: row.createdByName ?? null }));
}

/**
 * What takes back the draft's last change in one press: the restore point of
 * the draft just before it; null when the last change kept none (an edit, a publish).
 */
export async function readThemeUndo(db: Database, draftRevision: number): Promise<{ id: string } | null> {
  const [point] = await db.select({ id: themeRestorePoints.id }).from(themeRestorePoints)
    .where(eq(themeRestorePoints.draftRevision, draftRevision - 1))
    .orderBy(desc(themeRestorePoints.createdAt), desc(themeRestorePoints.id)).limit(1);
  return point ?? null;
}

/** One restore point with its document. */
export async function getThemeRestorePoint(db: Database, id: string): Promise<ThemeRestorePointDocument> {
  if (!/^themerp_[A-Za-z0-9_-]{4,32}$/.test(id)) throw new ValidationError("Choose a restore point.");
  const [summaryRows, documentRows] = await safeBatch(db, [
    selectRestorePointSummaries(db).where(eq(themeRestorePoints.id, id)).limit(1),
    db.select({ theme: themeRestorePoints.theme }).from(themeRestorePoints).where(eq(themeRestorePoints.id, id)).limit(1),
  ]);
  const summary = (summaryRows as ThemeRestorePointSummary[])[0];
  const document = (documentRows as Array<{ theme: string }>)[0];
  if (!summary || !document) throw new NotFoundError("That restore point is no longer kept.");
  const [theme] = await withoutGoneSkins(db, [parseAuthoritativeThemeSettings(document.theme)]);
  return { ...summary, createdByName: summary.createdByName ?? null, theme: theme! };
}

/** Puts a restore point in the draft (never live); the draft it replaces becomes a restore point too. */
export async function restoreThemeRestorePoint(
  db: Database,
  id: string,
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
  options: { withoutMissingImages?: boolean } = {},
): Promise<ThemeStatus> {
  const point = await getThemeRestorePoint(db, id);
  const workspace = await getThemeWorkspace(db);
  if (workspace.published.revision !== basePublishedRevision) throw themeConflict();
  const missing = await readMissingThemeImages(db, point.theme);
  if (missing.size > 0 && !options.withoutMissingImages) {
    throw new AppError(400, THEME_VERSION_IMAGES_MISSING, `This restore point uses ${missing.size === 1 ? "an image" : `${missing.size} images`} no longer in Files. Restore it without ${missing.size === 1 ? "it" : "them"}, or add ${missing.size === 1 ? "it" : "them"} back to Files first.`, { missingImages: missing.size });
  }
  const theme = storefrontThemeWithoutMedia(point.theme, missing);
  // A restore point the store holds, written back: what it already held is not refused.
  const saved = await writeThemeDraft(db, theme, expectedDraftRevision, workspace.draft.basePublishedRevision, basePublishedRevision, actorId, {
    previous: workspace.draft.theme,
    reason: "restore",
  }, [], point.theme);
  return {
    ...themeStatus(workspace),
    draft: { revision: saved.revision, basePublishedRevision, updatedAt: saved.updatedAt },
    draftDiffersFromLive: compareThemeDocuments(workspace.published.theme, saved.theme).length > 0,
  };
}

// ─── Template switches ───────────────────────────────────────────────────────
//
// Choosing another template (built-in or an app's) replaces the shared draft
// in one batch that also keeps the draft it replaces as a restore point
// (`template`, or `app` when an app applies its own) and remembers it as the
// design of the template it leaves, so switching back brings that design
// back (`switchStorefrontTemplate`). Nothing here touches the live theme.

/** Templates whose last design a store keeps, newest first (pruned in the batch that writes one). */
export const THEME_TEMPLATE_DESIGN_LIMIT = 16;

/** A template whose last design the store keeps (without the design). */
export interface ThemeTemplateDesignSummary {
  template: string;
  /** The start it was made from: another start of the same template is a new design (`switchStorefrontTemplate`). */
  start: string | null;
  updatedAt: Date;
}

function rememberTemplateDesignStatements(db: Database, template: string, theme: StorefrontThemeDocument, actorId: string | null) {
  return [
    db.insert(themeTemplateDesigns).values({
      template,
      theme: JSON.stringify(theme),
      updatedBy: actorId,
      updatedAt: sql`unixepoch()`,
    }).onConflictDoUpdate({
      target: themeTemplateDesigns.template,
      set: { theme: JSON.stringify(theme), updatedBy: actorId, updatedAt: sql`unixepoch()` },
    }),
    // The newest designs stay, and always the one just written.
    db.delete(themeTemplateDesigns).where(sql`${themeTemplateDesigns.template} <> ${template} AND ${themeTemplateDesigns.template} NOT IN (
      SELECT ${themeTemplateDesigns.template} FROM ${themeTemplateDesigns}
      ORDER BY ${themeTemplateDesigns.updatedAt} DESC, ${themeTemplateDesigns.template} DESC
      LIMIT ${sql.raw(String(THEME_TEMPLATE_DESIGN_LIMIT - 1))}
    )`),
  ];
}

/** The templates whose last design the store keeps, newest first. */
export async function listThemeTemplateDesigns(db: Database): Promise<ThemeTemplateDesignSummary[]> {
  const rows = await db.select({
    template: themeTemplateDesigns.template,
    start: sql<string | null>`json_extract(${themeTemplateDesigns.theme}, '$.start')`,
    updatedAt: themeTemplateDesigns.updatedAt,
  })
    .from(themeTemplateDesigns)
    .orderBy(desc(themeTemplateDesigns.updatedAt), desc(themeTemplateDesigns.template))
    .limit(THEME_TEMPLATE_DESIGN_LIMIT);
  return rows as ThemeTemplateDesignSummary[];
}

/** A template's last design in this store; null when there is none or this build cannot read it. */
export async function readThemeTemplateDesign(db: Database, template: string): Promise<StorefrontThemeDocument | null> {
  const [row] = await db.select({ theme: themeTemplateDesigns.theme }).from(themeTemplateDesigns)
    .where(eq(themeTemplateDesigns.template, template)).limit(1);
  const design = row ? parseStoredStorefrontThemeDocument(row.theme) : null;
  return design && (await withoutGoneSkins(db, [design]))[0]!;
}

/**
 * Switches the shared draft to another template (`switchStorefrontTemplate`):
 * the homepage as `home` names it (left out: `storefrontSwitchHomes`
 * decides), be it the template's remembered design, the merchant's own
 * homepage in the new look, or the template's with his content carried in.
 * One guarded batch writes the draft, keeps the draft it replaces as a restore
 * point (`reason`, naming the template it went to) and remembers that draft as
 * the design of the template it leaves, unless he made nothing of it. A
 * remembered design's images deleted from Files since are left out. `fromTheme` gives an app template's theme
 * (null when the app no longer offers it). Never touches the live theme.
 */
export async function switchThemeTemplate(
  db: Database,
  choice: StorefrontTemplateChoice,
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
  options: {
    reason?: Extract<ThemeRestorePointReason, "template" | "app">;
    home?: StorefrontSwitchHome;
    fromTheme?: (template: string) => Promise<StorefrontAppTemplateTheme | null>;
    /** An app template's declaration as its release ships it: kept as the base the draft stands on when the switch applies it (a remembered design stands on its own). */
    declaration?: ThemeTemplateDeclaration;
    /** How the store's logo is drawn, as the dashboard read it from the file: the header takes a tone it is seen on. */
    logo?: StorefrontLogoDrawing;
  } = {},
): Promise<ThemeDraftDocument & { plan: StorefrontTemplateSwitchPlan }> {
  const workspace = await getThemeWorkspace(db);
  if (workspace.published.revision !== basePublishedRevision || workspace.draft.revision !== expectedDraftRevision
    || workspace.draft.basePublishedRevision !== basePublishedRevision) {
    throw themeConflict();
  }
  const current = workspace.draft.theme;
  const from = storefrontThemeTemplateKey(current);
  const leaving = from !== choice.key;
  const [remembered, fromTheme] = await Promise.all([
    leaving ? readThemeTemplateDesign(db, choice.key) : null,
    options.fromTheme && from.includes("/") ? options.fromTheme(from) : undefined,
  ]);
  if (options.home === "remembered" && !remembered) throw new ValidationError("The design you had on that theme is no longer kept. Choose another homepage.", { field: "home" });
  const declared = choice.kind === "app" && options.declaration ? { ...choice, release: storefrontTemplateReleaseOf(options.declaration) } : choice;
  // An app that applies its template brings its homepage, unless the merchant had a design of his own on it.
  const home = options.home ?? (options.reason === "app" ? remembered ? "remembered" : "new" : undefined);
  const switched = switchStorefrontTemplate(current, declared, { home, remembered, fromTheme, logo: options.logo });
  const theme = storefrontThemeWithoutMedia(switched.theme, await readMissingThemeImages(db, switched.theme));
  const saved = await writeThemeDraft(db, theme, expectedDraftRevision, basePublishedRevision, basePublishedRevision, actorId, {
    previous: current,
    reason: options.reason ?? "template",
    template: choice.key,
  }, [
    // A theme he only tried has nothing to come back to, and never takes the place of a design he made there.
    ...(leaving && !storefrontThemeAsShipped(current, fromTheme) ? rememberTemplateDesignStatements(db, from, current, actorId) : []),
    // Applied (not a remembered design back): its next release merges against this one.
    ...(options.declaration && switched.plan.home !== "remembered" ? templateBaseStatements(db, choice.key, options.declaration, "apply") : []),
  ], current);
  return { ...saved, basePublishedRevision, plan: switched.plan };
}

// ─── Template updates ────────────────────────────────────────────────────────
//
// An app's new release reaches a store already on one of its templates as a
// proposal (`planStorefrontTemplateUpdate`): the release the draft stands on
// (its base, `theme_template_releases`), the same template in the installed
// release and the store's draft. Nothing reaches the live theme: the merchant
// takes the update into the draft (the draft it replaces kept as a restore
// point), previews and publishes. The document he gets names the installed
// release (`apps.templateRelease`), so the update is not proposed again, and
// is again the moment he undoes or discards it.

/** Releases of one template kept, newest first: every document of a store stands on one of them, but the oldest versions of its history. */
const THEME_TEMPLATE_RELEASES_KEPT = 8;

/** An app template as one release declares it (handles unresolved, at the document version it was written for). */
export interface ThemeTemplateDeclaration {
  pluginId: string;
  appVersion: string;
  themeVersion: number;
  theme: unknown;
}

/** A template's base: the release a document stands on, applied or updated to, or assumed (`update`). */
export interface ThemeTemplateBase extends ThemeTemplateDeclaration {
  template: string;
  release: string;
  source: "apply" | "review" | "update";
  recordedAt: Date;
}

function templateBaseStatements(db: Database, template: string, declaration: ThemeTemplateDeclaration, source: "apply" | "review") {
  const release = storefrontTemplateReleaseOf(declaration);
  const values = {
    pluginId: declaration.pluginId,
    appVersion: declaration.appVersion,
    themeVersion: declaration.themeVersion,
    theme: JSON.stringify(declaration.theme ?? {}),
    source,
    recordedAt: sql`unixepoch()`,
  };
  return [
    db.insert(themeTemplateReleases).values({ template, release, ...values }).onConflictDoUpdate({ target: [themeTemplateReleases.template, themeTemplateReleases.release], set: values }),
    db.delete(themeTemplateReleases).where(sql`${themeTemplateReleases.template} = ${template} AND ${themeTemplateReleases.release} <> ${release} AND ${themeTemplateReleases.release} NOT IN (
      SELECT ${themeTemplateReleases.release} FROM ${themeTemplateReleases}
      WHERE ${themeTemplateReleases.template} = ${template}
      ORDER BY ${themeTemplateReleases.recordedAt} DESC, ${themeTemplateReleases.release} DESC
      LIMIT ${sql.raw(String(THEME_TEMPLATE_RELEASES_KEPT))}
    )`),
  ];
}

/** The release a document stands on (`release`: the one it names; null: it names none, and stands on the newest kept); null when the store does not keep it. */
export async function readThemeTemplateBase(db: Database, template: string, release: string | null): Promise<ThemeTemplateBase | null> {
  const [row] = await db.select().from(themeTemplateReleases)
    .where(and(eq(themeTemplateReleases.template, template), release === null ? undefined : eq(themeTemplateReleases.release, release)))
    .orderBy(desc(themeTemplateReleases.recordedAt), desc(themeTemplateReleases.release)).limit(1);
  if (!row) return null;
  let theme: unknown;
  try {
    theme = JSON.parse(row.theme);
  } catch {
    return null;
  }
  return { ...row, theme };
}

/** What a template update is computed from, each template read against this store (handles resolved, card fields it lacks left out). */
export interface ThemeTemplateUpdateSources {
  key: string;
  /** The base read against this store; null: not known (the merchant compares with the installed release instead). */
  base: StorefrontAppTemplateTheme | null;
  theirs: StorefrontAppTemplateTheme;
  /** THEIRS's sections left out for a handle this store lacks. */
  unresolved: readonly string[];
  /** The settings the installed release declares for its parts, and the store's languages: what a value left out shows. */
  settings: StorefrontTemplateUpdateInput["settings"];
  languages: StorefrontTemplateUpdateInput["languages"];
  /** Which designs the installed release no longer has. */
  gone: StorefrontSkinGone;
  /** The installed release's declaration: what the draft stands on once the update is taken. */
  declaration: ThemeTemplateDeclaration;
}

export interface ThemeTemplateUpdateProposal {
  items: StorefrontTemplateUpdateItem[];
  improvements: number;
  conflicts: number;
  /** What the merchant reviewed: an apply sends it back, and a proposal that changed since is refused. */
  digest: string;
  /** Improvements the update does without here, since the draft would not save with them. */
  leftOut: StorefrontTemplateUpdateLeftOut[];
  draft: { revision: number; basePublishedRevision: number };
}

function updateInput(theme: StorefrontThemeDocument, sources: ThemeTemplateUpdateSources): StorefrontTemplateUpdateInput {
  const { key, base, theirs, unresolved, settings, languages, gone, declaration } = sources;
  return { mine: theme, key, base, theirs, unresolved, settings, languages, gone, release: storefrontTemplateReleaseOf(declaration) };
}

/** The update the installed release brings to the draft (none while the draft is on another template). */
export async function proposeThemeTemplateUpdate(db: Database, sources: ThemeTemplateUpdateSources): Promise<ThemeTemplateUpdateProposal> {
  const workspace = await getThemeWorkspace(db);
  const input = updateInput(workspace.draft.theme, sources);
  const items = storefrontThemeTemplateKey(input.mine) === sources.key ? planStorefrontTemplateUpdate(input) : [];
  return {
    items,
    ...storefrontTemplateUpdateCounts(items),
    digest: storefrontTemplateUpdateDigest(items),
    leftOut: items.length === 0 ? [] : takeStorefrontTemplateUpdate(input, storefrontTemplateUpdateDefaults(items)).leftOut,
    draft: { revision: workspace.draft.revision, basePublishedRevision: workspace.draft.basePublishedRevision },
  };
}

/**
 * Takes the items in `take` into the draft (never live): nothing the merchant
 * was not shown is taken, and every item not taken stays theirs. An item the
 * draft would not save with is left out and named (`leftOut`), never the whole
 * choice refused (`takeStorefrontTemplateUpdate`). One guarded batch keeps the
 * draft it replaces as a restore point (reason `app`, naming the template) and
 * keeps the installed release, which the new draft stands on, as a base.
 * `digest` must be the proposal's the merchant reviewed: one that changed since
 * (a new release, an edited draft) is a conflict. `dryRun` writes nothing and
 * answers what would be left out.
 */
export async function applyThemeTemplateUpdate(
  db: Database,
  sources: ThemeTemplateUpdateSources,
  choice: { digest: string; take: readonly string[]; dryRun?: boolean },
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
): Promise<ThemeDraftDocument & { taken: number; leftOut: StorefrontTemplateUpdateLeftOut[] }> {
  const workspace = await getThemeWorkspace(db);
  if (workspace.published.revision !== basePublishedRevision || workspace.draft.revision !== expectedDraftRevision
    || workspace.draft.basePublishedRevision !== basePublishedRevision) {
    throw themeConflict();
  }
  const mine = workspace.draft.theme;
  if (storefrontThemeTemplateKey(mine) !== sources.key) throw themeConflict("The theme draft is no longer on this template. Reload and review the update again.");
  const input = updateInput(mine, sources);
  const items = planStorefrontTemplateUpdate(input);
  if (storefrontTemplateUpdateDigest(items) !== choice.digest) throw themeConflict("The theme update changed since it was shown. Review it again.");
  const known = new Set(items.map((item) => item.id));
  if (choice.take.some((id) => !known.has(id))) throw new ValidationError("Choose changes the theme update lists.", { field: "take" });
  const { theme: merged, taken, leftOut } = takeStorefrontTemplateUpdate(input, new Set(choice.take));
  // With nothing left of the choice the draft still stands on the installed release: it is not offered what does not fit again.
  if (choice.dryRun) return { ...workspace.draft, taken: taken.size, leftOut };
  const theme = storefrontThemeWithoutMedia(merged, await readMissingThemeImages(db, merged));
  const saved = await writeThemeDraft(db, theme, expectedDraftRevision, basePublishedRevision, basePublishedRevision, actorId, {
    previous: mine,
    reason: "app",
    template: sources.key,
  }, templateBaseStatements(db, sources.key, sources.declaration, "review"), mine);
  return { ...saved, basePublishedRevision, taken: taken.size, leftOut };
}

// ─── Drafted sections (agents and AI providers) ────────────────────────────

/** Most sections one drafting call adds. */
export const THEME_DRAFT_SECTIONS_MAX = 8;

/** Where drafted sections go: a page's sections, or a template's before or after its fixed part. */
export type ThemeDraftSectionsScope =
  | { kind: "home" }
  | { kind: "landing"; slug: string }
  /** Around the fixed part of a kind's default layout, or of the named one. */
  | { kind: "template"; template: StorefrontPageTemplate; region: "before" | "after"; layout?: string };

/**
 * Drafted sections as they may enter a document: each validated against the
 * section registry (an invalid one is left out, never repaired), ids made
 * unique on the page, and marked as an AI draft until someone opens it in
 * the editor. App sections are left out: only an app knows its settings.
 */
export function acceptDraftedSections(
  candidates: readonly unknown[],
  taken: readonly { id: string }[],
): { sections: StorefrontSection[]; rejected: number } {
  const sections: StorefrontSection[] = [];
  let rejected = 0;
  for (const candidate of candidates.slice(0, THEME_DRAFT_SECTIONS_MAX)) {
    const shaped = candidate && typeof candidate === "object" && !Array.isArray(candidate)
      ? { id: "draft", version: 1, ...(candidate as Record<string, unknown>), aiDraft: true }
      : null;
    const parsed = shaped ? storefrontSectionSchema.safeParse(shaped) : null;
    if (!parsed?.success || parsed.data.type === "app") {
      rejected += 1;
      continue;
    }
    const id = storefrontNextSectionId(parsed.data.type, [...taken, ...sections]);
    sections.push({ ...parsed.data, id } as StorefrontSection);
  }
  rejected += Math.max(0, candidates.length - THEME_DRAFT_SECTIONS_MAX);
  return { sections, rejected };
}

/** The document with sections inserted at a scope (after `afterId`, or at the end of the region). */
export function themeWithDraftedSections(
  theme: StorefrontThemeDocument,
  scope: ThemeDraftSectionsScope,
  sections: readonly StorefrontSection[],
  afterId: string | null = null,
): StorefrontThemeDocument {
  const insert = (list: readonly StorefrontSection[], start = 0, end = list.length) => {
    const index = afterId ? list.findIndex((each) => each.id === afterId) : -1;
    const at = index >= start && index < end ? index + 1 : end;
    return [...list.slice(0, at), ...sections, ...list.slice(at)];
  };
  switch (scope.kind) {
    case "home":
      return { ...theme, pages: { ...theme.pages, home: insert(theme.pages.home) } };
    case "landing": {
      const page = theme.pages.landing[scope.slug];
      if (!page) throw new NotFoundError("That landing page is not in the draft.");
      return { ...theme, pages: { ...theme.pages, landing: { ...theme.pages.landing, [scope.slug]: { ...page, sections: insert(page.sections) } } } };
    }
    case "template": {
      if (scope.layout) {
        const drawn = themeWithDraftedSections(layoutView(theme, scope), { ...scope, layout: undefined }, sections, afterId);
        return storefrontThemeFromLayoutView(theme, scope.template, scope.layout, drawn);
      }
      const template = theme.pages.templates[scope.template];
      const before = scope.region === "before";
      const next = before ? insert(template.sections, 0, template.main) : insert(template.sections, template.main);
      return {
        ...theme,
        pages: {
          ...theme.pages,
          templates: { ...theme.pages.templates, [scope.template]: { sections: next, main: before ? template.main + sections.length : template.main } },
        },
      };
    }
  }
}

/** The document as the pages of a scope's named layout see it. */
function layoutView(theme: StorefrontThemeDocument, scope: Extract<ThemeDraftSectionsScope, { kind: "template" }>): StorefrontThemeDocument {
  if (!scope.layout) return theme;
  if (!storefrontLayoutOf(theme, scope.template, scope.layout)) throw new NotFoundError("That layout is not in the draft.");
  return storefrontThemeWithLayout(theme, scope.template, scope.layout);
}

/** The sections of a scope's page (ids are unique per page). */
function scopeSections(theme: StorefrontThemeDocument, scope: ThemeDraftSectionsScope): readonly StorefrontSection[] {
  if (scope.kind === "home") return theme.pages.home;
  if (scope.kind === "landing") return theme.pages.landing[scope.slug]?.sections ?? [];
  return layoutView(theme, scope).pages.templates[scope.template].sections;
}

/**
 * Adds drafted sections to the shared draft (an agent's draft operation):
 * validated, marked as AI drafts, saved with the same revision authority as
 * the editor. Nothing goes live until someone publishes.
 */
export async function draftThemeSections(
  db: Database,
  input: { scope: ThemeDraftSectionsScope; sections: readonly unknown[]; afterId?: string | null },
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
): Promise<ThemeDraftDocument & { added: string[]; rejected: number }> {
  const workspace = await getThemeWorkspace(db);
  if (workspace.draft.revision !== expectedDraftRevision || workspace.draft.basePublishedRevision !== basePublishedRevision) {
    throw themeConflict();
  }
  const accepted = acceptDraftedSections(input.sections, scopeSections(workspace.draft.theme, input.scope));
  if (accepted.sections.length === 0) {
    throw new ValidationError("None of the drafted sections is a valid section of this theme.", undefined);
  }
  const theme = themeWithDraftedSections(workspace.draft.theme, input.scope, accepted.sections, input.afterId ?? null);
  const saved = await saveThemeDraft(db, theme, expectedDraftRevision, basePublishedRevision, actorId);
  return { ...saved, added: accepted.sections.map((section) => section.id), rejected: accepted.rejected };
}

const THEME_PREVIEW_CONTINUATION_TTL_MS = 5 * 60 * 1000;
const THEME_PREVIEW_SESSION_TTL_MS = 30 * 60 * 1000;
const THEME_PREVIEW_CONTINUATION_CONSUME_SENTINEL = "theme_preview_continuation_consume_conflict";

/**
 * Preview bearers are `tpc_`/`tpv_` plus 48 characters: `D` and 47 random
 * ones for the shared draft, or `V`, the version's revision (10 base-36
 * digits), `_` and 36 random ones for a published version. Only the SHA-256
 * of the whole bearer is stored, so the revision cannot be changed without
 * losing the session, and the session row needs no column for it.
 */
function previewVersion(token: string): number | null {
  const match = /^tp[cv]_V([0-9a-z]{10})_[A-Za-z0-9_-]{36}$/.exec(token);
  if (!match) return null;
  const revision = Number.parseInt(match[1]!, 36);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
}

function mintThemePreviewBearer(kind: "tpc" | "tpv", sourceRevision: number | null): string {
  return sourceRevision === null
    ? `${kind}_D${nanoid(47)}`
    : `${kind}_V${sourceRevision.toString(36).padStart(10, "0")}_${nanoid(36)}`;
}

/** Every place that reads or mints a preview row also clears the expired ones. */
function deleteExpiredThemePreviewSessions(db: Database) {
  return db.delete(themePreviewSessions).where(lte(themePreviewSessions.expiresAt, sql`unixepoch()`));
}

/**
 * Opens a preview of the saved draft, or of one published version
 * (`sourceRevision`). The session stores no theme: every preview read
 * resolves the draft (or the version) as it is then, so a refreshed preview
 * shows the latest saved draft for the session's lifetime, and a pruned
 * version stops previewing.
 */
export async function createThemePreviewSession(
  db: Database,
  expectedDraftRevision: number,
  actorId: string | null = null,
  sourceRevision: number | null = null,
): Promise<ThemePreviewContinuationDocument> {
  assertNonnegativeRevision(expectedDraftRevision, "draft");
  let target: { revision: number; basePublishedRevision: number };
  if (sourceRevision !== null) {
    if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1 || sourceRevision > 2_147_483_647) {
      throw new ValidationError("Choose a published storefront style version to preview.");
    }
    const version = await db.select({ revision: themeSettingsVersions.publishedRevision }).from(themeSettingsVersions)
      .where(eq(themeSettingsVersions.publishedRevision, sourceRevision)).get();
    if (!version) throw new NotFoundError("That storefront style version is no longer kept.");
    target = { revision: sourceRevision, basePublishedRevision: sourceRevision };
  } else {
    if (expectedDraftRevision < 1) throw new ValidationError("Save the storefront style draft before previewing it.");
    const saved = await db.select({ revision: themeSettingsDrafts.revision, basePublishedRevision: themeSettingsDrafts.basePublishedRevision })
      .from(themeSettingsDrafts)
      .where(and(eq(themeSettingsDrafts.id, THEME_SETTINGS_ID), eq(themeSettingsDrafts.revision, expectedDraftRevision)))
      .get();
    if (!saved) throw themeConflict("The storefront style draft changed before preview opened. Reload the latest draft.");
    target = saved;
  }

  // This is a one-time browser continuation bearer, carried only in a bounded
  // same-origin POST body. Only the service-authenticated exchange accepts it,
  // and the raw value is never persisted or placed in a URL.
  const continuationId = mintThemePreviewBearer("tpc", sourceRevision);
  const tokenHash = await hashThemePreviewToken(continuationId);
  const expiresAt = new Date(Date.now() + THEME_PREVIEW_CONTINUATION_TTL_MS);
  await safeBatch(db, [
    deleteExpiredThemePreviewSessions(db),
    db.insert(themePreviewSessions).values({ tokenHash, expiresAt, createdBy: actorId, createdAt: sql`unixepoch()` }),
  ]);
  return { continuationId, draftRevision: target.revision, basePublishedRevision: target.basePublishedRevision, expiresAt };
}

/**
 * Atomically consume a browser continuation and mint the cookie-only preview
 * bearer (for the same draft or version). The caller must be the
 * service-authenticated storefront bridge; the raw bearer must never be
 * returned to a dashboard or agent operation.
 */
export async function exchangeThemePreviewContinuation(
  db: Database,
  continuationId: string,
): Promise<{ token: string; expiresAt: Date }> {
  const normalizedId = continuationId.trim();
  if (!/^tpc_[A-Za-z0-9_-]{48}$/.test(normalizedId)) {
    throw new ConflictError("Theme preview continuation is unavailable or expired.");
  }
  const continuationHash = await hashThemePreviewToken(normalizedId);
  const continuation = await db
    .select({ createdBy: themePreviewSessions.createdBy })
    .from(themePreviewSessions)
    .where(and(eq(themePreviewSessions.tokenHash, continuationHash), gt(themePreviewSessions.expiresAt, sql`unixepoch()`)))
    .get();
  if (!continuation) throw new ConflictError("Theme preview continuation is unavailable or expired.");

  const token = mintThemePreviewBearer("tpv", previewVersion(normalizedId));
  const tokenHash = await hashThemePreviewToken(token);
  const expiresAt = new Date(Date.now() + THEME_PREVIEW_SESSION_TTL_MS);
  const consumeGuard = buildBatchGuard(db, sql`EXISTS (
    SELECT 1 FROM ${themePreviewSessions}
    WHERE ${themePreviewSessions.tokenHash} = ${continuationHash}
      AND ${themePreviewSessions.expiresAt} > unixepoch()
  )`, THEME_PREVIEW_CONTINUATION_CONSUME_SENTINEL);
  try {
    await safeBatch(db, [
      consumeGuard,
      db.delete(themePreviewSessions).where(or(
        eq(themePreviewSessions.tokenHash, continuationHash),
        lte(themePreviewSessions.expiresAt, sql`unixepoch()`),
      )),
      db.insert(themePreviewSessions).values({ tokenHash, expiresAt, createdBy: continuation.createdBy, createdAt: sql`unixepoch()` }),
    ]);
  } catch (error) {
    if (isBatchGuardError(error, THEME_PREVIEW_CONTINUATION_CONSUME_SENTINEL)) {
      throw new ConflictError("Theme preview continuation is unavailable or expired.");
    }
    throw error;
  }
  return { token, expiresAt };
}

/** The saved draft (or the token's version) as it is now; null when the token is unknown, expired or its version pruned. */
export async function resolveThemePreviewSession(
  db: Database,
  token: string,
): Promise<ThemePreviewSessionDocument | null> {
  const normalizedToken = token.trim();
  if (!/^tpv_[A-Za-z0-9_-]{48}$/.test(normalizedToken)) return null;
  const tokenHash = await hashThemePreviewToken(normalizedToken);
  const sourceRevision = previewVersion(normalizedToken);
  const authorized = and(eq(themePreviewSessions.tokenHash, tokenHash), gt(themePreviewSessions.expiresAt, sql`unixepoch()`));
  const results = await safeBatch(db, [
    deleteExpiredThemePreviewSessions(db),
    sourceRevision === null
      ? db.select({
        theme: themeSettingsDrafts.theme,
        draftRevision: themeSettingsDrafts.revision,
        basePublishedRevision: themeSettingsDrafts.basePublishedRevision,
        expiresAt: themePreviewSessions.expiresAt,
      }).from(themePreviewSessions).innerJoin(themeSettingsDrafts, eq(themeSettingsDrafts.id, THEME_SETTINGS_ID)).where(authorized).limit(1)
      : db.select({
        theme: themeSettingsVersions.theme,
        draftRevision: themeSettingsVersions.publishedRevision,
        basePublishedRevision: themeSettingsVersions.publishedRevision,
        expiresAt: themePreviewSessions.expiresAt,
      }).from(themePreviewSessions).innerJoin(themeSettingsVersions, eq(themeSettingsVersions.publishedRevision, sourceRevision)).where(authorized).limit(1),
  ]);
  const row = (results[1] as Array<{ theme: string; draftRevision: number; basePublishedRevision: number; expiresAt: Date }>)[0];
  if (!row) return null;
  const theme = sourceRevision === null ? parseAuthoritativeThemeSettings(row.theme) : parseVersionRow(row.theme).theme;
  return {
    // The storefront draws the preview: it is sent the pages it serves, as the live theme is.
    theme: { ...theme, privatePages: storefrontRenderPrivatePages(theme.privatePages) },
    draftRevision: row.draftRevision,
    basePublishedRevision: row.basePublishedRevision,
    expiresAt: row.expiresAt,
  };
}

// ─────────────────────────────────────────
// Media delivery hosts
// ─────────────────────────────────────────

export function isValidMediaHostInput(value: string): boolean {
  return !value.trim() || normalizeMediaHost(value) !== "";
}

export async function getMediaOptimizationSettings(
  db: Database,
): Promise<MediaOptimizationSettings> {
  return mediaDocument.read(db);
}

export async function saveMediaOptimizationSettings(
  db: Database,
  data: Partial<MediaOptimizationSettings>,
  options: SettingsSaveOptions = {},
) {
  return mediaDocument.write(db, data, {}, options);
}

// ─────────────────────────────────────────
// SEO
// ─────────────────────────────────────────

export async function getSeoSettings(db: Database) {
  return seoDocument.read(db);
}

export async function saveSeoSettings(
  db: Database,
  data: {
    homepageTitle?: string;
    homepageMetaDescription?: string;
    socialImage?: string;
    discovery?: PartialSeoDiscoverySettings;
    returnPolicy?: PartialSeoReturnPolicySettings;
  },
  options: SettingsSaveOptions = {},
) {
  const current = data.discovery !== undefined || data.returnPolicy !== undefined || data.socialImage
    ? await getSeoSettings(db)
    : null;
  // A newly chosen sharing image is a ready image in Files; the saved one stays, even once trashed.
  if (data.socialImage && data.socialImage !== current?.socialImage
    && (await urlsNotReadyFilesImages(db, [data.socialImage])).size > 0) {
    const message = "Choose the social sharing image from Files.";
    throw new ValidationError(message, [{ path: "socialImage", message }]);
  }
  return seoDocument.write(db, {
    homepageTitle: data.homepageTitle,
    homepageMetaDescription: data.homepageMetaDescription,
    socialImage: data.socialImage,
    discovery: current && data.discovery !== undefined
      ? mergeSeoDiscoverySettings(current.discovery, data.discovery)
      : undefined,
    returnPolicy: current && data.returnPolicy !== undefined
      ? mergeSeoReturnPolicySettings(current.returnPolicy, data.returnPolicy)
      : undefined,
  }, {}, options);
}

// ─────────────────────────────────────────
// Customer countries
// ─────────────────────────────────────────

export async function saveAllowedCountries(
  db: Database,
  allowedCountries: string[],
  mode: "include" | "exclude" = "include",
  options: SettingsSaveOptions = {},
) {
  return customerCountriesDocument.write(db, {
    allowedCountries,
    allowedCountriesMode: mode,
  }, {}, options);
}
