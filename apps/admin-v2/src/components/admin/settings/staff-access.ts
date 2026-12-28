import {
  PERMISSIONS,
  permissionPrerequisites,
  withoutUnmetPrerequisites,
  withPrerequisites,
} from "@scalius/core/auth/rbac/permissions";
import type { PermissionName } from "@scalius/core/auth/rbac/types";
import { trimCharacter } from "@scalius/shared/text-scan";

// ── Permission groups (plain merchant words; keys stay exactly as stored) ──

export type PermissionGroup =
  | "home"
  | "orders"
  | "products"
  | "customers"
  | "discounts"
  | "content"
  | "tracking"
  | "apps"
  | "settings"
  | "staff";

const GROUP_BY_RESOURCE: Record<string, PermissionGroup> = {
  dashboard: "home",
  orders: "orders",
  products: "products",
  inventory: "products",
  categories: "products",
  collections: "products",
  attributes: "products",
  reviews: "products",
  gift_cards: "products",
  customers: "customers",
  discounts: "discounts",
  pages: "content",
  objects: "content",
  media: "content",
  translations: "content",
  analytics: "tracking",
  settings: "settings",
  taxes: "settings",
  agent_access: "settings",
  webhooks: "settings",
  apps: "apps",
  team: "staff",
};

const GROUP_ORDER: PermissionGroup[] = [
  "home", "orders", "products", "customers", "discounts", "content", "tracking", "apps", "settings", "staff",
];

export const PERMISSION_GROUPS: ReadonlyArray<{ group: PermissionGroup; permissions: PermissionName[] }> =
  GROUP_ORDER.map((group) => ({
    group,
    permissions: Object.values(PERMISSIONS).filter(
      (permission) => (GROUP_BY_RESOURCE[permission.split(".")[0]!] ?? "settings") === group,
    ),
  }));

/** Shown indented under the permission it needs ("Edit products" under "View products"). */
export function isDependentPermission(permission: string): boolean {
  return permissionPrerequisites(permission).length > 0;
}

/**
 * Ticking permissions ticks what they need; unticking one unticks what depends
 * on it. The API refuses roles that break this, and a person's effective
 * access drops anything whose prerequisite is missing.
 */
export function togglePermissions(
  checked: ReadonlySet<string>,
  permissions: readonly string[],
  on: boolean,
): Set<string> {
  if (on) return withPrerequisites([...checked, ...permissions]);
  const removed = new Set(permissions);
  return withoutUnmetPrerequisites([...checked].filter((permission) => !removed.has(permission)));
}

// ── Staff status: only real facts a merchant can act on ──

export interface StaffStatusInput {
  twoFactorEnabled: boolean;
  mustChangePassword: boolean;
  mustEnrollTwoFactor: boolean;
  suspended: boolean;
  invitation?: { status: "pending" | "expired" | "delivery_failed" } | null;
}

export type StaffStatus =
  | "ready"
  | "suspended"
  | "invite_pending"
  | "invite_expired"
  | "invite_delivery_failed"
  | "password_setup"
  | "two_factor_setup";

export function getStaffStatus(user: StaffStatusInput): StaffStatus {
  if (user.suspended) return "suspended";
  if (user.invitation?.status === "delivery_failed") return "invite_delivery_failed";
  if (user.invitation?.status === "expired") return "invite_expired";
  if (user.invitation?.status === "pending") return "invite_pending";
  if (user.mustChangePassword) return "password_setup";
  // Without it only where the store requires it; anyone else may turn it on in My account.
  if (user.mustEnrollTwoFactor) return "two_factor_setup";
  return "ready";
}

// ── What the viewer may do to one staff member (the API stays authoritative) ──

export interface StaffActions {
  editAccess: boolean;
  resendInvite: boolean;
  cancelInvite: boolean;
  restore: boolean;
  suspend: boolean;
  remove: boolean;
}

export function staffActions(
  target: { id: string; isSuperAdmin: boolean; status: StaffStatus },
  viewer: { id: string; canManageStaff: boolean; canManageRoles: boolean },
): StaffActions {
  // Nobody changes their own access or the store owner's.
  const locked = target.id === viewer.id || target.isSuperAdmin;
  const invited = target.status.startsWith("invite_");
  const manage = viewer.canManageStaff && !locked;
  return {
    editAccess: viewer.canManageRoles && !locked,
    resendInvite: manage && invited,
    cancelInvite: manage && invited,
    restore: manage && target.status === "suspended",
    suspend: manage && !invited && target.status !== "password_setup" && target.status !== "suspended",
    // An invite is cancelled instead; everyone else can be removed for good.
    remove: manage && !invited,
  };
}

/** Why a row can't be opened, when that's not obvious: the owner's and your own access are fixed. */
export function lockedReason(
  target: { id: string; isSuperAdmin: boolean },
  viewer: { id: string },
): "self" | "owner" | null {
  if (target.id === viewer.id) return "self";
  return target.isSuperAdmin ? "owner" : null;
}

