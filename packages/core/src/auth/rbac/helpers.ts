// src/lib/rbac/helpers.ts
import { eq, and, asc, count, desc, exists, inArray, ne, not, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { type Database } from "@scalius/database/client";
import { NotFoundError } from "@scalius/core/errors";
import {
  user,
  permissions,
  roles,
  rolePermissions,
  userRoles,
  userPermissions,
} from "@scalius/database/schema";
import type { AccessStep } from "./access-step";
import type { PermissionName, UserPermissionContext } from "./types";
import { getAllPermissionNames, withPrerequisites, withoutUnmetPrerequisites } from "./permissions";

/** The most permissions one role names: the platform's, and those of the installed apps. */
export const ROLE_PERMISSIONS_MAX = 400;

interface D1PermissionResolution {
  userFound: boolean;
  permissions: Set<string>;
}

/**
 * Resolve a user's effective permissions directly from D1.
 *
 * Every permission check resolves here (there is no permission cache), so a
 * revoked role grant or a new explicit denial holds on the next request.
 */
export async function getFreshUserPermissionsFromD1(
  db: Database,
  userId: string,
): Promise<Set<string>> {
  return (await resolveUserPermissionsFromD1(db, userId)).permissions;
}

/** The same for somebody a run acts for: none when they no longer exist or are suspended. */
export async function getLiveUserPermissions(db: Database, userId: string): Promise<Set<string>> {
  return (await resolveUserPermissionsFromD1(db, userId, liveStaffSql(user.id))).permissions;
}

/** One permission, or any one of a list. A payload with no narrower resource contract is visible only to super-admins. */
export type StaffPermissionRequirement = PermissionName | "super_admin" | readonly PermissionName[];

/**
 * Fresh set-based recipient authority: the same grants, explicit denials and
 * prerequisite closure as the resolver, plus current session ban semantics.
 * Kept in SQL so device fan-out needs no per-user permission/cache reads.
 */
export function staffPermissionSql(ownerId: SQLWrapper, required: StaffPermissionRequirement): SQL {
  const staff = alias(user, "recipient_staff");
  const holds = (permission: PermissionName) => sql`(${sql.join(
    [...withPrerequisites([permission])].map((name) => sql`EXISTS (
      SELECT 1 FROM ${permissions}
      WHERE ${permissions.name} = ${name}
        AND NOT EXISTS (SELECT 1 FROM ${userPermissions}
          WHERE ${userPermissions.userId} = ${staff.id}
            AND ${userPermissions.permissionId} = ${permissions.id}
            AND ${userPermissions.granted} = 0)
        AND (EXISTS (SELECT 1 FROM ${userPermissions}
          WHERE ${userPermissions.userId} = ${staff.id}
            AND ${userPermissions.permissionId} = ${permissions.id}
            AND ${userPermissions.granted} = 1)
          OR EXISTS (SELECT 1 FROM ${userRoles}
            INNER JOIN ${rolePermissions} ON ${rolePermissions.roleId} = ${userRoles.roleId}
            WHERE ${userRoles.userId} = ${staff.id}
              AND ${rolePermissions.permissionId} = ${permissions.id}))
    )`), sql` AND `,
  )})`;
  const effective = required === "super_admin" ? sql`1 = 0`
    : sql.join((typeof required === "string" ? [required] : required).map(holds), sql` OR `);
  return staffSql(ownerId, sql`(${staff.isSuperAdmin} = 1 OR (${effective}))`);
}

/** The staff member exists and is not suspended (a ban that ran out no longer counts). */
export function liveStaffSql(ownerId: SQLWrapper): SQL {
  return staffSql(ownerId, sql`1 = 1`);
}

function staffSql(ownerId: SQLWrapper, condition: SQL): SQL {
  const staff = alias(user, "recipient_staff");
  return sql`EXISTS (SELECT 1 FROM ${user} AS ${sql.identifier("recipient_staff")}
    WHERE ${staff.id} = ${ownerId}
      AND (${staff.banned} = 0 OR ${staff.banned} IS NULL
        OR (${staff.banExpires} IS NOT NULL AND ${staff.banExpires} <= unixepoch()))
      AND ${condition})`;
}

/**
 * Get all effective permissions for a user
 * Resolution order:
 * 1. Super admin -> all permissions
 * 2. User-level denials (explicit deny overrides)
 * 3. User-level grants (explicit grant overrides)
 * 4. Role-based permissions (union of all assigned roles)
 */
export async function getUserPermissions(
  db: Database,
  userId: string,
  knownIsSuperAdmin = false,
): Promise<Set<string>> {
  // Route middleware already loaded this flag from authoritative D1 session
  // state. Do not let a lagging seeded permission row make the API disagree
  // with the Admin shell about super-admin authority.
  if (knownIsSuperAdmin) {
    return new Set(getAllPermissionNames());
  }
  // One batch from the database, the authority: no snapshot can outlive a
  // role change.
  return (await resolveUserPermissionsFromD1(db, userId)).permissions;
}

async function resolveUserPermissionsFromD1(
  db: Database,
  userId: string,
  condition?: SQL,
): Promise<D1PermissionResolution> {
  // Keep the user/super-admin row, role grants, and user overrides in one D1
  // batch so every result comes from the same authoritative recheck.
  const [userResult, rolePerms, overrides] = await db.batch([
    db.select({ id: user.id, isSuperAdmin: user.isSuperAdmin })
      .from(user).where(and(eq(user.id, userId), condition)).limit(1),
    db.select({ permissionName: permissions.name })
      .from(userRoles)
      .innerJoin(rolePermissions, eq(userRoles.roleId, rolePermissions.roleId))
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(eq(userRoles.userId, userId)),
    db.select({ permissionName: permissions.name, granted: userPermissions.granted })
      .from(userPermissions)
      .innerJoin(permissions, eq(userPermissions.permissionId, permissions.id))
      .where(eq(userPermissions.userId, userId)),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle D1 batch typing limitation
  ] as any) as [
    { id: string; isSuperAdmin: boolean | null }[],
    { permissionName: string }[],
    { permissionName: string; granted: boolean }[],
  ];

  const userData = userResult[0];
  if (!userData) {
    return { userFound: false, permissions: new Set() };
  }

  if (userData.isSuperAdmin) {
    return {
      userFound: true,
      permissions: new Set(getAllPermissionNames()),
    };
  }

  return {
    userFound: true,
    permissions: effectivePermissions(
      rolePerms.map((rolePermission) => rolePermission.permissionName),
      overrides.map((override) => [override.permissionName, override.granted]),
    ),
  };
}

/**
 * What a person may do: their roles' permissions, with their own grants and
 * denials over them. "Edit products" without "View products" grants nothing: a
 * denied or missing prerequisite takes its dependents with it.
 */
export function effectivePermissions(fromRoles: Iterable<string>, overrides: Iterable<readonly [name: string, granted: boolean]>): Set<string> {
  const names = new Set(fromRoles);
  for (const [name, granted] of overrides) {
    if (granted) names.add(name);
    else names.delete(name);
  }
  return withoutUnmetPrerequisites(names);
}

/** How many people hold each permission of one resource by name, a suspended one included; the store owner needs none. */
export async function countPermissionHolders(db: Database, resource: string): Promise<Map<string, number>> {
  const own = (granted: boolean) => exists(db.select({ id: userPermissions.id }).from(userPermissions)
    .where(and(eq(userPermissions.userId, user.id), eq(userPermissions.permissionId, permissions.id), eq(userPermissions.granted, granted))));
  const fromRole = exists(db.select({ id: userRoles.id }).from(userRoles)
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, userRoles.roleId))
    .where(and(eq(userRoles.userId, user.id), eq(rolePermissions.permissionId, permissions.id))));
  const rows = await db.select({ name: permissions.name, people: count() }).from(permissions)
    .innerJoin(user, and(ne(user.isSuperAdmin, true), or(own(true), and(fromRole, not(own(false))))))
    .where(eq(permissions.resource, resource)).groupBy(permissions.name);
  return new Map(rows.map((row) => [row.name, Number(row.people)]));
}

