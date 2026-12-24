// src/server/routes/admin/rbac.ts
// Admin OpenAPI routes for RBAC (roles, permissions, user roles).

import { z, type RouteConfig, type RouteHandler } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { eq, inArray, and, count } from "drizzle-orm";
import { chunkForD1, type Database } from "@scalius/database/client";
import { autoSeedRbacIfNeeded } from "@scalius/core/auth/rbac/auto-seed";
import { roles, rolePermissions, permissions, userRoles, user } from "@scalius/database/schema";
import {
    hasPermission,
    getAllRolesWithPermissions,
    assignRoleToUser,
    removeRoleFromUser,
    setUserPermissionOverride,
    removeUserPermissionOverride,
    getUserPermissionContext,
    getRolePermissions
} from "@scalius/core/auth/rbac/helpers";
import {
    PERMISSIONS,
    permissionPrerequisites,
} from "@scalius/core/auth/rbac/permissions";
import { getPermissionsByCategory } from "@scalius/core/auth/rbac/permission-metadata";

import { ok, created } from "../../utils/api-response";
import { UnauthorizedError, ForbiddenError, NotFoundError, ValidationError, ConflictError } from "../../utils/api-error";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { delegatingUser } from "./delegation";
const app = adminRouter();
const ROLE_LIST_PAGE_LIMIT = 1;
const ROLE_PERMISSION_LIMIT = 200;
const ACCOUNT_ROLE_LIMIT = 10;
const ACCOUNT_OVERRIDE_LIMIT = 100;

type AdminRouteHandler<R extends RouteConfig> = RouteHandler<R, { Bindings: Env }>;
type AdminRouteContext<R extends RouteConfig> = Parameters<AdminRouteHandler<R>>[0];


/**
 * The permission rows for a role's names, read in D1-sized chunks. The rows
 * are the code-owned catalog reconciled by the RBAC seed, which runs on a
 * dashboard sign-in; a store reached only through an agent, or a new deploy's
 * new permission, may not have its row yet, so a miss reconciles once. A name
 * that is still unknown is refused: a role never claims a permission it lacks.
 */
async function permissionRowsFor(db: Database, names: readonly string[]): Promise<Array<{ id: string; name: string }>> {
    const wanted = [...new Set(names)];
    if (wanted.length === 0) return [];
    const read = async () => {
        const rows: Array<{ id: string; name: string }> = [];
        for (const chunk of chunkForD1(wanted)) {
            rows.push(...await db
                .select({ id: permissions.id, name: permissions.name })
                .from(permissions)
                .where(inArray(permissions.name, chunk)));
        }
        return rows;
    };
    let rows = await read();
    if (rows.length < wanted.length) {
        await autoSeedRbacIfNeeded(db);
        rows = await read();
    }
    const found = new Set(rows.map((row) => row.name));
    const unknown = wanted.find((name) => !found.has(name));
    if (unknown) throw new ValidationError(`Unknown permission: ${unknown}`);
    return rows;
}

export function assertPermissionSubset(
    sessionUser: { isSuperAdmin?: boolean },
    callerPermissions: Set<string>,
    requestedPermissions: Iterable<string>,
    message = "You cannot grant or restore permissions you do not have",
): void {
    if (sessionUser.isSuperAdmin === true) return;
    for (const permission of requestedPermissions) {
        if (!callerPermissions.has(permission)) {
            throw new ForbiddenError(message);
        }
    }
}

/** A role is saved only with what each permission needs ("Edit products" needs "View products"). */
function assertPrerequisites(requestedPermissions: readonly string[]): void {
    const requested = new Set(requestedPermissions);
    for (const permission of requested) {
        const missing = permissionPrerequisites(permission).find((required) => !requested.has(required));
        if (missing) {
            throw new ValidationError(`${permission} needs ${missing}`);
        }
    }
}

/** How many staff hold each role, so a role in use can't be deleted by surprise. */
async function staffCounts(db: Database, roleIds: readonly string[]): Promise<Map<string, number>> {
    if (roleIds.length === 0) return new Map();
    const rows = await db
        .select({ roleId: userRoles.roleId, staff: count() })
        .from(userRoles)
        .where(inArray(userRoles.roleId, [...roleIds]))
        .groupBy(userRoles.roleId);
    return new Map(rows.map((row) => [row.roleId, Number(row.staff)]));
}

