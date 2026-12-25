// Every change to a role, to who holds one, and to a person's own grants and
// denials is written here, after one check: the caller holds every right the
// change names, and every right that anyone gains or loses through it. The
// second is not the first: "Edit products" comes and goes with "View
// products", so a change that names only the one can move the other.
// (scripts/check-source-policies.mjs lets no other route write these tables.)
import type { Context } from "hono";
import { eq, inArray } from "drizzle-orm";
import {
    assignRoleToUser,
    effectivePermissions,
    getRolePermissions,
    readStoredAccess,
    removeRoleFromUser,
    removeUserPermissionOverride,
    setUserPermissionOverride,
    type StoredAccess,
} from "@scalius/core/auth/rbac/helpers";
import type { Database } from "@scalius/database/client";
import { rolePermissions, roles, user, userRoles } from "@scalius/database/schema";
import { assertPermissionSubset, delegatingUser } from "./delegation";

interface PermissionRow { id: string; name: string }

export type AccessChange =
    | { kind: "create_role"; role: { id: string; name: string; displayName: string; description: string | null }; permissions: readonly PermissionRow[] }
    /** Without `permissions` only its name or description changes. */
    | { kind: "edit_role"; roleId: string; displayName?: string; description?: string; permissions?: readonly PermissionRow[] }
    | { kind: "delete_role"; roleId: string }
    | { kind: "give_role" | "take_role"; roleId: string; userId: string; by: string }
    /** `granted` null removes the person's own grant or denial. */
    | { kind: "override"; userId: string; permission: string; granted: boolean | null; by: string };

const REFUSED: Record<AccessChange["kind"], string> = {
    create_role: "You cannot grant or restore permissions you do not have",
    edit_role: "You cannot change a role with permissions you do not have",
    delete_role: "You cannot delete a role with permissions you do not have",
    give_role: "You cannot grant or restore permissions you do not have",
    take_role: "You cannot remove a role with permissions you do not have",
    override: "You cannot grant or restore permissions you do not have",
};

/** The permissions the change names itself: those of the role before and after it, or the one overridden. */
async function namedPermissions(db: Database, change: AccessChange): Promise<string[]> {
    if (change.kind === "override") return [change.permission];
    if (change.kind === "create_role") return change.permissions.map((row) => row.name);
    const now = await getRolePermissions(db, change.roleId);
    return change.kind === "edit_role" && change.permissions ? [...now, ...change.permissions.map((row) => row.name)] : now;
}

/** The access after the change; `named` holds a given role's permissions, which nobody read yet. */
function changed(access: StoredAccess, change: AccessChange, named: readonly string[]): StoredAccess {
    const people = new Map([...access.people].map(([id, person]) => [id, { roleIds: new Set(person.roleIds), overrides: new Map(person.overrides) }]));
    const rolesAfter = new Map(access.rolePermissions);
    if (change.kind === "edit_role" && change.permissions) rolesAfter.set(change.roleId, change.permissions.map((row) => row.name));
    if (change.kind === "give_role" || change.kind === "take_role" || change.kind === "override") {
        const person = people.get(change.userId);
        if (change.kind === "give_role") {
            person?.roleIds.add(change.roleId);
            rolesAfter.set(change.roleId, [...named]);
        } else if (change.kind === "take_role") person?.roleIds.delete(change.roleId);
        else if (change.granted === null) person?.overrides.delete(change.permission);
        else person?.overrides.set(change.permission, change.granted);
    }
    return { people, rolePermissions: rolesAfter };
}

/** Every right somebody gains or loses between the two. */
function movedPermissions(before: StoredAccess, after: StoredAccess): Set<string> {
    const moved = new Set<string>();
    const rightsOf = (access: StoredAccess, id: string) => {
        const person = access.people.get(id)!;
        return effectivePermissions([...person.roleIds].flatMap((roleId) => access.rolePermissions.get(roleId) ?? []), person.overrides);
    };
    for (const id of before.people.keys()) {
        const [had, has] = [rightsOf(before, id), rightsOf(after, id)];
        for (const name of had) if (!has.has(name)) moved.add(name);
        for (const name of has) if (!had.has(name)) moved.add(name);
    }
    return moved;
}

async function assertMayChange(c: Context, db: Database, change: AccessChange): Promise<void> {
    const delegator = delegatingUser(c);
    if (delegator.isSuperAdmin) return;
    const held = c.get("adminPermissions") as ReadonlySet<string> | undefined;
    const named = await namedPermissions(db, change);
    assertPermissionSubset(delegator, held, named, REFUSED[change.kind]);
    // Nobody holds a role that is new or about to go.
    if (change.kind === "create_role" || change.kind === "delete_role" || (change.kind === "edit_role" && !change.permissions)) return;
    const before = await readStoredAccess(db, change.kind === "edit_role" ? { roleId: change.roleId } : { userId: change.userId });
    assertPermissionSubset(
        delegator,
        held,
        movedPermissions(before, changed(before, change, named)),
        "This would also give or take away permissions you do not have",
    );
}

const permissionInserts = (db: Database, roleId: string, rows: readonly PermissionRow[]) => rows.map((row) =>
    db.insert(rolePermissions).values({ id: crypto.randomUUID(), roleId, permissionId: row.id, createdAt: new Date() }));

/** Checks the change against what the caller holds, then writes it. */
export async function changeAccess(c: Context, change: AccessChange): Promise<void> {
    const db = c.get("db") as Database;
    await assertMayChange(c, db, change);
    const now = new Date();
    switch (change.kind) {
        case "create_role":
            // The role and its permissions land together or not at all.
            await db.batch([
                db.insert(roles).values({ ...change.role, isSystem: false, createdAt: now, updatedAt: now }),
                ...permissionInserts(db, change.role.id, change.permissions),
            ] as const);
            return;
        case "edit_role": {
            const { roleId, displayName, description } = change;
            const renamed = displayName || description !== undefined;
            const statements = [
                ...(renamed ? [
                    db.update(roles).set({ ...(displayName && { displayName }), ...(description !== undefined && { description }), updatedAt: now }).where(eq(roles.id, roleId)),
                    // The staff directory shows each holder's roles by display name: a rename changes their
                    // record, so a sync by updatedSince (staff.list) reads it again.
                    db.update(user).set({ updatedAt: now })
                        .where(inArray(user.id, db.select({ id: userRoles.userId }).from(userRoles).where(eq(userRoles.roleId, roleId)))),
                ] : []),
                // The old set is replaced: never a role left without its permissions.
                ...(change.permissions ? [
                    db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId)),
                    ...permissionInserts(db, roleId, change.permissions),
                ] : []),
            ];
            if (statements.length > 0) await db.batch(statements as unknown as Parameters<Database["batch"]>[0]);
            return;
        }
        case "delete_role":
            await db.batch([
                db.delete(rolePermissions).where(eq(rolePermissions.roleId, change.roleId)),
                db.delete(roles).where(eq(roles.id, change.roleId)),
            ] as const);
            return;
        case "give_role":
            return assignRoleToUser(db, change.userId, change.roleId, change.by);
        case "take_role":
            return removeRoleFromUser(db, change.userId, change.roleId);
        case "override":
            return change.granted === null
                ? removeUserPermissionOverride(db, change.userId, change.permission)
                : setUserPermissionOverride(db, change.userId, change.permission, change.granted, change.by);
    }
}