// ── Staff access draft: roles plus per-person overrides ──

export interface StaffAccess {
  roleIds: string[];
  grants: string[];
  denials: string[];
}

export interface RolePermissions {
  id: string;
  permissions: readonly string[];
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** The access one mark at a time, so two people's changes to different roles or permissions both stay. */
export interface AccessMarks {
  roles: Record<string, true>;
  overrides: Record<string, boolean>;
}

export const accessMarks = (access: StaffAccess): AccessMarks => ({
  roles: Object.fromEntries(access.roleIds.map((id) => [id, true as const])),
  overrides: Object.fromEntries([...access.grants.map((key) => [key, true]), ...access.denials.map((key) => [key, false])]),
});

export function accessFromMarks({ roles, overrides }: AccessMarks): StaffAccess {
  const marked = (granted: boolean) => sorted(Object.keys(overrides).filter((key) => overrides[key] === granted));
  return { roleIds: sorted(Object.keys(roles).filter((id) => roles[id])), grants: marked(true), denials: marked(false) };
}

function rolePermissionSet(roleIds: readonly string[], roles: readonly RolePermissions[]): Set<string> {
  const selected = new Set(roleIds);
  return new Set(roles.filter((role) => selected.has(role.id)).flatMap((role) => role.permissions));
}

/** What this person can actually do: overrides win over their roles, and nothing works without its prerequisite. */
export function effectivePermissions(access: StaffAccess, roles: readonly RolePermissions[]): Set<string> {
  const effective = rolePermissionSet(access.roleIds, roles);
  for (const permission of access.grants) effective.add(permission);
  for (const permission of access.denials) effective.delete(permission);
  return withoutUnmetPrerequisites(effective);
}

/** Ticking a box sets an override only when it differs from the roles. */
export function setPermission(
  access: StaffAccess,
  roles: readonly RolePermissions[],
  permission: string,
  on: boolean,
): StaffAccess {
  const fromRoles = rolePermissionSet(access.roleIds, roles).has(permission);
  const grants = access.grants.filter((key) => key !== permission);
  const denials = access.denials.filter((key) => key !== permission);
  if (on && !fromRoles) grants.push(permission);
  if (!on && fromRoles) denials.push(permission);
  return { ...access, grants, denials };
}

/** Overrides that make this person's effective access exactly `next`. */
export function setAccessPermissions(
  access: StaffAccess,
  roles: readonly RolePermissions[],
  next: ReadonlySet<string>,
): StaffAccess {
  const current = effectivePermissions(access, roles);
  let draft = access;
  for (const permission of new Set([...current, ...next])) {
    if (current.has(permission) !== next.has(permission)) {
      draft = setPermission(draft, roles, permission, next.has(permission));
    }
  }
  return draft;
}

export interface AccessChanges {
  addRoles: string[];
  removeRoles: string[];
  setOverrides: Array<{ permission: string; granted: boolean }>;
  clearOverrides: string[];
}

function overrideOf(access: StaffAccess, permission: string): boolean | undefined {
  if (access.grants.includes(permission)) return true;
  if (access.denials.includes(permission)) return false;
  return undefined;
}

/** API calls that turn `saved` into `draft`. Roles are added before any are removed. */
export function accessChanges(saved: StaffAccess, draft: StaffAccess): AccessChanges {
  const setOverrides: AccessChanges["setOverrides"] = [];
  const clearOverrides: string[] = [];
  for (const permission of sorted([...saved.grants, ...saved.denials, ...draft.grants, ...draft.denials])) {
    const before = overrideOf(saved, permission);
    const after = overrideOf(draft, permission);
    if (before === after) continue;
    if (after === undefined) clearOverrides.push(permission);
    else setOverrides.push({ permission, granted: after });
  }
  return {
    addRoles: sorted(draft.roleIds).filter((id) => !saved.roleIds.includes(id)),
    removeRoles: sorted(saved.roleIds).filter((id) => !draft.roleIds.includes(id)),
    setOverrides,
    clearOverrides,
  };
}

// ── Roles ──

const OWNER_ROLE = "super_admin";

/**
 * The server's rule for handing out a role: only the owner hands out the
 * owner role, and staff can only give access they have themselves.
 */
export function canGrantRole(
  role: { name: string; permissions: readonly string[] },
  viewer: { isOwner: boolean; permissions: ReadonlySet<string> },
): boolean {
  if (viewer.isOwner) return true;
  return role.name !== OWNER_ROLE && role.permissions.every((permission) => viewer.permissions.has(permission));
}

/** Stored role key from the name the merchant types (lowercase, digits, underscores). */
export function roleKey(displayName: string, fallback: () => string = () => `role_${Date.now().toString(36)}`): string {
  const key = trimCharacter(displayName.toLowerCase().replace(/[^a-z0-9]+/g, "_"), "_").slice(0, 50);
  return key || fallback();
}