// -- Validation Schemas --

const createRoleSchema = z.object({
    name: z.string().min(1).max(50).regex(/^[a-z0-9_]+$/, "Name must be lowercase alphanumeric with underscores"),
    displayName: z.string().min(1).max(100),
    description: z.string().max(500).optional(),
    permissions: z.array(z.string().max(150)).max(200).default([])
});

const updateRoleSchema = z.object({
    displayName: z.string().min(1).max(100).optional(),
    description: z.string().max(500).optional(),
    permissions: z.array(z.string().max(150)).max(200).optional()
});

const userRoleSchema = z.object({
    userId: z.string().min(1).max(100),
    roleId: z.string().min(1).max(100)
});

const setOverrideSchema = z.object({
    userId: z.string().min(1).max(100),
    permission: z.string().min(1).max(150),
    granted: z.boolean()
});

const removeOverrideSchema = z.object({
    userId: z.string().min(1).max(100),
    permission: z.string().min(1).max(150)
});

// ── List Roles ──

const roleSchema = z.object({
    id: z.string().max(100),
    name: z.string().max(50),
    displayName: z.string().max(100),
    description: z.string().max(500).nullable(),
    isSystem: z.boolean(),
    permissions: z.array(z.string().max(150)).max(ROLE_PERMISSION_LIMIT),
    permissionsTruncated: z.boolean().optional(),
    /** Staff who hold this role; a role in use can't be deleted. */
    staffCount: z.number().int().min(0),
    createdAt: z.union([z.string(), z.number()]),
    updatedAt: z.union([z.string(), z.number()]),
});

const listRolesRoute = createRoute({
    method: "get",
    path: "/roles",
    operationId: "dashboard.team.roles.list",
    // =============================================
    // RBAC API
    // =============================================
    permission: { anyOf: [PERMISSIONS.TEAM_VIEW, PERMISSIONS.TEAM_MANAGE_ROLES] },
    agent: { stability: "internal" },
    when: "Use when listing staff roles and their permissions.",
    tags: ["Admin - RBAC"],
    summary: "List all roles with permissions",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).default(1),
            limit: z.coerce.number().int().min(1).max(ROLE_LIST_PAGE_LIMIT).default(ROLE_LIST_PAGE_LIMIT),
        }),
    },
    responses: {
        200: jsonResponse("Role list", successEnvelope(z.object({
            roles: z.array(roleSchema),
            pagination: z.object({
                page: z.number().int().min(1),
                limit: z.number().int().min(1).max(ROLE_LIST_PAGE_LIMIT),
                hasMore: z.boolean(),
            }),
        }))),
        ...errorResponses,
    }
});

app.openapi(listRolesRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        const canViewTeam = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_VIEW);

        if (!canManageRoles && !canViewTeam) {
            throw new ForbiddenError("Permission denied");
        }

        const { page, limit } = c.req.valid("query");
        const roleRows = await getAllRolesWithPermissions(db, {
            limit: limit + 1,
            offset: (page - 1) * limit,
        });
        const pageRoles = roleRows.slice(0, limit);
        const counts = await staffCounts(db, pageRoles.map((role) => role.id));
        return ok(c, {
            roles: pageRoles.map((role) => ({ ...role, staffCount: counts.get(role.id) ?? 0 })),
            pagination: { page, limit, hasMore: roleRows.length > limit },
        });
    } catch (error: unknown) {
        console.error("Error fetching roles:", error);
        throw error;
    }
});

// ── Create Role ──

const createRoleRoute = createRoute({
    method: "post",
    path: "/roles",
    operationId: "dashboard.team.roles.create",
    permission: PERMISSIONS.TEAM_MANAGE_ROLES,
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when creating a staff role, such as one that can only manage orders.",
    tags: ["Admin - RBAC"],
    summary: "Create a new role",
    request: { body: jsonBody(createRoleSchema) },
    responses: { 201: jsonResponse("Role created", successEnvelope(z.object({ role: roleSchema }))), ...errorResponses, 409: conflictResponse }
});

