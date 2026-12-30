import { Suspense, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Link, useRouteContext, useRouter } from "@tanstack/react-router";
import { ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "~/lib/toast";
import { postApiV1AdminAuthUsers } from "@scalius/api-client/sdk";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { cn } from "@scalius/shared/utils";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { usePermissions } from "~/contexts/PermissionContext";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { readApiFieldIssues } from "~/lib/api-field-errors";
import { refreshAdminRouteContext } from "~/lib/admin-route-context";
import { apiData } from "~/lib/api";
import { lazy } from "~/lib/lazy";
import { appPermissionsQueryOptions, type AppPermissions } from "~/lib/api-query-options/app-permissions";
import type { AdminUser, RbacRole } from "~/lib/api-query-options/rbac";
import { appOfPermission } from "@scalius/core/auth/rbac/app-rights";
import { rolesQuery, staffQuery } from "~/lib/api-query-options/settings-screens";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { builtInRoleKey } from "@scalius/shared/built-in-roles";
import { builtInRoleMessages, permissionGroupMessages, permissionMessages, usersMessages } from "~/i18n/settings-users";
import { useSaveBar, problemsAt } from "../shared/SaveBar";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsDialog, SettingsField, SettingsCardLoading } from "./SettingsPage";
import {
  PERMISSION_GROUPS,
  canGrantRole,
  getStaffStatus,
  isDependentPermission,
  lockedReason,
  staffActions,
  togglePermissions,
} from "./staff-access";
import { FieldRow } from "~/components/ui/field";
import { MerchantError } from "~/lib/merchant-error";

export type UsersMessages = (key: keyof typeof usersMessages.en, vars?: Record<string, string | number>) => string;

const EMAIL = /^\S+@\S+\.\S+$/;

export function useViewer() {
  const { user } = useRouteContext({ from: "/admin" });
  const { hasPermission, isSuperAdmin, permissions } = usePermissions();
  return {
    id: user.id,
    isOwner: isSuperAdmin,
    permissions,
    canManageStaff: hasPermission(PERMISSIONS.TEAM_MANAGE),
    canManageRoles: hasPermission(PERMISSIONS.TEAM_MANAGE_ROLES),
  };
}
type Viewer = ReturnType<typeof useViewer>;

/** An app's permissions the viewer may give: the API says which (`mayGive`). */
function givable(apps: readonly AppPermissions[]): string[] {
  return apps.flatMap((app) => [app.use, ...app.rights]).filter((entry) => entry.mayGive).map((entry) => entry.permission);
}

/** The viewer, whose permissions here are all they may give in these roles; asks about apps' only when a role has one they do not hold. */
export function useGiver(roles: readonly Pick<RbacRole, "permissions">[] | undefined): Viewer {
  const viewer = useViewer();
  const asks = !viewer.isOwner && (roles ?? []).some((role) => role.permissions.some((name) => appOfPermission(name) !== null && !viewer.permissions.has(name)));
  const { data } = useQuery({ ...appPermissionsQueryOptions(), enabled: asks });
  return useMemo(() => (asks && data ? { ...viewer, permissions: new Set([...viewer.permissions, ...givable(data)]) } : viewer), [asks, data, viewer]);
}

/** Built-in roles in the merchant's language; custom roles as typed. */
export function useRoleName() {
  const builtIn = useMessages(builtInRoleMessages);
  return (role: { name: string; displayName: string }) => {
    const key = builtInRoleKey(role.name);
    return key ? builtIn(key) : role.displayName;
  };
}

/** Roles and access changed: reload staff and roles, then the signed-in admin's own permissions. */
export function useAccessRefresh() {
  const queryClient = useQueryClient();
  const router = useRouter();
  return async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers.all }),
      queryClient.invalidateQueries({ queryKey: queryKeys.rbac.all }),
    ]);
    await refreshAdminRouteContext(router);
  };
}

/**
 * An invitation gives the person their role at once (they count as its staff
 * while the invite is pending), so the staff list and the roles' counts both
 * read again: refreshing only the list left a role at "0 staff".
 */
