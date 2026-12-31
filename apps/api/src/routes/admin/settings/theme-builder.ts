// The theme builder's own operations beside the theme workflow in site.ts:
// switching templates (the draft it replaces kept as a restore point and as
// the design of the template it leaves), restore points (the draft as it was
// before a restore, a discard or a switch), AI
// drafting through an app's AI provider, and drafted sections an agent adds
// to the shared draft. Every drafted section is validated against the
// theme's section schemas before it can reach a draft; none goes live
// until someone publishes.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import {
  STOREFRONT_PAGE_TEMPLATES,
  STOREFRONT_SECTION_REGISTRY,
  STOREFRONT_SECTION_RENDERERS,
  STOREFRONT_START_IDS,
  STOREFRONT_SWITCH_HOMES,
  STOREFRONT_TEMPLATE_IDS,
  storefrontLandingSlugSchema,
  storefrontLayoutIdSchema,
  storefrontLogoDrawingSchema,
  type StorefrontTemplateChoice,
  type StorefrontTemplateId,
} from "@scalius/shared/storefront-theme";
import { PLUGIN_SURFACE_KEY_PATTERN } from "@scalius/shared/plugins/storefront";
import {
  AI_GENERATE_PROMPT_MAX,
  qualifiedProviderId,
} from "@scalius/shared/plugins/providers";
import { AppError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { resolveAppProvider } from "@scalius/core/integrations/provider-port";
import { listActiveProviderPlugins } from "@scalius/core/modules/plugins";
import {
  THEME_DRAFT_SECTIONS_MAX,
  THEME_RESTORE_POINT_LIMIT,
  acceptDraftedSections,
  draftThemeSections,
  listThemeRestorePoints,
  restoreThemeRestorePoint,
  switchThemeTemplate,
  applyThemeTemplateUpdate,
  getThemeWorkspace,
  proposeThemeTemplateUpdate,
  type ThemeTemplateDeclaration,
} from "@scalius/core/modules/settings";
import { listPluginInstallations } from "@scalius/core/modules/plugins";
import { offeredAppTemplateTheme, readOfferedAppTemplate, readTemplateUpdateSources } from "../theme-app-templates";
import { requestAppProviders } from "../../../plugins/providers/app-providers";
import { ok } from "../../../utils/api-response";
import { jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { storefrontSectionListApiSchema, themeUnresolvedHandleApiSchema } from "../../../schemas/storefront-theme";
import { boundedThemeStatus, themeDraftReceipt, themeDraftReceiptSchema, themeStatusSchema, themeIso } from "./theme-contract";
import { requestActorId } from "../request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();
const revisionSchema = z.number().int().nonnegative();
const draftRevisionFields = { expectedDraftRevision: revisionSchema, basePublishedRevision: revisionSchema };

// ─── Template switches ───────────────────────────────────────────────────────

/** A built-in template's id, or an app template's `<app id>/<template id>`. */
const templateKeySchema = z.string().max(200).refine(
  (value) => (STOREFRONT_TEMPLATE_IDS as readonly string[]).includes(value) || PLUGIN_SURFACE_KEY_PATTERN.test(value),
  "Choose a built-in template or an app's template (<app id>/<template id>).",
);

const templateSwitchPlanSchema = z.object({
  from: z.string().max(200),
  to: z.string().max(200),
  home: z.enum(STOREFRONT_SWITCH_HOMES).openapi({ description: "Which homepage the draft has now." }),
  moved: z.array(z.object({ from: z.string().max(40), to: z.string().max(40) })).max(24),
  kept: z.array(z.string().max(40)).max(24),
  left: z.array(z.string().max(40)).max(24),
}).openapi("ThemeTemplateSwitchPlan");

app.openapi(createRoute({
  method: "post",
  path: "/theme/template",
  tags: ["Admin - Settings"],
  summary: "Switch the theme draft to another template or start (it goes live only when the draft is published)",
  description: "The draft takes the template's look, with the homepage `home` names: `keep`, the merchant's sections as they stand; `new`, the template's own with the merchant's content by section type (a section it has no place for stays, hidden); `remembered`, the whole design the store last had on that template. The draft it replaces is kept as a restore point (reason `template`) and as the design of the template it leaves. `plan` says which sections moved, stayed hidden or left the homepage. An app template's catalogue handles resolve against the store; a homepage section naming one the store lacks is left out and listed in `unresolved`.",
  operationId: "dashboard.theme.template_switch",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  // Builder: switching templates, restore points (the draft before a restore, discard or switch) and drafted sections.
  agent: { revision: "required", limits: { response: 4096 } },
  when: "Use when changing the store's theme to another template (built-in or an app's); the draft it replaces stays recoverable.",
  request: { body: jsonBody(z.object({ ...draftRevisionFields, template: templateKeySchema, home: z.enum(STOREFRONT_SWITCH_HOMES).optional().openapi({ description: "The homepage after the switch. Left out: the design the store last had there, else the merchant's own homepage once they wrote on it or added to it, else the template's." }), start: z.enum(STOREFRONT_START_IDS).optional().openapi({ description: "What the shop sells (a built-in template's start): the few values those goods need beyond the template's own. Left out: the template as it is." }), logo: storefrontLogoDrawingSchema.optional().openapi({ description: "How the store's logo is drawn, read from its pixels: the mean colour and share (0 to 1) of its dark and its light part, and whether the picture brings its own background. The header then takes a tone the logo is seen on. Left out: the template's own tone." }) }).strict()) },
  responses: {
    200: jsonResponse("The draft's new revision, what the switch did and the template's handles the store lacks", successEnvelope(themeDraftReceiptSchema.extend({ plan: templateSwitchPlanSchema, unresolved: z.array(themeUnresolvedHandleApiSchema).max(200) }))),
  },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const db = c.get("db");
  const installations = await listPluginInstallations(db);
  let choice: StorefrontTemplateChoice;
  let declaration: ThemeTemplateDeclaration | undefined;
  let unresolved: Array<z.infer<typeof themeUnresolvedHandleApiSchema>> = [];
  if ((STOREFRONT_TEMPLATE_IDS as readonly string[]).includes(body.template)) {
    choice = { kind: "core", key: body.template as StorefrontTemplateId, start: body.start };
  } else {
    const read = await readOfferedAppTemplate(db, body.template, installations);
    if (!read.ok && read.reason === "missing") throw new NotFoundError("No active app offers that template.");
    if (!read.ok) throw new AppError(422, "template_unavailable", `This template does not fit the store's theme: ${read.problem}`);
    choice = { kind: "app", key: body.template, theme: read.theme };
    declaration = read.declaration;
    unresolved = read.unresolved.slice(0, 200);
  }
  const switched = await switchThemeTemplate(db, choice, body.expectedDraftRevision, body.basePublishedRevision, requestActorId(c), {
    home: body.home,
    fromTheme: (template) => offeredAppTemplateTheme(db, template, installations),
    declaration,
    logo: body.logo,
  });
  return ok(c, {
    ...themeDraftReceipt({ revision: switched.revision, basePublishedRevision: switched.basePublishedRevision, updatedAt: switched.updatedAt }),
    plan: switched.plan,
    unresolved,
  });
});

// ─── Template updates ────────────────────────────────────────────────────────

/** Most items one page of a proposal lists, and the bytes they take; the dashboard reads the next page from `offset`. */
const TEMPLATE_UPDATE_PAGE_ITEMS = 200;
const TEMPLATE_UPDATE_PAGE_BYTES = 40 * 1024;
/** Most items one apply takes: a proposal is bounded by the template's parts. */
const TEMPLATE_UPDATE_TAKE_MAX = 2000;

/** The items from `offset` that fit one page (at least one, whatever its size), in order. */
function pageOf<Item>(items: readonly Item[], offset: number): Item[] {
  const listed: Item[] = [];
  let bytes = 0;
  for (const item of items.slice(offset, offset + TEMPLATE_UPDATE_PAGE_ITEMS)) {
    bytes += JSON.stringify(item).length;
    if (bytes > TEMPLATE_UPDATE_PAGE_BYTES && listed.length > 0) break;
    listed.push(item);
  }
  return listed;
}

const templateUpdateItemSchema = z.object({
  id: z.string().max(400),
  kind: z.enum(["improvement", "conflict"]),
  area: z.enum(["tokens", "blocks", "skins", "privatePages", "home", "layouts", "words"]),
  change: z.enum(["set", "add", "remove", "order"]),
  path: z.array(z.string().max(120)).max(12),
  mine: z.unknown().optional().openapi({ description: "The store's value now (absent: none); for `order`, the template sections' ids in the store's order." }),
  theirs: z.unknown().optional().openapi({ description: "The update's value (absent: it removes it); for `order`, the same ids in the update's order; for `words`, how many sentences it translates." }),
  replaces: z.string().max(40).optional().openapi({ description: "An added section that takes the place of one the update removes (a renamed id): that section's id." }),
}).openapi("ThemeTemplateUpdateItem");

/** Items the draft would not save with: they stay as the store has them. */
const templateUpdateLeftOutSchema = z.object({
  itemIds: z.array(z.string().max(400)).max(TEMPLATE_UPDATE_TAKE_MAX),
  reason: z.enum(["contrast", "full", "other"]).openapi({ description: "`contrast`: its colours can't be read beside the store's own; `full`: the homepage has no room for its section; `other`: it does not fit another way." }),
}).openapi("ThemeTemplateUpdateLeftOut");

const templateUpdateSchema = z.object({
  template: z.string().max(200),
  /** The release the draft stands on (null: compared with no base); the installed release. */
  from: z.string().max(80).nullable(),
  to: z.string().max(80),
  /** `recorded`: applied or updated here; `assumed`: the release installed before an update, the store kept no record of the apply; `none`: compared with no base. */
  base: z.enum(["recorded", "assumed", "none"]),
  improvements: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  digest: z.string().max(40),
  /** This page's items, from `offset`. */
  items: z.array(templateUpdateItemSchema).max(TEMPLATE_UPDATE_PAGE_ITEMS),
  offset: z.number().int().nonnegative(),
  /** Items after this page: read them from `offset + items.length`. */
  moreItems: z.number().int().nonnegative(),
  /** Improvements the draft would not save with: taking the update leaves them out. */
  leftOut: z.array(templateUpdateLeftOutSchema).max(20),
  draft: z.object({ revision: revisionSchema, basePublishedRevision: revisionSchema }),
}).openapi("ThemeTemplateUpdate");

const templateUpdateQuerySchema = z.object({
  compare: z.enum(["true", "false"]).optional(),
  offset: z.coerce.number().int().min(0).max(TEMPLATE_UPDATE_TAKE_MAX).optional(),
});

/** The update for the draft's app template, or null (no app template, no offer, nothing new). */
async function templateUpdateFor(db: Parameters<typeof readTemplateUpdateSources>[0], compare: boolean) {
  const workspace = await getThemeWorkspace(db);
  const key = workspace.draft.theme.apps?.template;
  if (!key) return null;
  const read = await readTemplateUpdateSources(db, key, workspace.draft.theme.apps?.templateRelease ?? null, { compare });
  return read.ok ? read : null;
}

app.openapi(createRoute({
  method: "get",
  path: "/theme/template-update",
  tags: ["Admin - Settings"],
  summary: "What the installed release of the draft's app template brings to the draft",
  description: "A three-way merge of the draft with the release it stands on and the installed release: `improvement` items change what the merchant never touched since; `conflict` items are where the merchant changed it too, and stay theirs unless taken. Null when the draft is on no app template, no active app offers it, or the draft stands on the installed release. `compare=true` sets the installed release against the draft with no base: every difference is the merchant's choice. One page of items at a time (`offset`). Nothing is written.",
  operationId: "dashboard.theme.template_update_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  // Template updates: an app's new release of the draft's template, merged with the merchant's work into the draft.
  agent: { limits: { response: 65_536 } },
  when: "Use when checking what a theme app's new release would change in the store's theme, item by item.",
  request: { query: templateUpdateQuerySchema },
  responses: { 200: jsonResponse("The update, or null", successEnvelope(z.object({ update: z.union([templateUpdateSchema, z.null()]) }))) },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const read = await templateUpdateFor(db, query.compare === "true");
  if (!read) return ok(c, { update: null });
  const proposal = await proposeThemeTemplateUpdate(db, read.sources);
  if (proposal.items.length === 0) return ok(c, { update: null });
  return ok(c, {
    update: {
      template: read.sources.key,
      from: read.from,
      to: read.to,
      base: read.sources.base === null ? "none" as const : read.assumed ? "assumed" as const : "recorded" as const,
      improvements: proposal.improvements,
      conflicts: proposal.conflicts,
      digest: proposal.digest,
      ...(() => {
        const offset = Math.min(query.offset ?? 0, proposal.items.length);
        const items = pageOf(proposal.items.map((item) => (item.area === "words" ? { ...item, theirs: Object.keys(item.theirs as object).length } : item)), offset);
        return { items, offset, moreItems: proposal.items.length - offset - items.length };
      })(),
      leftOut: proposal.leftOut.slice(0, 20),
      draft: proposal.draft,
    },
  });
});

app.openapi(createRoute({
  method: "post",
  path: "/theme/template-update",
  tags: ["Admin - Settings"],
  summary: "Take a template update's chosen changes into the draft (it goes live only when the draft is published)",
  description: "Takes the items in `take` into the draft (every other item stays the store's), keeps the draft it replaces as a restore point (reason `app`, naming the template) and lets the draft stand on the installed release, so the same update is not proposed again unless the draft is discarded or restored. An item the draft would not save with is left out and listed in `leftOut` with the reason; the rest is taken. `digest` is the proposal's the merchant reviewed: one that changed since is a conflict. `dryRun: true` writes nothing and answers what would be left out.",
  operationId: "dashboard.theme.template_update_apply",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { request: 65_536, response: 4096 } },
  when: "Use when taking a theme app update's changes (the improvements and the conflicts the merchant chose) into the theme draft.",
  request: {
    body: jsonBody(z.object({
      ...draftRevisionFields,
      digest: z.string().min(1).max(40),
      take: z.array(z.string().max(400)).min(1).max(TEMPLATE_UPDATE_TAKE_MAX).openapi({ description: "The items to take, improvements and conflicts alike; every other item stays the store's." }),
      dryRun: z.boolean().optional(),
      compare: z.boolean().optional(),
    }).strict()),
  },
  responses: {
    200: jsonResponse("The draft's revision (new unless a dry run), how many changes it took and which it left out", successEnvelope(themeDraftReceiptSchema.extend({ taken: z.number().int().nonnegative(), leftOut: z.array(templateUpdateLeftOutSchema).max(20) }))),
  },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const db = c.get("db");
  const read = await templateUpdateFor(db, body.compare === true);
  if (!read) throw new AppError(409, "theme_template_update_gone", "There is no theme update to take any more. Reload the page.");
  const saved = await applyThemeTemplateUpdate(db, read.sources, { digest: body.digest, take: body.take, dryRun: body.dryRun === true }, body.expectedDraftRevision, body.basePublishedRevision, requestActorId(c));
  return ok(c, { ...themeDraftReceipt({ revision: saved.revision, basePublishedRevision: saved.basePublishedRevision, updatedAt: saved.updatedAt }), taken: saved.taken, leftOut: saved.leftOut.slice(0, 20) });
});

// ─── Restore points ──────────────────────────────────────────────────────────

const restorePointSchema = z.object({
  id: z.string().max(40),
  reason: z.enum(["restore", "discard", "app", "template"]),
  /** The template a switch went to (`template`, `app`): a built-in id or `<app id>/<template id>`. */
  template: z.string().max(200).nullable(),
  draftRevision: z.number().int().positive(),
  createdBy: z.string().max(160).nullable(),
  createdByName: z.string().max(200).nullable(),
  createdAt: z.string().openapi({ format: "date-time" }),
}).openapi("ThemeRestorePoint");

app.openapi(createRoute({
  method: "get",
  path: "/theme/restore-points",
  tags: ["Admin - Settings"],
  summary: "List the theme draft's restore points, newest first",
  description: `The shared draft as it was just before each restore, discard or template switch replaced it (the newest ${THEME_RESTORE_POINT_LIMIT} are kept). Read one with \`document_get\` (\`source=restore-point\`), put it back with \`draft_snapshot_restore\`.`,
  operationId: "dashboard.theme.draft_snapshots_list",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { response: 16_384 } },
  when: "Use when listing the theme draft's restore points.",
  responses: { 200: jsonResponse("Restore points", successEnvelope(z.object({ restorePoints: z.array(restorePointSchema).max(THEME_RESTORE_POINT_LIMIT) }))) },
}), async (c) => {
  const points = await listThemeRestorePoints(c.get("db"));
  return ok(c, {
    restorePoints: points.map((point) => ({
      ...point,
      createdBy: point.createdBy?.slice(0, 160) ?? null,
      createdByName: point.createdByName?.slice(0, 200) ?? null,
      createdAt: themeIso(point.createdAt),
    })),
  });
});

app.openapi(createRoute({
  method: "post",
  path: "/theme/restore-point",
  tags: ["Admin - Settings"],
  summary: "Put a restore point back in the draft (it goes live only when the draft is published)",
  description: "The draft it replaces becomes a restore point too, so the restore can be undone. A point that names images deleted from Files since is refused with theme_version_images_missing; send withoutMissingImages to restore it without them.",
  operationId: "dashboard.theme.draft_snapshot_restore",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { response: 4096 } },
  when: "Use when putting a theme restore point back into the draft.",
  request: {
    body: jsonBody(z.object({
      ...draftRevisionFields,
      id: z.string().regex(/^themerp_[A-Za-z0-9_-]{4,32}$/),
      withoutMissingImages: z.boolean().optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("Theme revisions", successEnvelope(themeStatusSchema)) },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  return ok(c, boundedThemeStatus(await restoreThemeRestorePoint(
    c.get("db"), body.id, body.expectedDraftRevision, body.basePublishedRevision, actor,
    { withoutMissingImages: body.withoutMissingImages === true },
  )));
});

// ─── AI drafting ─────────────────────────────────────────────────────────────

/** What each section type is for, in a line the model reads beside its settings. */
const SECTION_PURPOSE: Record<(typeof STOREFRONT_SECTION_RENDERERS)[number], string> = {
  hero: "A banner slider at the top of a page. Each slide needs an image (a media id from Files), so leave slides empty when you have none.",
  "usp_strip": "A strip of short selling points (delivery, returns, payment), from the store's delivery facts or the merchant's own.",
  "category_tiles": "Tiles that link to the store's categories (category ids).",
  collections: "Rows of products from collections (collection ids).",
  "product_rail": "A scrolling row of products from a source (newest, on sale, popular, a category or a collection).",
  "product_grid": "A grid of products from a source.",
  "deal_block": "A flash-sale row of products, with a countdown to a real promotion's end.",
  "product_tabs": "Two to four tabs, each a product source.",
  lookbook: "A lifestyle photo beside a grid of products.",
  banner: "One campaign banner: heading, text, optional image and button.",
  "shop_by": "Image cards that each link somewhere (each needs an image).",
  "banner_mosaic": "A mosaic of linked promo images (each needs an image).",
  "brand_wall": "The store's brands as a wall or rail.",
  editorial: "Words: rich text, image with text, columns or testimonials.",
  faq: "Questions and answers.",
  specifications: "Product details as label and value rows, optionally connected to the product's custom fields.",
  "utility_cards": "Small link cards (track an order, contact us).",
  "endless_grid": "A long grid of the newest products that keeps loading.",
  video: "One YouTube or Vimeo video, as its link, with an optional cover image; leave the link empty when you have none.",
  "seo_text": "Long copy below everything, for search engines and readers.",
  "recently_viewed": "The products this buyer viewed (filled in their browser).",
  objects: "The published entries of one content type (an FAQ, a size chart, store locations): a content type id from Content types; leave it empty when you have none.",
  newsletter: "A signup: phone always, e-mail as chosen, optional WhatsApp.",
};

/** Most sections one AI draft returns. */
const AI_DRAFT_SECTIONS_MAX = 8;

/**
 * The JSON Schema of a draft: `{ sections, note }`, each section one of the
 * types a page may use with that type's settings schema. The AI port is
 * general (`generate`); this schema and the instructions make it a section
 * drafter, and the answer is validated against the theme's own schemas.
 */
function aiDraftSchema(limit: number): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["sections"],
    properties: {
      sections: {
        type: "array",
        maxItems: limit,
        items: {
          anyOf: STOREFRONT_SECTION_RENDERERS.map((type) => ({
            type: "object",
            description: SECTION_PURPOSE[type],
            additionalProperties: false,
            required: ["type", "settings"],
            properties: {
              type: { const: type },
              settings: z.toJSONSchema(STOREFRONT_SECTION_REGISTRY[type].settings, { unrepresentable: "any" }),
            },
          })),
        },
      },
      note: { type: "string", maxLength: 500, description: "One short line for the merchant: what the draft did and what to check." },
    },
  };
}

const AI_PAGE_NAMES = { home: "the homepage", landing: "a landing page", product: "product pages", collection: "category and collection pages", cart: "the cart page", page: "content pages", post: "blog posts" } as const;

function aiDraftInstructions(page: keyof typeof AI_PAGE_NAMES, limit: number): string {
  return [
    `Draft at most ${limit} storefront sections for ${AI_PAGE_NAMES[page]} of an online store, from the merchant's words.`,
    "Answer with one JSON value that matches the schema: each section is a `type` and its `settings`.",
    "Write every word in the language the request names. Use only facts the merchant gave; never invent prices, discounts, deadlines, reviews or contact details.",
    "Images, products, categories and collections are ids you do not have: leave image fields empty or choose a section that needs none, and use product sources such as newest or on sale.",
  ].join("\n");
}

const aiDraftValueSchema = z.object({
  sections: z.array(z.record(z.string(), z.unknown())).max(AI_DRAFT_SECTIONS_MAX),
  note: z.string().max(500).optional(),
});

const aiPageSchema = z.enum(["home", "landing", ...STOREFRONT_PAGE_TEMPLATES]);

app.openapi(createRoute({
  method: "post",
  path: "/theme/ai-draft",
  tags: ["Admin - Settings"],
  summary: "Draft theme sections from the merchant's words with an app's AI provider",
  description: `Scalius has no built-in AI and no model key: an app's AI provider (the general \`generate\` port) drafts against the section schemas. Returns up to ${AI_DRAFT_SECTIONS_MAX} sections, each validated against the theme's section schemas and marked as an AI draft; invalid ones are left out and counted. Nothing is saved: the editor adds them to its unsaved draft.`,
  operationId: "dashboard.theme.ai_draft_create",
  // Drafting changes nothing until the editor saves, but only an editor may ask (it calls the merchant's AI app).
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { openWorld: true, limits: { response: 65_536 } },
  when: "Use when drafting theme sections from the merchant's words with an app's AI provider.",
  request: {
    body: jsonBody(z.object({
      providerId: z.string().min(3).max(120),
      prompt: z.string().trim().min(1).max(AI_GENERATE_PROMPT_MAX),
      page: aiPageSchema,
      locale: z.string().regex(/^[a-z]{2}$/).default("en"),
      limit: z.number().int().min(1).max(AI_DRAFT_SECTIONS_MAX).default(3),
    }).strict()),
  },
  responses: {
    200: jsonResponse("Drafted sections", successEnvelope(z.object({
      sections: storefrontSectionListApiSchema,
      /** Sections the provider returned that were not valid sections of this theme. */
      rejected: z.number().int().nonnegative(),
      note: z.string().max(500).nullable(),
    }))),
  },
}), async (c) => {
  const input = c.req.valid("json");
  const choice = await resolveAppProvider(requestAppProviders(c), "ai", input.providerId);
  if (!choice.provider) throw new ValidationError(choice.issue);
  // Loaded only when someone drafts: a store without an AI app never runs it.
  const { AiGenerateError, generateStructured } = await import("@scalius/core/integrations/ai-generate");
  let value: z.output<typeof aiDraftValueSchema>;
  try {
    value = await generateStructured(choice.provider, {
      purpose: "theme.sections",
      instructions: aiDraftInstructions(input.page, input.limit),
      prompt: input.prompt,
      locale: input.locale,
      schema: aiDraftValueSchema,
      jsonSchema: aiDraftSchema(input.limit),
      signal: c.req.raw.signal,
    });
  } catch (error) {
    if (error instanceof AiGenerateError) throw new ValidationError(error.message, { code: `ai_${error.reason}` });
    throw error;
  }
  // Every section is checked against the theme's own schemas; one that fails is left out and counted.
  const accepted = acceptDraftedSections(value.sections.slice(0, input.limit), []);
  if (accepted.sections.length === 0) {
    throw new ValidationError(`${choice.provider.label} returned nothing this theme can show. Try other words.`, { code: "ai_invalid_output" });
  }
  return ok(c, { sections: accepted.sections, rejected: accepted.rejected, note: value.note ?? null });
});

app.openapi(createRoute({
  method: "get",
  path: "/theme/ai-providers",
  tags: ["Admin - Settings"],
  summary: "The AI providers of active apps (the theme editor's Draft with AI)",
  description: "Scalius has no built-in AI provider: an app provides one. Empty when no active app does; agents connected to the store can draft sections with `draft_sections` instead.",
  operationId: "dashboard.theme.ai_providers_list",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  // An agent drafts sections itself (draft_sections); the merchant's AI app is reachable too.
  when: "Use when asked which AI providers can draft theme sections.",
  responses: {
    200: jsonResponse("Providers", successEnvelope(z.object({ items: z.array(z.object({ id: z.string(), name: z.string(), appName: z.string(), appId: z.string() })) }))),
  },
}), async (c) => {
  const installations = await listActiveProviderPlugins(c.get("db"), "ai");
  const items = installations.flatMap((installation) => installation.manifest.providers
    .filter((provider) => provider.kind === "ai")
    .map((provider) => ({ id: qualifiedProviderId(installation.pluginId, provider.id), name: provider.name, appName: installation.manifest.name, appId: installation.pluginId })));
  return ok(c, { items });
});

// ─── Drafted sections (agents) ───────────────────────────────────────────────

const draftScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("home") }).strict(),
  z.object({ kind: z.literal("landing"), slug: storefrontLandingSlugSchema }).strict(),
  z.object({ kind: z.literal("template"), template: z.enum(STOREFRONT_PAGE_TEMPLATES), region: z.enum(["before", "after"]), layout: storefrontLayoutIdSchema.optional() }).strict(),
]);

