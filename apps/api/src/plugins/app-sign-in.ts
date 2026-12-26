// A device's sign-in to one app, on the wire: which apps take one, the key
// behind the codes, and the check that turns a device's token into the person
// it acts as on that app's `external` admin routes. The rows and their life
// are core's (core/auth/app-sign-ins.ts).
//
// The token is its own kind of credential, read here and nowhere else: every
// other route, another app's and the MCP endpoint included, sees a bearer
// value it does not know.
import type { MiddlewareHandler } from "hono";
import type { Database } from "@scalius/database/client";
import { isAppSignInToken, readAppSignIn } from "@scalius/core/auth/app-sign-ins";
import { getUserPermissions } from "@scalius/core/auth/rbac/helpers";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { requireRoutePermission, routeRuleAllows } from "@scalius/core/auth/rbac/route-permissions";
import { getActivePluginInstallation } from "@scalius/core/modules/plugins";
import { pendingAdminAuthStep } from "@scalius/shared/admin-auth-step";
import type { PluginManifest } from "@scalius/shared/plugins";
import { APP_SIGN_IN_PURPOSE, deriveRuntimeSecret, readMasterSecret, type MasterSecretEnvironment } from "@scalius/shared/runtime-secrets";
import { getBearerToken } from "../agent-access/pat";
import { ForbiddenError, RateLimitError, ServiceUnavailableError, UnauthorizedError } from "../utils/api-error";
import { getTrustedClientIp } from "../utils/client-ip";
import { isWithinRateLimit, RATE_LIMIT_WINDOW_SECONDS } from "../utils/rate-limit";
import { routedApiPath } from "../utils/routed-path";
import { staffInApp } from "./staff-in-app";

/** Calls a minute with a device's token, per client address: a busy counter's, and a bound on guesses that read a row. */
const DEVICE_CALLS_PER_MINUTE = 600;

/** The key behind the codes and tokens, derived from the store's master secret under its own label. */
export async function appSignInKey(env: Env): Promise<string> {
  const master = readMasterSecret(env as unknown as MasterSecretEnvironment);
  if (!master) throw new ServiceUnavailableError("Signing in a device is not set up on this store");
  return deriveRuntimeSecret(master, APP_SIGN_IN_PURPOSE);
}

/** Whether an app opens any admin route to its own devices outside the dashboard. */
export const takesDevices = (manifest: Pick<PluginManifest, "routes">): boolean => manifest.routes.admin.some((route) => route.external);

/**
 * The name of an app that is on and takes signed-in devices; null for every
 * other id. With the permissions of the person a device would act as: also
 * null for an app whose device routes are all closed to them.
 */
export async function deviceAppName(db: Database, pluginId: string, permissions?: ReadonlySet<string>): Promise<string | null> {
  const installation = await getActivePluginInstallation(db, pluginId);
  if (!installation?.grant || !takesDevices(installation.manifest)) return null;
  if (permissions && !permissions.has(PERMISSIONS.APPS_VIEW)) {
    const staff = staffInApp(installation, permissions);
    if (!installation.manifest.routes.admin.some((route) => route.external && route.methods.some((method) => staff.opens(route, method)))) return null;
  }
  return installation.manifest.name;
}

/** The device's token a request carries, if it carries one. */
export function appSignInTokenOf(authorization: string | undefined): string | null {
  const token = getBearerToken(authorization);
  return isAppSignInToken(token) ? token : null;
}

/**
 * On an app's admin routes: a device's token stands in for the dashboard
 * session. The person's state and permissions are read on every call, as a
 * session's are. A request without such a token goes on to the dashboard's
 * own checks (`unlessAppSignIn`).
 */
export const appSignInAuth: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const token = appSignInTokenOf(c.req.header("Authorization"));
  if (!token) return next();
  if (c.req.header("Cookie")?.trim()) throw new ForbiddenError("A cookie and a device's sign-in cannot be combined");
  if (!(await isWithinRateLimit(c.env, "RL_STANDARD", "app-sign-in-use", getTrustedClientIp(c), DEVICE_CALLS_PER_MINUTE))) {
    throw new RateLimitError("Too many requests. Try again in a minute.", RATE_LIMIT_WINDOW_SECONDS);
  }
  const db = c.get("db") as Database;
  const signIn = await readAppSignIn(db, token);
  if (!signIn || signIn.pluginId !== c.req.param("pluginId")) {
    throw new UnauthorizedError("This device is not signed in to this app. Sign it in again.");
  }
  const { person } = signIn;
  // Its person proved two steps to allow it; a set-up the store asks of them since then comes first.
  if (pendingAdminAuthStep(person, { twoFactorVerified: true })) {
    throw new ForbiddenError("The person this device acts as must finish their account set-up in the dashboard first");
  }
  const rule = requireRoutePermission(routedApiPath(c), c.req.method);
  const permissions = await getUserPermissions(db, person.id, person.isSuperAdmin);
  if (!routeRuleAllows(rule, permissions, { anyAdmin: false })) throw new ForbiddenError("You do not have permission to perform this action");
  c.set("appSignIn", true);
  c.set("user", { id: person.id, name: person.name, email: person.email, role: "admin", isSuperAdmin: person.isSuperAdmin });
  c.set("adminPermissions", permissions);
  await next();
};

/** A dashboard check that a device's token already stood in for. */
export function unlessAppSignIn(check: MiddlewareHandler): MiddlewareHandler {
  return (c, next) => (c.get("appSignIn") ? next() : check(c, next));
}