/** The roles and the own grants and denials of some people, as stored. */
export interface StoredAccess {
  /** Everyone asked for but the store owner, whose rights no role or override changes. */
  people: Map<string, { roleIds: Set<string>; overrides: Map<string, boolean> }>;
  /** The permissions of each role any of them holds. */
  rolePermissions: Map<string, string[]>;
}

/** Reads one person, or everyone who holds a role: four statements in one batch, whatever their number. */
export async function readStoredAccess(db: Database, who: { userId: string } | { roleId: string }): Promise<StoredAccess> {
  const asked = (column: typeof user.id | typeof userRoles.userId | typeof userPermissions.userId) => "userId" in who
    ? eq(column, who.userId)
    : inArray(column, db.select({ id: userRoles.userId }).from(userRoles).where(eq(userRoles.roleId, who.roleId)));
  const [users, held, granted, overrides] = await db.batch([
    db.select({ id: user.id, isSuperAdmin: user.isSuperAdmin }).from(user).where(asked(user.id)),
    db.select({ userId: userRoles.userId, roleId: userRoles.roleId }).from(userRoles).where(asked(userRoles.userId)),
    db.select({ roleId: rolePermissions.roleId, name: permissions.name }).from(rolePermissions)
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(inArray(rolePermissions.roleId, db.select({ id: userRoles.roleId }).from(userRoles).where(asked(userRoles.userId)))),
    db.select({ userId: userPermissions.userId, name: permissions.name, granted: userPermissions.granted }).from(userPermissions)
      .innerJoin(permissions, eq(userPermissions.permissionId, permissions.id))
      .where(asked(userPermissions.userId)),
  ] as const);
  const access: StoredAccess = {
    people: new Map(users.filter((row) => !row.isSuperAdmin).map((row) => [row.id, { roleIds: new Set(), overrides: new Map() }])),
    rolePermissions: new Map(),
  };
  for (const row of held) access.people.get(row.userId)?.roleIds.add(row.roleId);
  for (const row of overrides) access.people.get(row.userId)?.overrides.set(row.name, row.granted);
  for (const row of granted) access.rolePermissions.set(row.roleId, [...(access.rolePermissions.get(row.roleId) ?? []), row.name]);
  return access;
}

