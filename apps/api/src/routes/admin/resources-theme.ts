// Theme writes in the stable app API (operation-registry/README.md), mounted
// at /admin/resources (/theme): what an app (a theme app's onboarding, a demo
// store) changes in the shared theme draft, under the draft revisions it
// read. Nothing here publishes: buyers see a change only when staff publish
// the draft. The Sensitive `write_themes` scope confers `settings.theme.edit`
// only (migration 0170).
//
//   - `theme.get`: the draft's revisions and one page's sections (home, or a
//     landing page), each section's settings as stored. Section settings
//     follow the theme document's own versioned schema, so the app contract
//     carries them as objects, not as sealed fields.
//   - `theme.apply_template`: switches the draft to an app's template (its
//     look, skins and homepage) exactly as the template library does
//     (`switchThemeTemplate`): the template's remembered design if the store
//     had one, else its look with the merchant's content carried in. An app
//     applies only its own templates. Catalogue handles in the template
//     resolve now (`@scalius/shared/storefront-theme` handles); a section
//     naming a handle the store lacks is left out and reported. The draft it
//     replaces is kept as a restore point.
//   - `theme.set_section_settings`: merges settings into one section of the
//     home or a landing page (an app section: into its values), resolves
//     handles, and saves after the section and the whole document validate.
//   - `theme.create_page`, `theme.create_section`: add a landing page, or one
//     section to a page, written as a page preset's sections are
//     (`resolveStorefrontPagePresetSections`). Neither changes what is there.
//
// Every answer carries the theme as `theme.get` reads it (`{ theme }`), the
// writes with their own receipt fields beside it, and every write takes the
// draft's `revision` as `expectedRevision` (plus `basePublishedRevision`, the
// live theme the draft was based on).
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import type { Database } from "@scalius/database/client";
import { pages } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import {
  STOREFRONT_LANDING_DESCRIPTION_MAX,
  STOREFRONT_LANDING_TITLE_MAX,
  STOREFRONT_MAX_LANDING_PAGES,
  STOREFRONT_THEME_DOCUMENT_VERSION,
  resolveStorefrontHandles,
  resolveStorefrontPagePresetSections,
  storefrontLandingSlugSchema,
  storefrontSectionSchema,
  withStorefrontPartTranslations,
  type StorefrontSection,
} from "@scalius/shared/storefront-theme";
import { pluginSurfaceKey } from "@scalius/shared/plugins";
import { getThemeWorkspace, saveThemeDraft, switchThemeTemplate } from "@scalius/core/modules/settings";
import { listPluginInstallations } from "@scalius/core/modules/plugins";
import { readThemeHandleLookup } from "@scalius/core/modules/storefront";
import { readStoreLocales } from "@scalius/core/modules/translations";
import { appTemplateKeyParts, offeredAppTemplateTheme, readOfferedAppTemplate } from "./theme-app-templates";
import { ConflictError } from "@scalius/core/errors";
import { ok } from "../../utils/api-response";
import { AppError, NotFoundError, ValidationError } from "../../utils/api-error";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../schemas/timestamps";
import { themeUnresolvedHandleApiSchema } from "../../schemas/storefront-theme";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { requestActorId } from "./request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
});

/** Settings one section-settings write merges (JSON bytes). */
const THEME_SECTION_SETTINGS_MAX_BYTES = 32_768;

const revision = z.number().int().nonnegative();
const draftPreconditions = {
  expectedRevision: revision.openapi({ description: "The draft `revision` you read (`theme.draft.revision`); 0 when no draft was ever saved. A draft changed since is refused with 409 and nothing is saved." }),
  basePublishedRevision: revision.openapi({ description: "The draft's `basePublishedRevision` you read: the live theme it was based on." }),
};

const draftSchema = z.object({
  revision,
  basePublishedRevision: revision,
  updatedAt: nullableIsoTimestampSchema,
}).openapi("ThemeDraftReceipt");