app.openapi(createRoute({
  method: "post",
  path: "/theme/draft-sections",
  tags: ["Admin - Settings"],
  summary: "Add drafted sections to the shared theme draft (an AI's draft for the merchant to review)",
  description: `Adds up to ${THEME_DRAFT_SECTIONS_MAX} sections to a page of the shared draft: the homepage, a landing page, or a template before or after its fixed part (a kind's default layout, or the one \`layout\` names), after \`afterId\` or at the end. Each is \`{ type, settings }\` from the section registry (read the draft with \`document_get\` to see the shapes); invalid ones are left out and counted, app sections are not accepted. The sections are marked as AI drafts until someone opens them in the editor, and the publish summary names them. Nothing goes live until someone publishes.`,
  operationId: "dashboard.theme.draft_sections",
  permission: PERMISSIONS.SETTINGS_THEME_EDIT,
  agent: { revision: "required", limits: { request: 65_536, response: 4096 } },
  when: "Use when adding drafted sections to the theme draft for the merchant to review.",
  request: {
    body: jsonBody(z.object({
      ...draftRevisionFields,
      scope: draftScopeSchema,
      afterId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).nullable().optional(),
      sections: z.array(z.record(z.string(), z.unknown())).min(1).max(THEME_DRAFT_SECTIONS_MAX),
    }).strict()),
  },
  responses: {
    200: jsonResponse("Sections drafted", successEnvelope(themeDraftReceiptSchema.extend({
      added: z.array(z.string()).max(THEME_DRAFT_SECTIONS_MAX),
      rejected: z.number().int().nonnegative(),
    }))),
  },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  const actor = requestActorId(c);
  const result = await draftThemeSections(
    c.get("db"),
    { scope: body.scope, sections: body.sections, afterId: body.afterId ?? null },
    body.expectedDraftRevision,
    body.basePublishedRevision,
    actor,
  );
  return ok(c, {
    revision: result.revision,
    basePublishedRevision: result.basePublishedRevision,
    updatedAt: result.updatedAt && themeIso(result.updatedAt),
    added: result.added,
    rejected: result.rejected,
  });
});

export { app as themeBuilderRoutes };
