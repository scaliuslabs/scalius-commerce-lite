// Every change to a role, to who holds one, and to a person's own grants and
// denials is written here, after one check: the caller holds every right the
// change names, and every right that anyone gains or loses through it. The
// second is not the first: "Edit products" comes and goes with "View
// products", so a change that names only the one can move the other.
// Check and write are one step (access-step.ts): when anyone's access moved in
// between, both run again on what is true then.
// (scripts/check-source-policies.mjs lets no other route write these tables.)
import type { Context } from "hono";
import { eq, inArray, sql } from "drizzle-orm";
import { inAccessStep, type AccessStep } from "@scalius/core/auth/rbac/access-step";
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
import { assertAppPermissionsDeclared, assertMayChangeStaff, assertPermissionSubset, callerPermissionsNow, delegatingUser, withAppPermissions, type AccessDirection } from "./delegation";

interface PermissionRow { id: string; name: string }

export type AccessChange =
    | { kind: "create_role"; role: { id: string; name: string; displayName: string; description: string | null }; permissions: readonly PermissionRow[] }
    /** Without `permissions` only its name or description changes. */
    | { kind: "edit_role"; roleId: string; displayName?: string; description?: string; permissions?: readonly PermissionRow[] }
    | { kind: "delete_role"; roleId: string }
    | { kind: "give_role"; roleId: string; userId: string; by: string }
    | { kind: "take_role"; roleId: string; userId: string }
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

/** What somebody may do by the roles and the grants and denials of `access`. */
function rightsOf(access: StoredAccess, userId: string): Set<string> {
    const person = access.people.get(userId);
    if (!person) return new Set();
    return effectivePermissions([...person.roleIds].flatMap((roleId) => access.rolePermissions.get(roleId) ?? []), person.overrides);
}

/**
 * The permissions the change names itself, by what it does with them. A role's
 * edit gives what it adds: the rest is only needed to touch the role. A role
 * gives what the person cannot do yet, so that somebody can be moved to a
 * smaller role which keeps a part of what they had.
 */
function namedPermissions(change: AccessChange, role: readonly string[], before: StoredAccess | null): Record<AccessDirection, string[]> {
    const split = (names: readonly string[], given: (name: string) => boolean) => ({ give: names.filter(given), take: names.filter((name) => !given(name)) });
    switch (change.kind) {
        case "create_role":
            return { give: change.permissions.map((row) => row.name), take: [] };
        case "edit_role":
            return split([...role, ...(change.permissions ?? []).map((row) => row.name)], (name) => !role.includes(name));
        case "give_role": {
            const has = rightsOf(before!, change.userId);
            return split(role, (name) => !has.has(name));
        }
        case "override":
            // Lifting a denial gives back what it held off, now or with a role given later.
            return split([change.permission], () => change.granted ?? before!.people.get(change.userId)?.overrides.get(change.permission) === false);
        default:
            return { give: [], take: [...role] };
    }
}

/** The permissions the change gives, whoever makes it. */
function givenPermissions(change: AccessChange): string[] {
    if (change.kind === "override") return change.granted ? [change.permission] : [];
    return "permissions" in change ? (change.permissions ?? []).map((row) => row.name) : [];
}

/** The access after the change; `role` holds a given role's permissions. */
function changed(access: StoredAccess, change: AccessChange, role: readonly string[]): StoredAccess {
    const people = new Map([...access.people].map(([id, person]) => [id, { roleIds: new Set(person.roleIds), overrides: new Map(person.overrides) }]));
    const rolesAfter = new Map(access.rolePermissions);
    if (change.kind === "edit_role" && change.permissions) rolesAfter.set(change.roleId, change.permissions.map((row) => row.name));
    if (change.kind === "give_role") {
        people.get(change.userId)?.roleIds.add(change.roleId);
        rolesAfter.set(change.roleId, [...role]);
    }
    if (change.kind === "take_role") people.get(change.userId)?.roleIds.delete(change.roleId);
    if (change.kind === "override") {
        const overrides = people.get(change.userId)?.overrides;
        if (change.granted === null) overrides?.delete(change.permission);
        else overrides?.set(change.permission, change.granted);
    }
    return { people, rolePermissions: rolesAfter };
}

/** Every right somebody gains (`give`) or loses (`take`) between the two. */
function movedPermissions(before: StoredAccess, after: StoredAccess): Record<AccessDirection, Set<string>> {
    const moved = { give: new Set<string>(), take: new Set<string>() };
    for (const id of before.people.keys()) {
        const [had, has] = [rightsOf(before, id), rightsOf(after, id)];
        for (const name of had) if (!has.has(name)) moved.take.add(name);
        for (const name of has) if (!had.has(name)) moved.give.add(name);
    }
    return moved;
}