const sectionSchema = z.object({
  id: z.string(),
  type: z.string().openapi({ description: "The section type (`hero`, `product_grid`…), or `app` for an app's own section." }),
  app: z.string().nullable().openapi({ description: "An app section's `<app id>/<section type>`; null for the platform's." }),
  hidden: z.boolean(),
  settings: z.record(z.string(), z.unknown()).openapi({ description: "The section's settings as the theme document stores them (an app section: its own values)." }),
}).openapi("ThemeSection");

function issuesError(error: z.ZodError, prefix: string): ValidationError {
  const issue = error.issues[0];
  return new ValidationError(`${prefix}${issue?.path.length ? ` (${issue.path.join(".")})` : ""}: ${issue?.message ?? "invalid"}`, {
    issues: error.issues.slice(0, 20).map((each) => ({ path: each.path.filter((key) => typeof key !== "symbol"), message: each.message })),
  });
}

function presentSection(section: StorefrontSection): z.infer<typeof sectionSchema> {
  const settings = section.settings as Record<string, unknown>;
  const isApp = section.type === "app";
  return {
    id: section.id,
    type: section.type,
    app: isApp ? String(settings.app) : null,
    hidden: section.hidden === true,
    settings: isApp ? ((settings.values as Record<string, unknown> | undefined) ?? {}) : settings,
  };
}

function draftReceipt(draft: { revision: number; basePublishedRevision: number; updatedAt: Date | null }) {
  return { revision: draft.revision, basePublishedRevision: draft.basePublishedRevision, updatedAt: draft.updatedAt ? draft.updatedAt.toISOString() : null };
}

function pagePreconditions(workspace: ThemeWorkspace, body: { expectedRevision: number; basePublishedRevision: number }) {
  if (workspace.draft.revision !== body.expectedRevision || workspace.draft.basePublishedRevision !== body.basePublishedRevision) {
    throw new ConflictError("The theme draft changed since you read it. Read it again (theme.get) and retry.");
  }
}

/** The calling app, when the caller is one. */
function callingApp(c: Context): string | null {
  const principal = c.get("pluginPrincipal" as never) as { pluginId?: string } | undefined;
  return typeof principal?.pluginId === "string" ? principal.pluginId : null;
}

const actorOf = (c: Context): string | null => requestActorId(c);

type ThemeWorkspace = Awaited<ReturnType<typeof getThemeWorkspace>>;

const themeSchema = z.object({
  documentVersion: z.number().int().positive().openapi({ description: "The theme document version section settings follow." }),
  publishedRevision: revision,
  draft: draftSchema,
  draftDiffersFromLive: z.boolean(),
  template: z.string().nullable().openapi({ description: "The template the draft came from (`<app id>/<template id>`), if any." }),
  page: z.enum(["home", "landing"]),
  slug: z.string().nullable(),
  sections: z.array(sectionSchema).max(24),
  landingPages: z.array(z.object({ slug: z.string(), title: z.string() })).max(20),
  readAt: isoTimestampSchema,
}).openapi("ThemeResource");

/** The draft as `theme.get` reads it, with one page's sections (the homepage, or the landing page `landing`). */
function themeView(workspace: ThemeWorkspace, landing: string | undefined): z.infer<typeof themeSchema> {
  const document = workspace.draft.theme;
  const sections = landing === undefined ? document.pages.home : document.pages.landing[landing]?.sections;
  if (!sections) throw new NotFoundError("That landing page is not in the draft.");
  return {
    documentVersion: STOREFRONT_THEME_DOCUMENT_VERSION,
    publishedRevision: workspace.published.revision,
    draft: draftReceipt(workspace.draft),
    draftDiffersFromLive: workspace.draftDiffersFromLive,
    template: document.apps?.template ?? null,
    page: landing === undefined ? "home" : "landing",
    slug: landing ?? null,
    sections: sections.map(presentSection),
    landingPages: Object.entries(document.pages.landing).map(([slug, page]) => ({ slug, title: page.title })),
    readAt: new Date().toISOString(),
  };
}

// ── theme.get ──

