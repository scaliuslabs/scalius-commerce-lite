import { trimTrailingCharacter } from "@scalius/shared/text-scan";
import {
  getDefaultAdminPage as getCoreDefaultAdminPage,
  getPagePermission as getCorePagePermission,
  hasPageAccess as hasCorePageAccess,
  type PagePermissionConfig,
} from "@scalius/core/auth/rbac/page-permissions";

import { holdsAppPermission } from "@scalius/core/auth/rbac/app-rights";
import { ADMIN_PERMISSIONS } from "./admin-permissions";

export const ADMIN_ACCESS_DENIED_PATH = "/admin/access-denied";
/** Where staff start who may open no page of the store's own: a cashier's is their app's (routes/admin.tsx). */
export const ADMIN_ACCOUNT_PATH = "/admin/account";

/**
 * Where an owner-only page sends anyone else: connecting a developer tool or
 * AI assistant and answering its requests is the store owner's alone, so the
 * denial says that and names the owner instead of asking for a permission
 * that would not help.
 */
export const OWNER_ONLY_DENIAL = { to: ADMIN_ACCESS_DENIED_PATH, search: { only: "owner" }, replace: true } as const;

type PermissionCollection = Set<string> | string[];

export interface AdminAccessContext {
  isSuperAdmin: boolean;
  permissions: PermissionCollection;
  hasAdminAccess?: boolean;
}

function toPermissionSet(permissions: PermissionCollection): Set<string> {
  return Array.isArray(permissions) ? new Set(permissions) : permissions;
}

function normalizeAdminPath(pathname: string): string {
  if (pathname === "/admin/") return "/admin";
  return pathname.length > 1 ? trimTrailingCharacter(pathname, "/") : pathname;
}

export function getAdminPagePermission(
  pathname: string,
): PagePermissionConfig | undefined {
  return getCorePagePermission(normalizeAdminPath(pathname));
}

function hasPageAccess(
  permissions: Set<string>,
  isSuperAdmin: boolean,
  pathname: string,
): boolean {
  return hasCorePageAccess(
    permissions,
    isSuperAdmin,
    normalizeAdminPath(pathname),
  );
}

function getDefaultAdminPage(
  permissions: Set<string>,
  isSuperAdmin: boolean,
): string | null {
  return getCoreDefaultAdminPage(permissions, isSuperAdmin);
}

export function hasRbacAdminAccess({
  isSuperAdmin,
  permissions,
}: {
  isSuperAdmin: boolean;
  permissions: PermissionCollection;
}): boolean {
  const permissionCount = Array.isArray(permissions)
    ? permissions.length
    : permissions.size;
  return isSuperAdmin || permissionCount > 0;
}

/** One permission, for a route loader deciding what to prefetch (super admins hold all). */
export function hasAdminPermission(
  context: Pick<AdminAccessContext, "isSuperAdmin" | "permissions">,
  permission: string,
): boolean {
  return context.isSuperAdmin || toPermissionSet(context.permissions).has(permission);
}

/** Whether anything apps add is theirs to see: they view every app, or hold a permission of one. */
export function opensApps(context: Pick<AdminAccessContext, "isSuperAdmin" | "permissions">): boolean {
  return hasAdminPermission(context, ADMIN_PERMISSIONS.APPS_VIEW) || holdsAppPermission(context.permissions, true);
}

export function canAccessAdminPath(
  pathname: string,
  context: AdminAccessContext,
): boolean {
  const normalizedPath = normalizeAdminPath(pathname);
  if (normalizedPath === ADMIN_ACCESS_DENIED_PATH) return true;

  const hasAdminAccess =
    context.hasAdminAccess ??
    hasRbacAdminAccess({
      isSuperAdmin: context.isSuperAdmin,
      permissions: context.permissions,
    });
  if (!hasAdminAccess) return false;

  return hasPageAccess(
    toPermissionSet(context.permissions),
    context.isSuperAdmin,
    normalizedPath,
  );
}

export function getDefaultAdminPath(context: AdminAccessContext): string {
  const hasAdminAccess =
    context.hasAdminAccess ??
    hasRbacAdminAccess({
      isSuperAdmin: context.isSuperAdmin,
      permissions: context.permissions,
    });
  if (!hasAdminAccess) return ADMIN_ACCESS_DENIED_PATH;

  return (
    getDefaultAdminPage(
      toPermissionSet(context.permissions),
      context.isSuperAdmin,
    ) ?? ADMIN_ACCESS_DENIED_PATH
  );
}

export function shouldAllowAdminPath(
  pathname: string,
  access: boolean | AdminAccessContext,
): boolean {
  if (typeof access === "boolean") {
    return access || normalizeAdminPath(pathname) === ADMIN_ACCESS_DENIED_PATH;
  }
  return canAccessAdminPath(pathname, access);
}