export function afterStaffInvited(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers.all }),
    queryClient.invalidateQueries({ queryKey: queryKeys.rbac.all }),
  ]);
}

export function failure(error: unknown, t: UsersMessages, fallback: string, conflict?: string): string {
  if (error instanceof AdminApiResponseError) {
    if (error.status === 403) return t("noAuthority");
    if (error.status === 409 && conflict) return conflict;
    // The API refuses to suspend the last active administrator.
    if (error.status === 400 && /last active administrator/i.test(error.message)) return t("lastManager");
  }
  return fallback;
}

/** A save-bar rejection: field problems pass through to be marked in place; the rest in plain words. */
export function saveFailure(error: unknown, t: UsersMessages, fallback: string, conflict?: string): Error {
  return readApiFieldIssues(error) ? (error as Error) : new MerchantError(failure(error, t, fallback, conflict));
}

/**
 * Permissions in collapsible sections, Shopify style: each section has an
 * "All" box, and actions sit under the view permission they need. Ticking an
 * action ticks what it needs; unticking a view unticks what depends on it.
 * Permissions the viewer can't hand out are shown but disabled.
 */
export function PermissionChecklist({ id, ...boxes }: PermissionBoxes & { id: string }) {
  const group = useMessages(permissionGroupMessages);
  const label = useMessages(permissionMessages);
  return PERMISSION_GROUPS.map(({ group: key, permissions }) => (
    <PermissionSection key={key} id={`${id}-${key}`} title={group(key)} {...boxes} permissions={permissions.map((name) => ({ name, content: label(name) }))} />
  ));
}

export interface PermissionBoxes {
  checked: ReadonlySet<string>;
  disabled: boolean;
  canGrant?: (permission: string) => boolean;
  onChange: (next: Set<string>) => void;
}