app.openapi(createRoute({
  operationId: "dashboard.resources.theme.get",
  // The stable app API's theme draft writes (write_themes): reading needs the
  // theme editor's permission or the settings read; every write the theme edit.
  permission: { anyOf: [PERMISSIONS.SETTINGS_THEME_EDIT, PERMISSIONS.SETTINGS_GENERAL_VIEW] },
  // Theme draft writes (routes/admin/resources-theme.ts, write_themes): never
  // publish. Applying a template replaces the draft's look and homepage, so
  // agents confirm it; the replaced draft is kept as a restore point.
  when: "Use when an app reads the theme draft's revisions and the homepage or a landing page's sections before changing them.",
  method: "get",
  path: "/theme",
  tags: ["App API - Theme"],
  summary: "Read the theme draft's revisions and one page's sections",
  description: "The shared draft (what staff publish next): its revisions, the template it came from, and the sections of the homepage or of one landing page (`landing=<slug>`), each with its settings as stored.",
  request: {
    query: z.object({
      landing: storefrontLandingSlugSchema.optional().openapi({ description: "A landing page's slug; omit for the homepage." }),
    }),
  },
  responses: { 200: jsonResponse("The theme draft", successEnvelope(z.object({ theme: themeSchema }))) },
}), async (c) => {
  const { landing } = c.req.valid("query");
  return ok(c, { theme: themeView(await getThemeWorkspace(c.get("db")), landing) });
});

// ── theme.apply_template ──

const applyBody = z.object({
  template: z.string().trim().min(1).max(160).openapi({
    description: "The template: its id in the calling app's manifest (`storefront.templates[].id`), or `<app id>/<template id>`. An app applies only its own templates.",
  }),
  ...draftPreconditions,
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.theme.apply_template",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when a theme app or demo store puts its own template (look, skins and homepage) into the theme draft; staff still publish.",
  method: "post",
  path: "/theme/apply-template",
  tags: ["App API - Theme"],
  summary: "Apply an app's template to the theme draft",
  description: "Applies the template's look, skins and homepage to the shared draft, as the template library does: the design the store last had on this template comes back if there is one, otherwise the merchant's homepage content moves into the template's sections by type and a section it has no place for stays, hidden. Keeps the draft it replaces as a restore point and as the design of the template it leaves. Catalogue handles in the template (`@category:<handle>`, `@collection:<handle>`, `{ kind, handle }` product sources, `/collections/@<handle>` links) resolve now; a homepage section naming a handle the store lacks is left out and listed in `unresolved`. Never publishes.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(applyBody) },
  responses: {
    200: jsonResponse("The theme with the template applied (its homepage), the template and the handles left out", successEnvelope(z.object({
      theme: themeSchema,
      template: z.string(),
      unresolved: z.array(themeUnresolvedHandleApiSchema).max(200),
    }))),
  },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const { key, read, installations } = await prepareApplyTemplate(c, db, body);
  await switchThemeTemplate(db, { kind: "app", key, theme: read.theme }, body.expectedRevision, body.basePublishedRevision, actorOf(c), {
    reason: "app",
    fromTheme: (template) => offeredAppTemplateTheme(db, template, installations),
    declaration: read.declaration,
  });
  return ok(c, {
    theme: themeView(await getThemeWorkspace(db), undefined),
    template: key,
    unresolved: read.unresolved.slice(0, 200),
  });
});

/** Every check applying a template makes, and the template it would apply; writes nothing. */
export async function prepareApplyTemplate(c: Context, db: Database, body: z.infer<typeof applyBody>) {
  const caller = callingApp(c);
  const key = body.template.includes("/") ? body.template : caller ? pluginSurfaceKey(caller, body.template) : null;
  if (!key) throw new ValidationError("Name the template as <app id>/<template id>.", { field: "template" });
  const pluginId = appTemplateKeyParts(key)?.pluginId;
  if (caller && caller !== pluginId) {
    throw new AppError(403, "template_not_owned", "An app applies only its own templates.");
  }
  const installations = await listPluginInstallations(db);
  const read = await readOfferedAppTemplate(db, key, installations);
  if (!read.ok && read.reason === "missing") throw new NotFoundError("No active app offers that template.");
  if (!read.ok) throw new AppError(422, "template_unavailable", `This template does not fit the store's theme: ${read.problem}`);
  pagePreconditions(await getThemeWorkspace(db), body);
  return { key, read, installations };
}

