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
import {
  STOREFRONT_THEME_DOCUMENT_VERSION,
  resolveStorefrontHandles,
  storefrontLandingSlugSchema,
  storefrontSectionSchema,
  type StorefrontSection,
} from "@scalius/shared/storefront-theme";
import { pluginSurfaceKey } from "@scalius/shared/plugins";
import { getThemeWorkspace, saveThemeDraft, switchThemeTemplate } from "@scalius/core/modules/settings";
import { listPluginInstallations } from "@scalius/core/modules/plugins";
import { readThemeHandleLookup } from "@scalius/core/modules/storefront";
import { appTemplateKeyParts, offeredAppTemplateHome, readOfferedAppTemplate } from "./theme-app-templates";
import { ConflictError } from "@scalius/core/errors";
import { ok } from "../../utils/api-response";
import { AppError, NotFoundError, ValidationError } from "../../utils/api-error";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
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
  responses: { 200: jsonResponse("The theme draft", successEnvelope(z.object({ theme: themeSchema }))), ...errorResponses },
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
    409: conflictResponse,
    ...errorResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const { key, read, installations } = await prepareApplyTemplate(c, db, body);
  await switchThemeTemplate(db, { kind: "app", key, theme: read.theme }, body.expectedRevision, body.basePublishedRevision, actorOf(c), {
    reason: "app",
    fromHome: (template) => offeredAppTemplateHome(db, template, installations),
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
    409: conflictResponse,
    ...errorResponses,
  },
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

export { app as adminResourceThemeRoutes };
