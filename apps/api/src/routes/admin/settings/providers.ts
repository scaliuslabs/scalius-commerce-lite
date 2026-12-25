// The app providers of one port (`GET /admin/settings/providers?kind=`), for
// the settings page that offers that port's built-in providers: each
// installed app's provider with the same readiness the port's callers check
// (the app is active, approved for the port, runnable here, its settings
// complete and its secrets readable), and a test-connection action that runs
// the app's `testConnection` operation through the plugin host. Credentials
// stay in the app's own settings (encrypted, masked); nothing here reads or
// returns them.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { listPluginInstallations, type PluginInstallation } from "@scalius/core/modules/plugins";
import {
  PROVIDER_KINDS,
  parseQualifiedProviderId,
  providerErrorOf,
  qualifiedProviderId,
  type ProviderKind,
} from "@scalius/shared/plugins/providers/kinds";
import { declaredProviderOperations } from "@scalius/shared/plugins/providers";
import { appTextIn } from "@scalius/shared/plugins/reader-text";
import { pluginFeatureOwners } from "@scalius/shared/plugins/features";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { canUseProviderPort } from "@scalius/core/auth/rbac/provider-permissions";
import { ForbiddenError, NotFoundError, ValidationError } from "../../../utils/api-error";
import { ok } from "../../../utils/api-response";
import { jsonResponse, successEnvelope } from "../../../schemas/responses";
import { readAppProviderSettings, requestProviderRuntime } from "../../../plugins/providers/runtime";
import { pluginAssetUrl, providerIconUrl } from "../../../plugins/listing";
import { providerConnectionSchema } from "../../../schemas/app-settings";
import { failedConnectionTest, providerConnections, recordProviderConnectionTest } from "../../../plugins/provider-connection";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const appProviderSchema = z.object({
  /** `<plugin id>:<provider id>`: what the port's settings store and orders record. */
  id: z.string(),
  kind: z.enum(PROVIDER_KINDS),
  pluginId: z.string(),
  appName: z.string(),
  /** Same-origin address of the app's icon, shown beside the method (null: the app has none). */
  appIcon: z.string().nullable(),
  /** Same-origin address of the provider's own mark (a pack's couriers are different brands), else the app's icon. */
  icon: z.string().nullable(),
  name: z.string(),
  /** The port's optional operations the app implements. */
  operations: z.array(z.string()),
  canTestConnection: z.boolean(),
  readiness: z.object({
    configured: z.boolean(),
    enabled: z.boolean(),
    usable: z.boolean(),
    missingFields: z.array(z.string()),
    credentialErrors: z.array(z.string()),
    blockedReason: z.string().optional(),
  }),
  environment: z.enum(["test", "live", "unknown"]),
  connection: providerConnectionSchema,
});

/** A service an installed app offers for the port with its feature still off: named where it would be used, and turned on there. */
const switchedOffServiceSchema = z.object({
  /** `<plugin id>:<provider id>`, as it lists once on. */
  id: z.string(),
  pluginId: z.string(),
  appName: z.string(),
  featureId: z.string(),
  /** The app itself runs: only its feature is off. */
  appActive: z.boolean(),
  name: z.string(),
  icon: z.string().nullable(),
});

function switchedOffServices(installations: readonly PluginInstallation[], kind: ProviderKind): Array<z.infer<typeof switchedOffServiceSchema>> {
  return installations.flatMap((installation) => {
    const declared = installation.declaredManifest;
    const owners = pluginFeatureOwners(declared).providers;
    return declared.providers.flatMap((provider) => {
      const featureId = owners.get(provider.id);
      if (provider.kind !== kind || !featureId || installation.features.includes(featureId)) return [];
      return [{
        id: qualifiedProviderId(installation.pluginId, provider.id),
        pluginId: installation.pluginId,
        appName: declared.name,
        featureId,
        appActive: installation.status === "active",
        name: provider.name,
        icon: providerIconUrl(installation.pluginId, declared, provider.id, installation.bundleSha256),
      }];
    });
  });
}

/** Every installed app's providers of a port, the installations in plugin id order. */
function appProvidersOf(installations: readonly PluginInstallation[], kind: ProviderKind) {
  return installations
    .flatMap((installation) => installation.manifest.providers
      .filter((declaration) => declaration.kind === kind)
      .map((declaration) => ({ installation, declaration })));
}

const listRoute = createRoute({
  method: "get",
  path: "/providers",
  operationId: "dashboard.settings_providers.list",
  // App providers are offered on the settings pages of their port and answer
  // to that port's built-in permissions (provider-permissions.ts): the route
  // admits any of them, the handler checks the port asked for.
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_VIEW, PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW, PERMISSIONS.TAXES_VIEW, PERMISSIONS.SETTINGS_MARKETS_EDIT] },
  agent: { limits: { request: 16_384, response: 65_536 } },
  when: "Use when listing the installed app providers of one kind (courier, email, SMS, tax...) and whether each is ready; empty means no app for it is installed.",
  tags: ["Admin - Settings"],
  summary: "List the app providers of a port with their readiness",
  request: { query: z.object({ kind: z.enum(PROVIDER_KINDS) }) },
  responses: {
    200: jsonResponse("App providers", successEnvelope(z.object({
      providers: z.array(appProviderSchema),
      switchedOff: z.array(switchedOffServiceSchema).openapi({ description: "The port's services in installed apps whose feature is off (turned on with dashboard.apps.feature_enable)." }),
    }))),
  },
});