/**
 * Get full permission context for a user (for frontend use)
 */
export async function getUserPermissionContext(
  db: Database,
  userId: string
): Promise<UserPermissionContext | null> {
  // Get user details
  const userResult = await db
    .select({
      id: user.id,
      isSuperAdmin: user.isSuperAdmin,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  if (userResult.length === 0) {
    return null;
  }

  const userData = userResult[0];
  if (!userData) return null;

  // Get assigned roles
  const userRoleData = await db
    .select({
      id: roles.id,
      name: roles.name,
      displayName: roles.displayName,
    })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(eq(userRoles.userId, userId));

  // Get user permission overrides
  const overrides = await db
    .select({
      permissionName: permissions.name,
      granted: userPermissions.granted,
    })
    .from(userPermissions)
    .innerJoin(permissions, eq(userPermissions.permissionId, permissions.id))
    .where(eq(userPermissions.userId, userId))
    .orderBy(asc(permissions.name));

  const grants: PermissionName[] = [];
  const denials: PermissionName[] = [];

  for (const override of overrides) {
    if (override.granted) {
      grants.push(override.permissionName as PermissionName);
    } else {
      denials.push(override.permissionName as PermissionName);
    }
  }

  // Get effective permissions
  const effectivePermissions = await getUserPermissions(db, userId);

  return {
    userId,
    isSuperAdmin: userData.isSuperAdmin ?? false,
    roles: userRoleData,
    effectivePermissions: effectivePermissions as Set<PermissionName>,
    overrides: {
      grants,
      denials,
    },
  };
}

/**
 * Check if a user is super admin
 */
export async function isSuperAdmin(
  db: Database,
  userId: string
): Promise<boolean> {
  const result = await db
    .select({ isSuperAdmin: user.isSuperAdmin })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  return result.length > 0 && result[0]?.isSuperAdmin === true;
}

/**
 * Get all roles with their permissions
 */
export async function getAllRolesWithPermissions(
  db: Database,
  options: { limit?: number; offset?: number } = {},
) {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 51));
  const offset = Math.max(0, options.offset ?? 0);
  const allRoles = await db
    .select()
    .from(roles)
    .orderBy(desc(roles.createdAt), desc(roles.id))
    .limit(limit)
    .offset(offset);
  const permissionRows = allRoles.length === 0
    ? []
    : await db
      .select({
        roleId: rolePermissions.roleId,
        name: permissions.name,
      })
      .from(rolePermissions)
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(inArray(rolePermissions.roleId, allRoles.map(({ id }) => id)))
      .orderBy(asc(permissions.name));
  const permissionNamesByRoleId = new Map<string, string[]>();
  for (const row of permissionRows) {
    const names = permissionNamesByRoleId.get(row.roleId) ?? [];
    names.push(row.name);
    permissionNamesByRoleId.set(row.roleId, names);
  }

  return allRoles.map((role) => ({
    id: role.id.slice(0, 100),
    name: role.name.slice(0, 50),
    displayName: role.displayName.slice(0, 100),
    description: role.description?.slice(0, 500) ?? null,
    isSystem: role.isSystem,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
    permissions: (permissionNamesByRoleId.get(role.id) ?? [])
      .slice(0, ROLE_PERMISSIONS_MAX)
      .map((name) => name.slice(0, 150)),
    permissionsTruncated: (permissionNamesByRoleId.get(role.id)?.length ?? 0) > ROLE_PERMISSIONS_MAX,
  }));
}