app.openapi(createRoleRoute, (async (c: AdminRouteContext<typeof createRoleRoute>) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        if (!canManageRoles) {
            throw new ForbiddenError("Permission denied");
        }

        const data = c.req.valid("json");
        assertPrerequisites(data.permissions);
        assertPermissionSubset(
            delegatingUser(c),
            c.get("adminPermissions"),
            data.permissions,
        );

        const existingRole = await db.select().from(roles).where(eq(roles.name, data.name)).limit(1);
        if (existingRole.length > 0) {
            throw new ConflictError("A role with this name already exists");
        }

        const permRecords = await permissionRowsFor(db, data.permissions);
        const roleId = crypto.randomUUID();
        // The role and its permissions land together or not at all.
        await db.batch([
            db.insert(roles).values({
                id: roleId,
                name: data.name,
                displayName: data.displayName,
                description: data.description || null,
                isSystem: false,
                createdAt: new Date(),
                updatedAt: new Date()
            }),
            ...permRecords.map((perm) =>
                db.insert(rolePermissions).values({
                    id: crypto.randomUUID(),
                    roleId,
                    permissionId: perm.id,
                    createdAt: new Date()
                })
            ),
        ] as const);

        return created(c, {
            role: {
                id: roleId,
                name: data.name,
                displayName: data.displayName,
                description: data.description,
                isSystem: false,
                permissions: data.permissions,
                staffCount: 0,
            }
        });
    } catch (error: unknown) {
        console.error("Error creating role:", error);
        throw error;
    }
}) as unknown as AdminRouteHandler<typeof createRoleRoute>);

// ── Get Role ──

const getRoleRoute = createRoute({
    method: "get",
    path: "/roles/{id}",
    operationId: "dashboard.team.roles.get",
    permission: { anyOf: [PERMISSIONS.TEAM_VIEW, PERMISSIONS.TEAM_MANAGE_ROLES] },
    agent: { limits: { response: 16_384 }, stability: "internal" },
    when: "Use when reading one staff role's permissions.",
    tags: ["Admin - RBAC"],
    summary: "Get a single role with permissions",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Role details", successEnvelope(z.object({ role: roleSchema }))), ...errorResponses }
});

app.openapi(getRoleRoute, (async (c: AdminRouteContext<typeof getRoleRoute>) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");
        const { id: roleId } = c.req.valid("param");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        const canViewTeam = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_VIEW);

        if (!canManageRoles && !canViewTeam) {
            throw new ForbiddenError("Permission denied");
        }

        const role = await db.select().from(roles).where(eq(roles.id, roleId)).limit(1);

        if (role.length === 0) {
            throw new NotFoundError("Role not found");
        }

        const allPerms = await getRolePermissions(db, roleId);
        const perms = allPerms.slice(0, ROLE_PERMISSION_LIMIT).map((name) => name.slice(0, 150));
        const counts = await staffCounts(db, [roleId]);

        return ok(c, {
            role: {
                id: role[0]!.id.slice(0, 100),
                name: role[0]!.name.slice(0, 50),
                displayName: role[0]!.displayName.slice(0, 100),
                description: role[0]!.description?.slice(0, 500) ?? null,
                isSystem: role[0]!.isSystem,
                createdAt: role[0]!.createdAt,
                updatedAt: role[0]!.updatedAt,
                permissions: perms,
                permissionsTruncated: allPerms.length > perms.length,
                staffCount: counts.get(roleId) ?? 0,
            }
        });
    } catch (error: unknown) {
        console.error("Error fetching role:", error);
        throw error;
    }
}) as unknown as AdminRouteHandler<typeof getRoleRoute>);

// ── Update Role ──

const updateRoleRoute = createRoute({
    method: "put",
    path: "/roles/{id}",
    operationId: "dashboard.team.roles.update",
    permission: PERMISSIONS.TEAM_MANAGE_ROLES,
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when changing a staff role's permissions.",
    tags: ["Admin - RBAC"],
    summary: "Update a role",
    request: { params: z.object({ id: z.string() }), body: jsonBody(updateRoleSchema) },
    responses: { 200: jsonResponse("Role updated", successEnvelope(z.object({ role: roleSchema }))), ...errorResponses }
});