// ── theme.set_section_settings ──

const settingsBody = z.object({
  page: z.enum(["home", "landing"]).default("home"),
  slug: storefrontLandingSlugSchema.optional().openapi({ description: "The landing page's slug, with `page: \"landing\"`." }),
  sectionId: z.string().trim().min(1).max(64),
  settings: z.record(z.string().max(64), z.unknown()).refine(
    (value) => JSON.stringify(value).length <= THEME_SECTION_SETTINGS_MAX_BYTES,
    `At most ${THEME_SECTION_SETTINGS_MAX_BYTES} bytes of settings.`,
  ).openapi({ description: "Settings to merge at the top level (an app section: into its values). Catalogue handles resolve as in apply_template." }),
  ...draftPreconditions,
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.theme.section_settings_set",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", batch: "forbidden", limits: { request: 65_536 } },
  when: "Use when an app points a homepage section at its collections or categories, or changes one section's settings in the theme draft.",
  method: "post",
  path: "/theme/section-settings",
  tags: ["App API - Theme"],
  summary: "Merge settings into one section of the theme draft",
  description: "Merges `settings` into the section's settings (an app section: its values), resolves catalogue handles, checks the section against its type's schema and the whole draft as a save does, and saves the draft. Never publishes.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(settingsBody) },
  responses: {
    200: jsonResponse("The theme as it now reads (the section's page) and the section", successEnvelope(z.object({ theme: themeSchema, section: sectionSchema }))),
  },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  if ((body.page === "landing") !== (body.slug !== undefined)) {
    throw new ValidationError("Name a landing page's slug exactly when page is landing.", { field: "slug" });
  }
  const [lookup, workspace] = await Promise.all([readThemeHandleLookup(db, [body.settings]), getThemeWorkspace(db)]);
  pagePreconditions(workspace, body);
  const theme = structuredClone(workspace.draft.theme);
  const sections = body.page === "home" ? theme.pages.home : theme.pages.landing[body.slug!]?.sections;
  if (!sections) throw new NotFoundError("That landing page is not in the draft.");
  const index = sections.findIndex((section) => section.id === body.sectionId);
  if (index < 0) throw new AppError(404, "section_not_found", "No section with that id is on the page.");
  const current = sections[index]!;
  const stored = current.settings as Record<string, unknown>;
  const isApp = current.type === "app";
  // The patch resolves where it lands, so a handle takes its section's form (an app's values: `category:<id>`).
  const resolved = resolveStorefrontHandles(isApp ? { app: stored.app, values: body.settings } : body.settings, lookup);
  const missing = resolved.unresolved[0];
  if (missing) {
    throw new AppError(422, "handle_unresolved", `No ${missing.kind} has the handle ${missing.handle}.`, { unresolved: resolved.unresolved.slice(0, 20) });
  }
  const patch = (isApp ? (resolved.value as { values: unknown }).values : resolved.value) as Record<string, unknown>;
  const settings = isApp
    ? { ...stored, values: { ...((stored.values as Record<string, unknown> | undefined) ?? {}), ...patch } }
    : { ...stored, ...patch };
  const parsed = storefrontSectionSchema.safeParse({ ...current, settings });
  if (!parsed.success) throw issuesError(parsed.error, "These settings do not fit the section");
  sections[index] = parsed.data;
  await saveThemeDraft(db, theme, body.expectedRevision, body.basePublishedRevision, actorOf(c));
  return ok(c, {
    theme: themeView(await getThemeWorkspace(db), body.page === "landing" ? body.slug : undefined),
    section: presentSection(parsed.data),
  });
});

// ── theme.create_page, theme.create_section ──

/** Sections one call adds (JSON bytes): a whole landing page. */
const THEME_PAGE_SECTIONS_MAX_BYTES = 262_144;

