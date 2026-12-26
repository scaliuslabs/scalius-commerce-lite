// Whose authority a staff, role or permission write delegates.
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { getUserPermissions, isSuperAdmin } from "@scalius/core/auth/rbac/helpers";
import { user } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { appOfPermission, appPermission } from "@scalius/core/auth/rbac/app-rights";
import { effectivePluginPermissions, getPluginInstallation, type PluginInstallation } from "@scalius/core/modules/plugins";
import { PLUGIN_SCOPES } from "@scalius/shared/plugins";
import { PERMISSIONS, getAllPermissionNames } from "@scalius/core/auth/rbac/permissions";
import { ForbiddenError, ValidationError } from "../../utils/api-error";

/**
 * The signed-in store owner may grant any permission. An agent or app acting
 * for the owner holds only its grant's permissions (`adminPermissions`), so it
 * can never mint a role, an assignment, an override or a staff account above
 * its own grant, nor hand out the Super Admin role.
 */
export function delegatingUser(c: Context): { isSuperAdmin: boolean } {
    const actingForOwner = Boolean(c.get("agentPrincipal") ?? c.get("pluginPrincipal"));
    return { isSuperAdmin: c.get("user")?.isSuperAdmin === true && !actingForOwner };
}

/**
 * Refuses any permission the caller lacks. A retired name an old role still
 * carries gives nothing, so it is not counted; an app's permission is always
 * counted, since the catalogue does not list it (`withAppPermissions` adds
 * those the caller may give).
 */
export function assertPermissionSubset(
    sessionUser: { isSuperAdmin?: boolean },
    callerPermissions: ReadonlySet<string> | undefined,
    requestedPermissions: Iterable<string>,
    message = "You cannot grant or restore permissions you do not have",
): void {
    if (sessionUser.isSuperAdmin === true) return;
    const live = new Set(getAllPermissionNames());
    for (const permission of requestedPermissions) {
        if ((live.has(permission) || appOfPermission(permission) !== null) && !callerPermissions?.has(permission)) {
            throw new ForbiddenError(message);
        }
    }
}

/** Giving or restoring access, or taking it away or suspending it. */
export type AccessDirection = "give" | "take";

/**
 * Whether somebody may give (or take) a permission of this app. Holding it by
 * name is enough, as for every permission. So is the use of every app, with
 * all that the right lends: such a person gives nothing they could not do
 * themselves. Giving counts all that the app's release declares, whether it
 * lends it yet or not: what waits for the owner's approval or for a feature
 * comes to whoever holds the right, without anybody asking again. Taking
 * counts what the right lends now: an update that waits never makes it harder
 * to take away or suspend what somebody was given yesterday. An app nobody
 * approved, or a right it does not declare, gives nothing anyone could judge.
 */
export function mayChangeAppPermission(
    app: Pick<PluginInstallation, "pluginId" | "grant" | "manifest" | "declaredManifest"> | null,
    permission: string,
    held: ReadonlySet<string>,
    direction: AccessDirection,
): boolean {
    if (held.has(permission)) return true;
    if (!app?.grant || !held.has(PERMISSIONS.APPS_VIEW) || !held.has(PERMISSIONS.APPS_USE)) return false;
    if (permission === appPermission(app.pluginId)) return true;
    const right = (direction === "give" ? app.declaredManifest : app.manifest).rights?.find((entry) => appPermission(app.pluginId, entry.id) === permission);
    return right !== undefined && (right.lends ?? []).every((scope) =>
        held.has(PLUGIN_SCOPES[scope].staff) && [...effectivePluginPermissions({ scopes: [scope] })].every((needed) => held.has(needed)));
}

/**
 * An app's permission can be given only while the app declares it. The row of
 * one that went may stay for a personal denial (modules/plugins/installations.ts).
 */
export async function assertAppPermissionsDeclared(db: Database, given: Iterable<string>): Promise<void> {
    for (const permission of given) {
        const pluginId = appOfPermission(permission);
        if (pluginId === null) continue;
        const app = await getPluginInstallation(db, pluginId);
        const declared = app?.grant ? [appPermission(pluginId), ...(app.declaredManifest.rights ?? []).map((right) => appPermission(pluginId, right.id))] : [];
        if (!declared.includes(permission)) throw new ValidationError(`Unknown permission: ${permission}`);
    }
}

/** What the caller holds, with those of the asked apps' permissions they may give or take. Reads nothing when none is an app's. */
export async function withAppPermissions(db: Database, held: ReadonlySet<string>, asked: Iterable<string>, direction: AccessDirection): Promise<ReadonlySet<string>> {
    const missing = [...new Set(asked)].filter((permission) => appOfPermission(permission) !== null && !held.has(permission));
    const all = new Set(held);
    for (const pluginId of new Set(missing.map((permission) => appOfPermission(permission)!))) {
        const app = await getPluginInstallation(db, pluginId);
        for (const permission of missing) {
            if (appOfPermission(permission) === pluginId && mayChangeAppPermission(app, permission, held, direction)) all.add(permission);
        }
    }
    return all;
}

/**
 * What the caller holds at this moment. The rights the request came in with
 * may have been taken since, and an account suspended, before it writes.
 */
export async function callerPermissionsNow(c: Context): Promise<ReadonlySet<string>> {
    const db = c.get("db");
    const id = c.get("user").id;
    const account = await db.select({ banned: user.banned }).from(user).where(eq(user.id, id)).get();
    if (!account || account.banned) return new Set();
    const [granted, now] = [c.get("adminPermissions") as ReadonlySet<string> | undefined, await getUserPermissions(db, id)];
    return new Set([...now].filter((name) => granted?.has(name)));
}

/**
 * Suspending, restoring or removing someone takes away or gives back all
 * they may do, so it needs all of it. The store owner's account is left to
 * the route's own refusal.
 */
export async function assertMayChangeStaff(c: Context, userId: string, direction: AccessDirection): Promise<void> {
    const delegator = delegatingUser(c);
    if (delegator.isSuperAdmin) return;
    const db = c.get("db");
    if (await isSuperAdmin(db, userId)) return;
    const theirs = await getUserPermissions(db, userId);
    assertPermissionSubset(
        delegator,
        await withAppPermissions(db, await callerPermissionsNow(c), theirs, direction),
        theirs,
        "You cannot change the access of someone with permissions you do not have",
    );
}