app.openapi(updateRoleRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");
        const { id: roleId } = c.req.valid("param");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        if (!canManageRoles) {
            throw new ForbiddenError("Permission denied");
        }

        const existingRole = await db.select().from(roles).where(eq(roles.id, roleId)).limit(1);

        if (existingRole.length === 0) {
            throw new NotFoundError("Role not found");
        }

        const role = existingRole[0];
        if (!role) throw new NotFoundError("Role not found");
        const data = c.req.valid("json");
        if (data.permissions !== undefined) {
            if (role.isSystem) {
                throw new ValidationError("Cannot modify permissions of system roles");
            }
            assertPrerequisites(data.permissions);
            assertPermissionSubset(
                delegatingUser(c),
                c.get("adminPermissions"),
                data.permissions,
            );
        }
        const permRecords = data.permissions === undefined ? null : await permissionRowsFor(db, data.permissions);

        if (data.displayName || data.description !== undefined) {
            const changedAt = new Date();
            await db.batch([
                db
                    .update(roles)
                    .set({
                        ...(data.displayName && { displayName: data.displayName }),
                        ...(data.description !== undefined && { description: data.description }),
                        updatedAt: changedAt
                    })
                    .where(eq(roles.id, roleId)),
                // The staff directory shows each holder's roles by display
                // name: a rename changes their record, so a sync by
                // updatedSince (staff.list) reads it again.
                db
                    .update(user)
                    .set({ updatedAt: changedAt })
                    .where(inArray(user.id, db.select({ id: userRoles.userId }).from(userRoles).where(eq(userRoles.roleId, roleId)))),
            ] as const);
        }

        if (permRecords) {
            // The old set is replaced in one batch: never a role left without its permissions.
            await db.batch([
                db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId)),
                ...permRecords.map((perm) =>
                    db.insert(rolePermissions).values({
                        id: crypto.randomUUID(),
                        roleId,
                        permissionId: perm.id,
                        createdAt: new Date()
                    })
                ),
            ] as const);
        }

        const updatedRole = await db.select().from(roles).where(eq(roles.id, roleId)).limit(1);
        const updatedPerms = await getRolePermissions(db, roleId);

        const roleData = updatedRole[0];
        if (!roleData) throw new NotFoundError("Role not found after update");
        const counts = await staffCounts(db, [roleId]);

        return ok(c, {
            role: {
                ...roleData,
                permissions: updatedPerms,
                staffCount: counts.get(roleId) ?? 0,
            }
        });
    } catch (error: unknown) {
        console.error("Error updating role:", error);
        throw error;
    }
});

// ── Delete Role ──

const deleteRoleRoute = createRoute({
    method: "delete",
    path: "/roles/{id}",
    operationId: "dashboard.team.roles.delete",
    permission: PERMISSIONS.TEAM_MANAGE_ROLES,
    agent: { risk: "destructive", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when deleting a staff role.",
    tags: ["Admin - RBAC"],
    summary: "Delete a role",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Role deleted", successEnvelope(z.object({}))), ...errorResponses, 409: conflictResponse }
});

app.openapi(deleteRoleRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");
        const { id: roleId } = c.req.valid("param");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        if (!canManageRoles) {
            throw new ForbiddenError("Permission denied");
        }

        const existingRole = await db.select().from(roles).where(eq(roles.id, roleId)).limit(1);

        if (existingRole.length === 0) {
            throw new NotFoundError("Role not found");
        }

        const role = existingRole[0];
        if (!role) throw new NotFoundError("Role not found");

        if (role.isSystem) {
            throw new ValidationError("Cannot delete system roles");
        }

        const usersWithRole = await db
            .select()
            .from(userRoles)
            .where(eq(userRoles.roleId, roleId))
            .limit(1);

        if (usersWithRole.length > 0) {
            throw new ConflictError("Cannot delete role that is assigned to users");
        }

        await db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
        await db.delete(roles).where(eq(roles.id, roleId));

        return ok(c, {});
    } catch (error: unknown) {
        console.error("Error deleting role:", error);
        throw error;
    }
});

// ── Assign Role to User ──

const assignRoleRoute = createRoute({
    method: "post",
    path: "/user-roles",
    operationId: "dashboard.team.user_roles.assign",
    permission: PERMISSIONS.TEAM_MANAGE_ROLES,
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when giving a staff member a role.",
    tags: ["Admin - RBAC"],
    summary: "Assign a role to a user",
    request: { body: jsonBody(userRoleSchema) },
    responses: { 201: jsonResponse("Role assigned", successEnvelope(z.object({}))), ...errorResponses, 409: conflictResponse }
});