/** One collapsible section of the checklist. */
export function PermissionSection({ id, title, permissions, checked, disabled, canGrant = () => true, onChange }: PermissionBoxes & {
  id: string;
  title: string;
  permissions: ReadonlyArray<{ name: string; content: ReactNode }>;
}) {
  const t = useMessages(usersMessages);
  const on = permissions.filter(({ name }) => checked.has(name)).length;
  const changeable = permissions.map(({ name }) => name).filter(canGrant);
  return (
    <div className="border-t border-border first:border-t-0">
      <Collapsible>
        <div className="flex min-h-12 items-center gap-3 px-4">
          <Checkbox
            aria-label={t("allIn", { group: title })}
            checked={on === permissions.length ? true : on > 0 ? "indeterminate" : false}
            disabled={disabled || changeable.length === 0}
            onCheckedChange={(value) => onChange(togglePermissions(checked, changeable, value === true))}
          />
          <CollapsibleTrigger asChild>
            <button type="button" className="group flex min-h-12 flex-1 items-center gap-2 text-start text-body">
              <span id={id} className="flex-1 font-medium">{title}</span>
              <span className="text-muted-foreground tabular-nums">
                {t("selectedCount", { count: on, total: permissions.length })}
              </span>
              <ChevronDown className="size-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
            </button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <div role="group" aria-labelledby={id} className="pb-2 ps-11 pe-4">
            {permissions.map(({ name, content }) => (
              <label
                key={name}
                className={cn("flex min-h-11 items-start gap-3 py-2.5 text-body", isDependentPermission(name) && "ps-7")}
              >
                <span className="flex h-lh items-center">
                  <Checkbox
                    checked={checked.has(name)}
                    disabled={disabled || !canGrant(name)}
                    onCheckedChange={(value) => onChange(togglePermissions(checked, [name], value === true))}
                  />
                </span>
                {content}
              </label>
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

// Their words and what each right lends: only for a store with an approved app.
const AppPermissionSections = lazy(() => import("./AppPermissionSections"));

/** The checklist's sections of apps, one each: what a role or person may hold of it. */
export function AppPermissionChecklist({ id, saved, denied, ...boxes }: Omit<PermissionBoxes, "canGrant"> & { id: string; saved: ReadonlySet<string>; denied?: readonly string[] }) {
  const { data: apps } = useQuery(appPermissionsQueryOptions());
  if (!apps || apps.length === 0) return null;
  // What is given already may be taken away, and ticked again before that is saved.
  const takable = apps.flatMap((app) => [app.use, ...app.rights])
    .filter((entry) => entry.mayTake && (boxes.checked.has(entry.permission) || saved.has(entry.permission)));
  const mayChange = new Set([...givable(apps), ...takable.map((entry) => entry.permission)]);
  return (
    <Suspense fallback={null}>
      <AppPermissionSections id={id} apps={apps} PermissionSection={PermissionSection} Badge={Badge} denied={denied} {...boxes} canGrant={(permission) => mayChange.has(permission)} />
    </Suspense>
  );
}

/** A list row: a link when it opens something, otherwise plain text with no chevron. */
function ListRow({ to, params, label, value, note }: {
  to?: "/admin/settings/users/$userId" | "/admin/settings/users/roles/$roleId";
  params?: Record<string, string>;
  label: ReactNode;
  value?: ReactNode;
  note?: ReactNode;
}) {
  const body = (
    <span className="min-w-0 flex-1">
      <span className="block text-body font-medium">{label}</span>
      {value ? <span className="block truncate text-body text-muted-foreground" title={typeof value === "string" ? value : undefined}>{value}</span> : null}
      {note ? <span className="block text-body text-muted-foreground">{note}</span> : null}
    </span>
  );
  const row = "flex min-h-14 w-full items-center gap-3 border-t border-border px-4 py-3 text-start first:border-t-0";
  if (!to) return <div className={row}>{body}</div>;
  return (
    <Link to={to} params={params as never} className={cn(row, "hover:bg-muted")}>
      {body}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </Link>
  );
}

// ── Staff ───────────────────────────────────────────────────────────────

function AddStaffForm() {
  const t = useMessages(usersMessages);
  const common = useMessages(settingsMessages);
  const roleName = useRoleName();
  const queryClient = useQueryClient();
  const roles = useQuery(rolesQuery);
  const viewer = useGiver(roles.data);
  const empty = { name: "", email: "", roleId: "" };
  const [draft, setDraft] = useState(empty);
  useSaveBar({
    fields: { name: "staff-name", email: "staff-email", roleId: "staff-role" },
    dirty: Boolean(draft.name || draft.email || draft.roleId),
    problems: problemsAt({
      "staff-name": !draft.name.trim() && t("nameRequired"),
      "staff-email": !EMAIL.test(draft.email.trim()) && t("emailInvalid"),
      "staff-role": !draft.roleId && t("chooseRole"),
    }),
    save: async () => {
      try {
        const result = await apiData(postApiV1AdminAuthUsers({
          body: { name: draft.name.trim(), email: draft.email.trim(), roleId: draft.roleId },
        }));
        if (result.emailFailed) toast.warning(t("inviteNotSent"));
        await afterStaffInvited(queryClient);
      } catch (error) {
        // The banner shows the reason; name the known conflicts in plain words.
        throw saveFailure(error, t, common("saveFailed"), t("emailTaken"));
      }
    },
    discard: () => setDraft(empty),
  });
  const list = roles.data ?? [];
  const limited = list.some((role) => !canGrantRole(role, viewer));
  // What the chosen built-in role may do; a store's own role is named by whoever made it.
  const chosenRole = builtInRoleKey(list.find((role) => role.id === draft.roleId)?.name ?? "");
  return (
    <>
      <FieldRow>
        <SettingsField id="staff-name" label={t("name")}>
          <Input
            id="staff-name"
            autoComplete="off"
            maxLength={100}
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
        </SettingsField>
        <SettingsField id="staff-email" label={t("email")}>
          <Input
            id="staff-email"
            inputMode="email"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            maxLength={320}
            value={draft.email}
            onChange={(event) => setDraft({ ...draft, email: event.target.value })}
          />
        </SettingsField>
      </FieldRow>
      {roles.isError ? (
        <SettingsLoadFailure title={t("roles")} onRetry={roles.refetch} />
      ) : (
        <SettingsField
          id="staff-role"
          label={t("role")}
          help={[
            roles.data && !list.length ? t("noRoles") : chosenRole ? t(`roleHelp_${chosenRole}`) : null,
            limited ? t("onlyYourAccess") : null,
          ].filter(Boolean).join(" ") || undefined}
        >
          <SearchableSelect
            id="staff-role"
            aria-describedby="staff-role-note"
            value={draft.roleId}
            onValueChange={(roleId) => setDraft({ ...draft, roleId })}
            disabled={!list.length}
            placeholder={t("chooseRole")}
            options={list.map((role) => ({ value: role.id, label: roleName(role), disabled: !canGrantRole(role, viewer) }))}
            triggerClassName="w-full"
          />
        </SettingsField>
      )}
    </>
  );
}

function StaffRow({ member, viewer }: { member: AdminUser; viewer: Viewer }) {
  const t = useMessages(usersMessages);
  const roleName = useRoleName();
  const status = getStaffStatus(member);
  const actions = staffActions({ id: member.id, isSuperAdmin: member.isSuperAdmin, status }, viewer);
  const openable = Object.values(actions).some(Boolean);
  const reason = lockedReason(member, viewer);
  const roleNames = member.roles.map(roleName).join(", ");
  return (
    <ListRow
      to={openable ? "/admin/settings/users/$userId" : undefined}
      params={{ userId: member.id }}
      label={
        <span className="flex flex-wrap items-center gap-2">
          {member.name}
          {reason === "self" ? <Badge variant="outline">{t("you")}</Badge> : null}
          {member.isSuperAdmin ? <Badge variant="outline">{t("owner")}</Badge> : null}
          {status !== "ready" ? <Badge variant="secondary">{t(status)}</Badge> : null}
        </span>
      }
      value={[member.email, roleNames || (member.isSuperAdmin ? "" : t("noRole"))].filter(Boolean).join(" · ")}
      note={!openable && reason && (viewer.canManageStaff || viewer.canManageRoles)
        ? t(reason === "self" ? "lockedSelf" : "lockedOwner")
        : undefined}
    />
  );
}

export function StaffCard() {
  const t = useMessages(usersMessages);
  const viewer = useViewer();
  const { data, isError, refetch } = useQuery(staffQuery);
  if (isError) return <SettingsLoadFailure title={t("staffTitle")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  return (
    <SettingsCard id="staff"
      title={t("staffTitle")}
      action={
        viewer.canManageStaff ? (
          <SettingsDialog
            title={t("addStaff")}
            description={t("addStaffHelp")}
            savedMessage={t("inviteSent")}
            saveLabel={t("sendInvite")}
            savingLabel={t("sendingInvite")}
            trigger={<Button type="button" variant="outline" size="sm">{t("addStaff")}</Button>}
          >
            <AddStaffForm />
          </SettingsDialog>
        ) : null
      }
      rows={data.map((member) => <StaffRow key={member.id} member={member} viewer={viewer} />)}
    />
  );
}

// ── Roles ───────────────────────────────────────────────────────────────

export function RolesCard() {
  const t = useMessages(usersMessages);
  const roleName = useRoleName();
  const { data, isError, refetch } = useQuery(rolesQuery);
  if (isError) return <SettingsLoadFailure title={t("rolesTitle")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  const summary = (role: RbacRole) => [
    role.permissions.length === 1 ? t("permissionCountOne") : t("permissionCount", { count: role.permissions.length }),
    t("staffCount", { count: role.staffCount }),
  ].join(" · ");
  return (
    <SettingsCard id="roles"
      title={t("rolesTitle")}
      description={data.length ? undefined : t("noRolesYet")}
      action={
        <Button type="button" variant="outline" size="sm" asChild>
          <Link to="/admin/settings/users/roles/$roleId" params={{ roleId: "new" }}>{t("addRole")}</Link>
        </Button>
      }
      rows={data.length
        ? data.map((role) => (
            <ListRow
              key={role.id}
              to="/admin/settings/users/roles/$roleId"
              params={{ roleId: role.id }}
              label={
                <span className="flex items-center gap-2">
                  {roleName(role)}
                  {role.isSystem ? <Badge variant="secondary">{t("builtIn")}</Badge> : null}
                </span>
              }
              value={summary(role)}
            />
          ))
        : null}
    />
  );
}