const newSection = z.object({
  id: z.string().trim().min(1).max(64).optional().openapi({ description: "Its id on the page (`theme.set_section_settings` names it); left out, one is made from its type." }),
  type: z.string().min(1).max(64).openapi({ description: "The section type (`hero`, `product_grid`…), or `app` for an app's own section (`settings: { app: \"<app id>/<section type>\", values }`)." }),
  version: z.number().int().positive().optional().openapi({ description: "The section type's version; left out, 1." }),
  hidden: z.boolean().optional(),
  settings: z.record(z.string(), z.unknown()).openapi({ description: "As a page preset has them (`StorefrontPresetSections` of the SDK): words as text or by language (`{ en, bn }`), catalogue content by id or handle." }),
}).strict();
type NewSection = z.infer<typeof newSection>;
const themeVersion = z.number().int().positive().optional().openapi({ description: "The theme document version the sections were written for (`documentVersion`); left out, the store's own." });
const withinPageSize = (value: unknown) => JSON.stringify(value).length <= THEME_PAGE_SECTIONS_MAX_BYTES;
const PAGE_SIZE_MESSAGE = `At most ${THEME_PAGE_SECTIONS_MAX_BYTES} bytes of sections.`;

/** New sections read as a page preset's are: handles and languages resolved against this store, each held to its type's schema. */
async function readNewSections(db: Database, sections: readonly NewSection[], version: number | undefined, taken: readonly StorefrontSection[] = []) {
  const ids = new Set(taken.map((section) => section.id));
  const named = sections.map((section) => {
    let id = section.id;
    for (let n = 1; id === undefined; n += 1) if (!ids.has(`${section.type}-${n}`) && !sections.some((each) => each.id === `${section.type}-${n}`)) id = `${section.type}-${n}`;
    if (ids.has(id)) throw new ValidationError(`Two sections have the id ${id}: give each its own.`, { field: "id" });
    ids.add(id);
    return { version: 1, ...section, id };
  });
  const [lookup, languages] = await Promise.all([readThemeHandleLookup(db, [named]), readStoreLocales(db)]);
  // A preset leaves a section out that names a missing handle; here the caller is told, so no page comes out shorter than it was written.
  const { unresolved } = resolveStorefrontHandles(named, lookup);
  if (unresolved[0]) throw new AppError(422, "handle_unresolved", `No ${unresolved[0].kind} has the handle ${unresolved[0].handle}.`, { unresolved: unresolved.slice(0, 20) });
  const read = resolveStorefrontPagePresetSections(named, version ?? STOREFRONT_THEME_DOCUMENT_VERSION, lookup, languages);
  if (!read.ok) throw new ValidationError(`These sections do not fit the theme: ${read.problem}`, { issues: read.issues.slice(0, 20).map(({ path, message }) => ({ path: path.split("."), message })) });
  return read;
}