app.openapi(assignRoleRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        if (!canManageRoles) {
            throw new ForbiddenError("Permission denied");
        }

        const data = c.req.valid("json");

        if (data.userId === sessionUser.id) {
            throw new ValidationError("Cannot modify your own roles");
        }

        const targetUser = await db.select().from(user).where(eq(user.id, data.userId)).limit(1);
        if (targetUser.length === 0) {
            throw new NotFoundError("User not found");
        }

        if (targetUser[0]?.isSuperAdmin) {
            throw new ValidationError("Cannot modify super admin's roles");
        }

        const role = await db.select().from(roles).where(eq(roles.id, data.roleId)).limit(1);
        if (role.length === 0) {
            throw new NotFoundError("Role not found");
        }
        if (role[0]?.name === "super_admin" && !delegatingUser(c).isSuperAdmin) {
            throw new ForbiddenError("Only the store owner can assign the Super Admin role");
        }
        assertPermissionSubset(
            delegatingUser(c),
            c.get("adminPermissions"),
            await getRolePermissions(db, data.roleId),
        );

        const existingAssignment = await db
            .select()
            .from(userRoles)
            .where(and(eq(userRoles.userId, data.userId), eq(userRoles.roleId, data.roleId)))
            .limit(1);

        if (existingAssignment.length > 0) {
            throw new ConflictError("User already has this role");
        }

        await assignRoleToUser(db, data.userId, data.roleId, sessionUser.id);

        return created(c, {});
    } catch (error: unknown) {
        console.error("Error assigning role:", error);
        throw error;
    }
});

// ── Remove Role from User ──

const removeRoleRoute = createRoute({
    method: "delete",
    path: "/user-roles",
    operationId: "dashboard.team.user_roles.remove",
    permission: PERMISSIONS.TEAM_MANAGE_ROLES,
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when taking a role away from a staff member.",
    tags: ["Admin - RBAC"],
    summary: "Remove a role from a user",
    request: { body: jsonBody(userRoleSchema) },
    responses: { 200: jsonResponse("Role removed", successEnvelope(z.object({}))), ...errorResponses }
});

app.openapi(removeRoleRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        if (!canManageRoles) {
            throw new ForbiddenError("Permission denied");
        }

        const data = c.req.valid("json");

        if (data.userId === sessionUser.id) {
            throw new ValidationError("Cannot modify your own roles");
        }

        const targetUser = await db.select().from(user).where(eq(user.id, data.userId)).limit(1);
        if (targetUser.length === 0) {
            throw new NotFoundError("User not found");
        }

        if (targetUser[0]?.isSuperAdmin) {
            throw new ValidationError("Cannot modify super admin's roles");
        }

        // The same authority as assigning it: nobody takes away a role they could not give.
        const role = await db.select({ name: roles.name }).from(roles).where(eq(roles.id, data.roleId)).limit(1);
        if (role.length === 0) {
            throw new NotFoundError("Role not found");
        }
        if (role[0]?.name === "super_admin" && !delegatingUser(c).isSuperAdmin) {
            throw new ForbiddenError("Only the store owner can remove the Super Admin role");
        }
        assertPermissionSubset(
            delegatingUser(c),
            c.get("adminPermissions"),
            await getRolePermissions(db, data.roleId),
            "You cannot remove a role with permissions you do not have",
        );

        // Staff always keep a role; removing access entirely is "Remove staff".
        const heldRoles = await db
            .select({ roleId: userRoles.roleId })
            .from(userRoles)
            .where(eq(userRoles.userId, data.userId));
        if (heldRoles.some((held) => held.roleId === data.roleId) && heldRoles.length === 1) {
            throw new ValidationError("Staff need a role. Give them another role first");
        }

        await removeRoleFromUser(db, data.userId, data.roleId);

        return ok(c, {});
    } catch (error: unknown) {
        console.error("Error removing role:", error);
        throw error;
    }
});

// ── Set Permission Override ──

const setOverrideRoute = createRoute({
    method: "post",
    path: "/user-permissions",
    operationId: "dashboard.team.permission_overrides.set",
    permission: PERMISSIONS.TEAM_MANAGE_ROLES,
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when granting or denying one permission to one staff member.",
    tags: ["Admin - RBAC"],
    summary: "Set a permission override for a user",
    request: { body: jsonBody(setOverrideSchema) },
    responses: { 200: jsonResponse("Override set", successEnvelope(z.object({}))), ...errorResponses }
});

