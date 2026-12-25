// Whose authority a staff, role or permission write delegates.
import type { Context } from "hono";
import { getUserPermissions, isSuperAdmin } from "@scalius/core/auth/rbac/helpers";
import { getAllPermissionNames, withoutUnmetPrerequisites } from "@scalius/core/auth/rbac/permissions";
import { ForbiddenError } from "../../utils/api-error";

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

/** Refuses any permission the caller lacks. A retired name an old role still carries gives nothing, so it is not counted. */
export function assertPermissionSubset(
    sessionUser: { isSuperAdmin?: boolean },
    callerPermissions: ReadonlySet<string> | undefined,
    requestedPermissions: Iterable<string>,
    message = "You cannot grant or restore permissions you do not have",
): void {
    if (sessionUser.isSuperAdmin === true) return;
    const live = new Set(getAllPermissionNames());
    for (const permission of requestedPermissions) {
        if (live.has(permission) && !callerPermissions?.has(permission)) {
            throw new ForbiddenError(message);
        }
    }
}

/**
 * Suspending, restoring or removing someone takes away or gives back all
 * they may do, so it needs all of it. The store owner's account is left to
 * the route's own refusal.
 */
export async function assertMayChangeStaff(c: Context, userId: string): Promise<void> {
    const delegator = delegatingUser(c);
    if (delegator.isSuperAdmin) return;
    const db = c.get("db");
    if (await isSuperAdmin(db, userId)) return;
    assertPermissionSubset(
        delegator,
        c.get("adminPermissions"),
        await getUserPermissions(db, userId),
        "You cannot change the access of someone with permissions you do not have",
    );
}

/**
 * Taking one permission from someone also takes what needs it ("Edit
 * products" goes with "View products"): the caller holds all of that too.
 */
export async function assertMayTakePermission(c: Context, userId: string, permission: string): Promise<void> {
    const delegator = delegatingUser(c);
    if (delegator.isSuperAdmin) return;
    const held = await getUserPermissions(c.get("db"), userId);
    const left = withoutUnmetPrerequisites([...held].filter((name) => name !== permission));
    assertPermissionSubset(
        delegator,
        c.get("adminPermissions"),
        [...held].filter((name) => !left.has(name)),
        "You cannot take away permissions you do not have",
    );
}