app.openapi(listRoute, async (c) => {
  const { kind } = c.req.valid("query");
  // The same permission that reads this port's built-in providers.
  if (!canUseProviderPort(c.get("adminPermissions"), kind, "view")) {
    throw new ForbiddenError("You do not have permission to view these providers.");
  }
  const runtime = requestProviderRuntime(c);
  const encryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
  const db = c.get("db");
  const installations = await listPluginInstallations(db);
  const providers = await Promise.all(appProvidersOf(installations, kind)
    .map(async ({ installation, declaration }) => {
      const [settings, connections] = await Promise.all([
        readAppProviderSettings(runtime, installation, declaration, encryptionKey),
        providerConnections(db, installation, [declaration], runtime.language),
      ]);
      const operations = declaredProviderOperations(declaration);
      const configured = settings.missingFields.length === 0 && settings.credentialErrors.length === 0;
      return {
        id: qualifiedProviderId(installation.pluginId, declaration.id),
        kind,
        pluginId: installation.pluginId,
        appName: installation.manifest.name,
        appIcon: installation.manifest.icon ? pluginAssetUrl(installation.pluginId, "icon", installation.bundleSha256) : null,
        icon: providerIconUrl(installation.pluginId, installation.manifest, declaration.id, installation.bundleSha256),
        name: declaration.name,
        operations: [...operations],
        canTestConnection: operations.includes("testConnection"),
        readiness: {
          configured,
          enabled: settings.enabled,
          usable: configured && settings.enabled,
          missingFields: settings.missingFields,
          credentialErrors: settings.credentialErrors,
          ...(settings.blockedReason ? { blockedReason: settings.blockedReason } : {}),
        },
        environment: settings.environment,
        connection: connections.get(qualifiedProviderId(installation.pluginId, declaration.id))!,
      };
    }));
  return ok(c, { providers, switchedOff: switchedOffServices(installations, kind) });
});

const testRoute = createRoute({
  method: "post",
  path: "/providers/{id}/test",
  operationId: "dashboard.settings_providers.test",
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_EDIT, PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT, PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT, PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW, PERMISSIONS.TAXES_MANAGE, PERMISSIONS.SETTINGS_MARKETS_EDIT] },
  agent: { risk: "security", openWorld: true, limits: { request: 16_384, response: 8192 } },
  when: "Use when checking an app provider's connection.",
  tags: ["Admin - Settings"],
  summary: "Test an app provider's connection",
  request: { params: z.object({ id: z.string().max(160) }) },
  responses: {
    200: jsonResponse("The provider's answer", successEnvelope(z.object({
      ok: z.boolean(),
      message: z.string(),
      timedOut: z.boolean().optional().openapi({ description: "True when the provider gave no answer in time (nothing in the answer to fix)." }),
    }))),
  },
});

app.openapi(testRoute, async (c) => {
  const id = c.req.valid("param").id;
  const parsed = parseQualifiedProviderId(id);
  if (!parsed) throw new ValidationError("Name an app provider as <plugin id>:<provider id>.");
  const installations = await listPluginInstallations(c.get("db"));
  const installation = installations.find((candidate) => candidate.pluginId === parsed.pluginId);
  const declaration = installation?.manifest.providers.find((candidate) => candidate.id === parsed.providerId);
  if (!installation || !declaration) throw new NotFoundError("This app provider is not installed.");
  // The same permission that tests or saves this port's built-in providers.
  if (!canUseProviderPort(c.get("adminPermissions"), declaration.kind, "manage")) {
    throw new ForbiddenError("You do not have permission to test this provider.");
  }
  if (!declaredProviderOperations(declaration).includes("testConnection")) {
    throw new ValidationError(`${declaration.name} does not offer a connection test.`);
  }
  const runtime = requestProviderRuntime(c);
  const settings = await readAppProviderSettings(runtime, installation, declaration, getCredentialEncryptionKey(c.env as Record<string, unknown>));
  // Never call an app that could not run its real operations either.
  if (!settings.enabled || settings.missingFields.length > 0 || settings.credentialErrors.length > 0) {
    return ok(c, { ok: false, message: settings.blockedReason ?? `${declaration.name} is not ready.` });
  }
  try {
    const host = await runtime.host();
    const result = await host.invokeProvider(installation, declaration.kind, declaration.id, "testConnection", {});
    await recordProviderConnectionTest(c.get("db"), installation, declaration, result);
    return ok(c, { ok: result.ok, message: appTextIn(result.message, runtime.language) });
  } catch (error) {
    const failure = providerErrorOf(error);
    if (!failure) throw error;
    // The host masks provider messages: they are merchant-safe.
    const outcome = failedConnectionTest(failure);
    await recordProviderConnectionTest(c.get("db"), installation, declaration, outcome);
    return ok(c, { ...outcome, message: failure.message });
  }
});

export { app as appProviderSettingsRoutes };