/**
 * Get permissions for a specific role
 */
export async function getRolePermissions(
  db: Database,
  roleId: string
): Promise<string[]> {
  const perms = await db
    .select({ name: permissions.name })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(eq(rolePermissions.roleId, roleId))
    .orderBy(asc(permissions.name));

  return perms.map((p) => p.name);
}

/**
 * Assign a role to a user
 */
export async function assignRoleToUser(
  db: Database,
  userId: string,
  roleId: string,
  assignedBy?: string,
  step: AccessStep = [],
): Promise<void> {
  const id = crypto.randomUUID();
  const assignedAt = new Date();
  // The person's record changes with their roles (the staff directory's
  // updatedAt), in the same batch.
  await db.batch([
    ...step,
    db.insert(userRoles).values({
      id,
      userId,
      roleId,
      assignedBy: assignedBy ?? null,
      createdAt: assignedAt,
    }),
    db.update(user).set({ updatedAt: sql`unixepoch()` }).where(eq(user.id, userId)),
  ] as unknown as Parameters<Database["batch"]>[0]);
}

/**
 * Remove a role from a user
 */
export async function removeRoleFromUser(
  db: Database,
  userId: string,
  roleId: string,
  step: AccessStep = [],
): Promise<void> {
  await db.batch([
    ...step,
    db
      .delete(userRoles)
      .where(and(eq(userRoles.userId, userId), eq(userRoles.roleId, roleId))),
    db.update(user).set({ updatedAt: sql`unixepoch()` }).where(eq(user.id, userId)),
  ] as unknown as Parameters<Database["batch"]>[0]);
}

/**
 * Set a permission override for a user
 */
export async function setUserPermissionOverride(
  db: Database,
  userId: string,
  permissionName: string,
  granted: boolean,
  assignedBy?: string,
  step: AccessStep = [],
): Promise<void> {
  // Get permission ID
  const permResult = await db
    .select({ id: permissions.id })
    .from(permissions)
    .where(eq(permissions.name, permissionName))
    .limit(1);

  if (permResult.length === 0) {
    throw new NotFoundError(`Permission "${permissionName}" not found`);
  }

  const permissionId = permResult[0]?.id;
  if (!permissionId) {
    throw new NotFoundError(`Permission "${permissionName}" not found`);
  }

  // Check if override already exists
  const existing = await db
    .select({ id: userPermissions.id })
    .from(userPermissions)
    .where(
      and(
        eq(userPermissions.userId, userId),
        eq(userPermissions.permissionId, permissionId)
      )
    )
    .limit(1);

  const write = existing[0]
    ? db.update(userPermissions).set({ granted, assignedBy: assignedBy ?? null }).where(eq(userPermissions.id, existing[0].id))
    : db.insert(userPermissions).values({
      id: crypto.randomUUID(),
      userId,
      permissionId,
      granted,
      assignedBy: assignedBy ?? null,
      createdAt: new Date(),
    });
  await db.batch([...step, write] as unknown as Parameters<Database["batch"]>[0]);
}

/**
 * Remove a permission override for a user
 */
export async function removeUserPermissionOverride(
  db: Database,
  userId: string,
  permissionName: string,
  step: AccessStep = [],
): Promise<void> {
  // Get permission ID
  const permResult = await db
    .select({ id: permissions.id })
    .from(permissions)
    .where(eq(permissions.name, permissionName))
    .limit(1);

  if (permResult.length === 0) {
    return; // Permission doesn't exist, nothing to remove
  }

  const permId = permResult[0]?.id;
  if (!permId) return;

  await db.batch([
    ...step,
    db.delete(userPermissions).where(and(eq(userPermissions.userId, userId), eq(userPermissions.permissionId, permId))),
  ] as unknown as Parameters<Database["batch"]>[0]);
}

/**
 * Check if user has admin access (at least one permission or is super admin)
 */
export async function hasAdminAccess(
  db: Database,
  userId: string
): Promise<boolean> {
  // Check if super admin
  const userResult = await db
    .select({ isSuperAdmin: user.isSuperAdmin })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  if (userResult.length === 0) {
    return false;
  }

  if (userResult[0]?.isSuperAdmin) {
    return true;
  }

  // Check if user has any permissions (through roles or overrides)
  const permissions = await getUserPermissions(db, userId);
  return permissions.size > 0;
}
