// apps/api/src/routes/admin/settings/platform.ts
// Settings > Store details > Web addresses: the deployment's public origins.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import type { Context } from "hono";
import { getPlatformSettingsDocument, platformDocument, savePlatformSettings } from "@scalius/core/modules/platform";
import { settingsMirror } from "@scalius/core/settings-store";
import {
  type PlatformConfig,
  IDENTITY_HANDOFF_CLAIM_MAX_LENGTH,
  PLATFORM_CORS_ORIGINS_MAX_COUNT,
  PLATFORM_URL_KEYS,
  PLATFORM_URL_MAX_LENGTH,
  SIGN_IN_SERVICE_NAME_MAX_LENGTH,
  dashboardBasePathFromUrl,
  getPlatformConfigReadiness,
  normalizeDashboardUrl,
} from "@scalius/shared/platform-config";
import { checkOutboundUrl } from "@scalius/shared/outbound-url";
import { ConflictError } from "@scalius/core/errors";
import { providerFetch } from "@scalius/core/integrations/provider-fetch";

import { dashboardAnswersAt } from "../../../dashboard/address-proof";
import { requestStaffUser, requireStoreOwner } from "../request-actor";
import { ok } from "../../../utils/api-response";
import { fixedByHostSchema, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { readinessSchema } from "../../../schemas/readiness";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const identityHandoffSchema = z.object({
  enabled: z.boolean(),
  issuer: z.string().max(IDENTITY_HANDOFF_CLAIM_MAX_LENGTH),
  audience: z.string().max(IDENTITY_HANDOFF_CLAIM_MAX_LENGTH),
  jwksUrl: z.string().max(PLATFORM_URL_MAX_LENGTH),
  localLoginDisabled: z.boolean(),
  name: z.string().max(SIGN_IN_SERVICE_NAME_MAX_LENGTH).openapi({ description: "What staff read of the sign-in service: \"Sign in with {name}\". Optional." }),
  signInUrl: z.string().max(PLATFORM_URL_MAX_LENGTH).openapi({ description: "The https address where signing in begins; the dashboard's sign-in page opens it with `return`, the page wanted. Empty: passwords only." }),
});

const platformSettingsSchema = z.object({
  storefrontUrl: z.string().max(PLATFORM_URL_MAX_LENGTH),
  apiUrl: z.string().max(PLATFORM_URL_MAX_LENGTH),
  dashboardUrl: z.string().max(PLATFORM_URL_MAX_LENGTH),
  mediaUrl: z.string().max(PLATFORM_URL_MAX_LENGTH),
  customerAuthCookieDomain: z.string().max(253),
  corsAllowedOrigins: z.array(z.string().max(PLATFORM_URL_MAX_LENGTH)).max(PLATFORM_CORS_ORIGINS_MAX_COUNT),
  /** Opt-in automation contracts (issue #358). Off by default. */
  setupTokenRequired: z.boolean(),
  identityHandoff: identityHandoffSchema,
});

const platformSettingsResponseSchema = platformSettingsSchema.extend({
  revision: z.number().int().nonnegative(),
  readiness: readinessSchema.extend({
    /** Typed extra: exactly which platform origins are still unset. */
    missing: z.array(z.enum(PLATFORM_URL_KEYS)),
  }),
  /** Origins the current request resolved, including local development defaults. */
  effective: z.object({
    storefrontUrl: z.string(),
    apiUrl: z.string(),
    dashboardUrl: z.string(),
    mediaUrl: z.string(),
  }),
  /** Runtime base path ("" at a host root) derived from the stored dashboard URL. */
  dashboardBasePath: z.string(),
  fixed: fixedByHostSchema,
});

const updatePlatformSettingsSchema = platformSettingsSchema
  .partial()
  .extend({
    identityHandoff: identityHandoffSchema.partial().optional(),
    expectedRevision: z.number().int().nonnegative(),
  });

function respond(
  c: Context<{ Bindings: Env }>,
  { value: stored, revision }: { value: PlatformConfig; revision: number },
) {
  const effective = c.env.PLATFORM_CONFIG;
  return ok(c, {
    ...stored,
    revision,
    readiness: getPlatformConfigReadiness(stored),
    effective: {
      storefrontUrl: effective?.storefrontUrl ?? stored.storefrontUrl,
      apiUrl: effective?.apiUrl ?? stored.apiUrl,
      dashboardUrl: effective?.dashboardUrl ?? stored.dashboardUrl,
      mediaUrl: effective?.mediaUrl ?? stored.mediaUrl,
    },
    dashboardBasePath: dashboardBasePathFromUrl(stored.dashboardUrl),
    fixed: platformDocument.fixedByHost(),
  });
}

const getPlatformRoute = createRoute({
  method: "get",
  path: "/platform",
  tags: ["Admin - Settings"],
  summary: "Get platform origins",
  operationId: "dashboard.settings.platform_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  // Internal: CORS origins, the customer cookie domain, identity handoff and
  // setup readiness are the dashboard's own wiring, not app data. Apps read the
  // store's public address through `ctx.store.url`.
  agent: { stability: "internal", limits: { request: 16_384, response: 16_384 } },
  when: "Use when reading the store's web addresses (storefront, dashboard, API origins).",
  responses: { 200: jsonResponse("Platform origins", successEnvelope(platformSettingsResponseSchema)) },
});

app.openapi(getPlatformRoute, async (c) => {
  return respond(c, await getPlatformSettingsDocument(c.get("db")));
});

const updatePlatformRoute = createRoute({
  method: "put",
  path: "/platform",
  tags: ["Admin - Settings"],
  summary: "Save platform origins",
  operationId: "dashboard.settings.platform_update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  // Public origins, CORS, cookie domain and identity handoff decide who can
  // sign in: the same tier as email delivery and the team.
  agent: { revision: "required", risk: "security", limits: { request: 16_384, response: 16_384 } },
  when: "Use when changing the store's web addresses (storefront domain).",
  request: { body: jsonBody(updatePlatformSettingsSchema) },
  responses: { 200: jsonResponse("Platform origins saved", successEnvelope(platformSettingsResponseSchema)) },
  errors: [409],
});

type PlatformPatch = Omit<z.infer<typeof updatePlatformSettingsSchema>, "expectedRevision">;

/**
 * Staff change the store address only. Everything else here decides who can
 * sign in (single sign-on can name the store owner), where staff reset and
 * invite links open, or which sites the API trusts, so a change to it is the
 * owner's; sent back as it is saved, it is left out of the write.
 */
async function staffPlatformPatch(c: Context<{ Bindings: Env }>, { storefrontUrl, ...rest }: PlatformPatch): Promise<PlatformPatch> {
  const { value } = await getPlatformSettingsDocument(c.get("db"));
  const same = (sent: unknown, saved: unknown) => JSON.stringify(sent) === JSON.stringify(saved);
  const { identityHandoff = {}, ...fields } = rest;
  const unchanged = Object.entries(fields).every(([key, sent]) => same(sent, value[key as keyof PlatformConfig]))
    && Object.entries(identityHandoff).every(([key, sent]) => same(sent, value.identityHandoff[key as keyof typeof identityHandoff]));
  if (!unchanged) requireStoreOwner(c, "Only the store owner can change sign-in, connected sites and the dashboard, API and media addresses.");
  return storefrontUrl === undefined ? {} : { storefrontUrl };
}

/**
 * Only the saved dashboard address serves the dashboard and signs staff in,
 * so a new one must open this store's dashboard before it takes over. An
 * empty one closes no door, and a malformed one is the save's to refuse.
 */
async function requireAnsweringDashboard(c: Context<{ Bindings: Env }>, dashboardUrl: string | undefined): Promise<void> {
  const next = normalizeDashboardUrl(dashboardUrl?.trim());
  if (!next || next === (await getPlatformSettingsDocument(c.get("db"))).value.dashboardUrl) return;
  if (await dashboardAnswersAt(next, c.req.url, c.env, c.req.raw.signal)) return;
  throw new ConflictError(
    `${next} does not open this store's dashboard, so it was not saved: staff could no longer sign in. Connect the domain to the API Worker first.`,
    undefined,
    "dashboard_address_unproven",
  );
}

app.openapi(updatePlatformRoute, async (c) => {
  const { expectedRevision, ...body } = c.req.valid("json");
  const patch = requestStaffUser(c)?.isSuperAdmin ? body : await staffPlatformPatch(c, body);
  await requireAnsweringDashboard(c, patch.dashboardUrl);
  const saved = await savePlatformSettings(c.get("db"), patch, settingsMirror(c.env), { expectedRevision });

  return respond(c, saved);
});

/** The reachability check's deadline: long enough for a cold store, short enough for a settings screen. */
const STOREFRONT_CHECK_TIMEOUT_MS = 5_000;

const storefrontCheckRoute = createRoute({
  method: "post",
  path: "/platform/storefront-check",
  tags: ["Admin - Settings"],
  summary: "Check that the saved store address answers",
  description: "Asks the saved storefront URL's /health from the API (5 s, no redirect followed). `reachable` is null when the address is not a public https address the API may call.",
  operationId: "dashboard.settings.platform_storefront_check",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  // A probe of the saved store address for the dashboard's own warning: no store data.
  agent: { stability: "internal", limits: { request: 1024, response: 1024 } },
  when: "Use when checking that the saved storefront address answers.",
  responses: { 200: jsonResponse("Whether the store address answered", successEnvelope(z.object({ url: z.string(), reachable: z.boolean().nullable() }))) },
});

/** Whether the store answers at its saved address: from the API, so no browser policy or CORS blurs it. A redirect is an answer, never followed. */
async function storefrontAnswers(url: string, signal: AbortSignal): Promise<boolean | null> {
  const target = checkOutboundUrl(url);
  if (!target.ok) return null;
  try {
    const response = await providerFetch(new URL("/health", target.url), { redirect: "manual" }, { timeoutMs: STOREFRONT_CHECK_TIMEOUT_MS, signal });
    await response.body?.cancel().catch(() => undefined);
    return response.status < 500;
  } catch {
    return false;
  }
}

app.openapi(storefrontCheckRoute, async (c) => {
  const { value } = await getPlatformSettingsDocument(c.get("db"));
  return ok(c, { url: value.storefrontUrl, reachable: await storefrontAnswers(value.storefrontUrl, c.req.raw.signal) });
});

export { app as platformSettingsRoutes };