app.openapi(setOverrideRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        if (!canManageRoles) {
            throw new ForbiddenError("Permission denied");
        }

        const data = c.req.valid("json");

        if (data.userId === sessionUser.id) {
            throw new ValidationError("Cannot modify your own permissions");
        }

        const targetUser = await db.select().from(user).where(eq(user.id, data.userId)).limit(1);
        if (targetUser.length === 0) {
            throw new NotFoundError("User not found");
        }

        if (targetUser[0]?.isSuperAdmin) {
            throw new ValidationError("Cannot modify super admin's permissions");
        }

        assertPermissionSubset(
            delegatingUser(c),
            c.get("adminPermissions"),
            [data.permission],
        );

        try {
            await setUserPermissionOverride(db, data.userId, data.permission, data.granted, sessionUser.id);
        } catch (error: unknown) {
            if (error instanceof Error && error.message?.includes("not found")) {
                throw new NotFoundError("Permission not found");
            }
            throw error;
        }

        return ok(c, {});
    } catch (error: unknown) {
        console.error("Error setting permission override:", error);
        throw error;
    }
});

// ── Remove Permission Override ──

const removeOverrideRoute = createRoute({
    method: "delete",
    path: "/user-permissions",
    operationId: "dashboard.team.permission_overrides.remove",
    permission: PERMISSIONS.TEAM_MANAGE_ROLES,
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when removing one staff member's permission override.",
    tags: ["Admin - RBAC"],
    summary: "Remove a permission override",
    request: { body: jsonBody(removeOverrideSchema) },
    responses: { 200: jsonResponse("Override removed", successEnvelope(z.object({}))), ...errorResponses }
});

app.openapi(removeOverrideRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        if (!canManageRoles) {
            throw new ForbiddenError("Permission denied");
        }

        const data = c.req.valid("json");

        if (data.userId === sessionUser.id) {
            throw new ValidationError("Cannot modify your own permissions");
        }

        const targetUser = await db.select().from(user).where(eq(user.id, data.userId)).limit(1);
        if (targetUser.length === 0) {
            throw new NotFoundError("User not found");
        }

        if (targetUser[0]?.isSuperAdmin) {
            throw new ValidationError("Cannot modify super admin's permissions");
        }

        assertPermissionSubset(
            delegatingUser(c),
            c.get("adminPermissions"),
            [data.permission],
        );

        await removeUserPermissionOverride(db, data.userId, data.permission);

        return ok(c, {});
    } catch (error: unknown) {
        console.error("Error removing permission override:", error);
        throw error;
    }
});

// ── List Permissions ──

const listPermissionsRoute = createRoute({
    method: "get",
    path: "/permissions",
    operationId: "dashboard.team.permissions.list",
    permission: { anyOf: [PERMISSIONS.TEAM_VIEW, PERMISSIONS.TEAM_MANAGE_ROLES] },
    agent: { stability: "internal" },
    when: "Use when listing every permission a role can hold.",
    tags: ["Admin - RBAC"],
    summary: "List all available permissions",
    responses: {
        200: jsonResponse("Permissions list", successEnvelope(z.object({
            permissions: z.array(z.object({
                id: z.string().max(100),
                name: z.string().max(150),
                description: z.string().max(500).nullable(),
                category: z.string().max(100),
            })).max(100),
            grouped: z.record(z.string().max(100), z.array(z.object({
                name: z.string().max(150),
                displayName: z.string().max(100),
                description: z.string().max(500),
                resource: z.string().max(100).optional(),
                action: z.string().max(100).optional(),
                category: z.string().max(100),
                isSensitive: z.boolean(),
            })).max(100)),
        }))),
        ...errorResponses,
    }
});