const createPageBody = z.object({
  title: z.string().trim().min(1).max(STOREFRONT_LANDING_TITLE_MAX),
  // Piped: a shared schema may be older than the OpenAPI extension, and then has no `.openapi()` of its own.
  slug: z.string().pipe(storefrontLandingSlugSchema).openapi({ description: "The page's address: `/pages/<slug>`. One that a page of the store has already is refused (`page_exists`)." }),
  description: z.string().trim().max(STOREFRONT_LANDING_DESCRIPTION_MAX).optional().openapi({ description: "The search-result description." }),
  noIndex: z.boolean().optional().openapi({ description: "Hidden from search engines, as a page for one campaign often is." }),
  sections: z.array(newSection).min(1).max(24).refine(withinPageSize, PAGE_SIZE_MESSAGE),
  themeVersion,
  ...draftPreconditions,
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.theme.create_page",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", batch: "forbidden", limits: { request: 524_288 } },
  when: "Use when an app or an agent builds a landing page: its sections go into the theme draft, and staff publish it.",
  method: "post",
  path: "/theme/pages",
  tags: ["App API - Theme"],
  summary: "Add a landing page to the theme draft",
  description: "Adds a page of sections at `/pages/<slug>` to the shared draft, held to every check a merchant's save is held to. Buyers see it once staff publish. A section that names a catalogue handle the store lacks, a wrong setting or a picture the store does not have refuses the call, and nothing is saved.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(createPageBody) },
  responses: { 200: jsonResponse("The theme as it now reads, with the new page's sections", successEnvelope(z.object({ theme: themeSchema }))) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const [workspace, read, taken] = await Promise.all([
    getThemeWorkspace(db),
    readNewSections(db, body.sections, body.themeVersion),
    // A landing page stands before a content page of its address, so it would take that page's place.
    db.select({ id: pages.id }).from(pages).where(eq(pages.slug, body.slug)).limit(1).get(),
  ]);
  pagePreconditions(workspace, body);
  if (taken || workspace.draft.theme.pages.landing[body.slug] || workspace.published.theme.pages.landing[body.slug]) {
    throw new AppError(409, "page_exists", `The store has a page at /pages/${body.slug}. Choose another slug.`);
  }
  if (Object.keys(workspace.draft.theme.pages.landing).length >= STOREFRONT_MAX_LANDING_PAGES) {
    throw new AppError(409, "landing_page_limit", `The theme holds at most ${STOREFRONT_MAX_LANDING_PAGES} landing pages. Ask staff to remove one.`);
  }
  const theme = structuredClone(workspace.draft.theme);
  theme.pages.landing[body.slug] = {
    title: body.title, description: body.description ?? "", sections: read.value,
    ...(body.noIndex === undefined ? {} : { noIndex: body.noIndex }),
  };
  theme.translations = withStorefrontPartTranslations(theme.translations, read.translations);
  await saveThemeDraft(db, theme, body.expectedRevision, body.basePublishedRevision, actorOf(c), workspace.draft.theme);
  return ok(c, { theme: themeView(await getThemeWorkspace(db), body.slug) });
});

const createSectionBody = z.object({
  page: z.enum(["home", "landing"]).default("home"),
  slug: storefrontLandingSlugSchema.optional().openapi({ description: "The landing page's slug, with `page: \"landing\"`." }),
  section: newSection.refine(withinPageSize, PAGE_SIZE_MESSAGE),
  position: z.number().int().min(0).max(24).optional().openapi({ description: "Its place on the page, 0 the first; left out, the last." }),
  themeVersion,
  ...draftPreconditions,
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.theme.create_section",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", batch: "forbidden", limits: { request: 524_288 } },
  when: "Use when an app or an agent adds one section to the homepage or a landing page in the theme draft.",
  method: "post",
  path: "/theme/sections",
  tags: ["App API - Theme"],
  summary: "Add a section to a page of the theme draft",
  description: "Puts one new section on the homepage or a landing page of the shared draft, held to every check a merchant's save is held to. The sections that are there stay as they are. Buyers see it once staff publish.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(createSectionBody) },
  responses: { 200: jsonResponse("The theme as it now reads (the section's page) and the section", successEnvelope(z.object({ theme: themeSchema, section: sectionSchema }))) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  if ((body.page === "landing") !== (body.slug !== undefined)) {
    throw new ValidationError("Name a landing page's slug exactly when page is landing.", { field: "slug" });
  }
  const workspace = await getThemeWorkspace(db);
  pagePreconditions(workspace, body);
  const theme = structuredClone(workspace.draft.theme);
  const sections = body.page === "home" ? theme.pages.home : theme.pages.landing[body.slug!]?.sections;
  if (!sections) throw new NotFoundError("That landing page is not in the draft.");
  const read = await readNewSections(db, [body.section], body.themeVersion, sections);
  const added = read.value[0]!;
  sections.splice(body.position ?? sections.length, 0, added);
  theme.translations = withStorefrontPartTranslations(theme.translations, read.translations);
  await saveThemeDraft(db, theme, body.expectedRevision, body.basePublishedRevision, actorOf(c), workspace.draft.theme);
  return ok(c, {
    theme: themeView(await getThemeWorkspace(db), body.page === "landing" ? body.slug : undefined),
    section: presentSection(added),
  });
});

export { app as adminResourceThemeRoutes };