async function assertMayChange(c: Context, db: Database, change: AccessChange): Promise<void> {
    const delegator = delegatingUser(c);
    if (delegator.isSuperAdmin) return;
    const held = await callerPermissionsNow(c);
    const assertMay = async (asked: Record<AccessDirection, Iterable<string>>, message: string) => {
        for (const direction of ["give", "take"] as const) {
            assertPermissionSubset(delegator, await withAppPermissions(db, held, asked[direction], direction), asked[direction], message);
        }
    };
    const role = "roleId" in change ? await getRolePermissions(db, change.roleId) : [];
    // Nobody holds a role that is new or about to go, and a new name moves nothing.
    const moves = change.kind !== "create_role" && change.kind !== "delete_role" && (change.kind !== "edit_role" || change.permissions !== undefined);
    const before = moves ? await readStoredAccess(db, change.kind === "edit_role" ? { roleId: change.roleId } : { userId: change.userId }) : null;
    await assertMay(namedPermissions(change, role, before), REFUSED[change.kind]);
    if (before) await assertMay(movedPermissions(before, changed(before, change, role)), "This would also give or take away permissions you do not have");
}

const permissionInserts = (db: Database, roleId: string, rows: readonly PermissionRow[]) => rows.map((row) =>
    db.insert(rolePermissions).values({ id: crypto.randomUUID(), roleId, permissionId: row.id, createdAt: new Date() }));

/** What the caller may do to a role or a person's rights: checked against what they hold, then written, as one step. */
export async function changeAccess(
    c: Context,
    change: AccessChange,
    /** What else must be true of the stored access, read again when it moved. */
    settled: () => Promise<void> = async () => undefined,
): Promise<void> {
    const db = c.get("db") as Database;
    await inAccessStep(db, async (step) => {
        await settled();
        await assertMayChange(c, db, change);
        await assertAppPermissionsDeclared(db, givenPermissions(change));
        await writeChange(db, change, step);
    });
}

/** Suspends or removes someone or cancels their invite (`take`), or restores them (`give`): `write` runs its one batch, opened by `step`. */
export async function changeStaff<T>(c: Context, userId: string, direction: AccessDirection, write: (step: AccessStep) => Promise<T>): Promise<T> {
    return await inAccessStep(c.get("db") as Database, async (step) => {
        await assertMayChangeStaff(c, userId, direction);
        return await write(step);
    });
}

/** Creates a staff account with a role, which the caller must hold in full. */
export async function inviteWithRole<T>(c: Context, roleId: string, write: (step: AccessStep) => Promise<T>): Promise<T> {
    const db = c.get("db") as Database;
    return await inAccessStep(db, async (step) => {
        const delegator = delegatingUser(c);
        if (!delegator.isSuperAdmin) {
            const brought = await getRolePermissions(db, roleId);
            assertPermissionSubset(delegator, await withAppPermissions(db, await callerPermissionsNow(c), brought, "give"), brought, "You cannot assign a role with permissions you do not have");
        }
        return await write(step);
    });
}

type Batch = Parameters<Database["batch"]>[0];

async function writeChange(db: Database, change: AccessChange, step: AccessStep): Promise<void> {
    const now = new Date();
    switch (change.kind) {
        case "create_role":
            // The role and its permissions land together or not at all.
            await db.batch([
                ...step,
                db.insert(roles).values({ ...change.role, isSystem: false, createdAt: now, updatedAt: now }),
                ...permissionInserts(db, change.role.id, change.permissions),
            ] as unknown as Batch);
            return;
        case "edit_role": {
            const { roleId, displayName, description } = change;
            const renamed = displayName || description !== undefined;
            const statements = [
                ...(renamed ? [
                    db.update(roles).set({ ...(displayName && { displayName }), ...(description !== undefined && { description }), updatedAt: now }).where(eq(roles.id, roleId)),
                    // The staff directory shows each holder's roles by display name: a rename changes their
                    // record, so a sync by updatedSince (staff.list) reads it again.
                    db.update(user).set({ updatedAt: sql`unixepoch()` })
                        .where(inArray(user.id, db.select({ id: userRoles.userId }).from(userRoles).where(eq(userRoles.roleId, roleId)))),
                ] : []),
                // The old set is replaced: never a role left without its permissions.
                ...(change.permissions ? [
                    db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId)),
                    ...permissionInserts(db, roleId, change.permissions),
                ] : []),
            ];
            if (statements.length > 0) await db.batch([...step, ...statements] as unknown as Batch);
            return;
        }
        case "delete_role":
            await db.batch([
                ...step,
                db.delete(rolePermissions).where(eq(rolePermissions.roleId, change.roleId)),
                db.delete(roles).where(eq(roles.id, change.roleId)),
            ] as unknown as Batch);
            return;
        case "give_role":
            return assignRoleToUser(db, change.userId, change.roleId, change.by, step);
        case "take_role":
            return removeRoleFromUser(db, change.userId, change.roleId, step);
        case "override":
            return change.granted === null
                ? removeUserPermissionOverride(db, change.userId, change.permission, step)
                : setUserPermissionOverride(db, change.userId, change.permission, change.granted, change.by, step);
    }
}