app.openapi(listPermissionsRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const canManageRoles = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_MANAGE_ROLES);
        const canViewTeam = await hasPermission(db, sessionUser.id, PERMISSIONS.TEAM_VIEW);

        if (!canManageRoles && !canViewTeam) {
            throw new ForbiddenError("Permission denied");
        }

        const allPermissions = (await db.select().from(permissions).limit(100)).map((permission) => ({
            id: permission.id.slice(0, 100),
            name: permission.name.slice(0, 150),
            description: null,
            category: permission.category.slice(0, 100),
        }));
        const groupedPermissions = Object.fromEntries(
            Object.entries(getPermissionsByCategory()).slice(0, 100).map(([category, entries]) => [
                category.slice(0, 100),
                entries.slice(0, 100).map((entry) => ({
                    name: entry.name.slice(0, 150),
                    displayName: entry.displayName.slice(0, 100),
                    description: entry.description.slice(0, 500),
                    ...(entry.resource ? { resource: entry.resource.slice(0, 100) } : {}),
                    ...(entry.action ? { action: entry.action.slice(0, 100) } : {}),
                    category: entry.category.slice(0, 100),
                    isSensitive: entry.isSensitive,
                })),
            ]),
        );

        return ok(c, {
            permissions: allPermissions,
            grouped: groupedPermissions
        });
    } catch (error: unknown) {
        console.error("Error fetching permissions:", error);
        throw error;
    }
});

// ── My Permissions ──

const myPermissionsRoute = createRoute({
    method: "get",
    path: "/my-permissions",
    operationId: "dashboard.account.permissions.get",
    permission: { allowAnyAdmin: true },
    agent: { limits: { response: 16_384 }, stability: "internal" },
    when: "Use when you need to know what the connected staff account (or this agent) is allowed to do: its roles and effective permissions.",
    tags: ["Admin - RBAC"],
    summary: "Get current user's permission context",
    responses: {
        200: jsonResponse("User permission context", successEnvelope(z.object({
            userId: z.string().max(100),
            isSuperAdmin: z.boolean(),
            roles: z.array(z.object({ id: z.string().max(100), name: z.string().max(50), displayName: z.string().max(100) })).max(ACCOUNT_ROLE_LIMIT),
            rolesTruncated: z.boolean(),
            permissions: z.array(z.string().max(150)).max(ROLE_PERMISSION_LIMIT),
            permissionsTruncated: z.boolean(),
            overrides: z.object({
                grants: z.array(z.string().max(150)).max(ACCOUNT_OVERRIDE_LIMIT),
                denials: z.array(z.string().max(150)).max(ACCOUNT_OVERRIDE_LIMIT),
                truncated: z.boolean(),
            }),
            storeOwnerName: z.string().max(100).nullable().openapi({
                description: "The store owner's name (the first active super admin), so a view-only or no-access screen can say who grants access.",
            }),
        }))),
        ...errorResponses,
    }
});

app.openapi(myPermissionsRoute, async (c) => {
    try {
        const sessionUser = c.get("user");
        if (!sessionUser) throw new UnauthorizedError("Unauthorized");

        const db = c.get("db");

        const [context, [owner]] = await Promise.all([
            getUserPermissionContext(db, sessionUser.id),
            db.select({ name: user.name }).from(user)
                .where(and(eq(user.isSuperAdmin, true), eq(user.banned, false)))
                .orderBy(user.createdAt)
                .limit(1),
        ]);

        if (!context) {
            throw new NotFoundError("User not found");
        }

        const accountRoles = context.roles.slice(0, ACCOUNT_ROLE_LIMIT).map((role) => ({
            id: role.id.slice(0, 100),
            name: role.name.slice(0, 50),
            displayName: role.displayName.slice(0, 100),
        }));
        const accountPermissions = Array.from(context.effectivePermissions);
        const grants = context.overrides.grants.slice(0, ACCOUNT_OVERRIDE_LIMIT);
        const denials = context.overrides.denials.slice(0, ACCOUNT_OVERRIDE_LIMIT);
        return ok(c, {
            userId: context.userId.slice(0, 100),
            isSuperAdmin: context.isSuperAdmin,
            roles: accountRoles,
            rolesTruncated: context.roles.length > accountRoles.length,
            permissions: accountPermissions.slice(0, ROLE_PERMISSION_LIMIT).map((name) => name.slice(0, 150)),
            permissionsTruncated: accountPermissions.length > ROLE_PERMISSION_LIMIT,
            overrides: {
                grants: grants.map((name) => name.slice(0, 150)),
                denials: denials.map((name) => name.slice(0, 150)),
                truncated: context.overrides.grants.length > grants.length
                    || context.overrides.denials.length > denials.length,
            },
            storeOwnerName: owner?.name.trim().slice(0, 100) || null,
        });
    } catch (error: unknown) {
        console.error("Error fetching user permissions:", error);
        throw error;
    }
});

export { app as adminRbacRoutes };
