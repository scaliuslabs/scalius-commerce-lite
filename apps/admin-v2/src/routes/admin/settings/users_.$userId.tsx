import { useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminAuthUsersById,
  deleteApiV1AdminRbacUserPermissions,
  deleteApiV1AdminRbacUserRoles,
  postApiV1AdminAuthUsersByIdResendSetup,
  postApiV1AdminAuthUsersByIdSuspension,
  postApiV1AdminRbacUserPermissions,
  postApiV1AdminRbacUserRoles,
} from "@scalius/api-client/sdk";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ReadOnlyValue } from "~/components/ui/field";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useSaveBar, problemsAt } from "~/components/admin/shared/SaveBar";
import { SettingsLoadFailure } from "~/components/admin/settings/SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsPage } from "~/components/admin/settings/SettingsPage";
import {
  AppPermissionChecklist,
  PermissionChecklist,
  failure,
  saveFailure,
  useAccessRefresh,
  useRoleName,
  useGiver,
  useViewer,
} from "~/components/admin/settings/UsersSettings";
import {
  accessChanges,
  accessFromMarks,
  accessMarks,
  canGrantRole,
  effectivePermissions,
  getStaffStatus,
  setAccessPermissions,
  staffActions,
  type StaffAccess,
  type StaffActions,
  type StaffStatus,
} from "~/components/admin/settings/staff-access";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { apiClient, apiData } from "~/lib/api";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import type { AdminUser } from "~/lib/api-query-options/rbac";
import { rolesQuery, staffQuery } from "~/lib/api-query-options/settings-screens";
import { queryKeys } from "~/lib/query-keys";
import { RouteErrorComponent } from "~/lib/route-error";
import { useMessages } from "~/i18n";
import { settingsMessages, settingsNavMessages } from "~/i18n/settings";
import { usersMessages } from "~/i18n/settings-users";
import { settingsHead } from "~/components/admin/settings/settings-nav";
import { useCommand } from "~/lib/use-command";

// Stopgap until `pnpm generate:sdk` adds postApiV1AdminAuthUsersByIdRemove.
const removeStaff = (id: string) =>
  apiData(apiClient.post<{ success: boolean; data: { message: string } }>({
    url: "/api/v1/admin/auth/users/{id}/remove",
    path: { id },
  }));

// One staff member, Shopify style: their roles and permissions, then the
// account actions at the bottom (restore, suspend, cancel invite, remove).
export const Route = createFileRoute("/admin/settings/users_/$userId")({
  loader: ({ context: { queryClient } }) =>
    Promise.allSettled([queryClient.ensureQueryData(staffQuery), queryClient.ensureQueryData(rolesQuery)]),
  head: () => settingsHead("users"),
  errorComponent: RouteErrorComponent,
  component: StaffMemberPage,
});

function StaffMemberPage() {
  const { userId } = Route.useParams();
  const t = useMessages(usersMessages);
  const nav = useMessages(settingsNavMessages);
  const viewer = useViewer();
  const staff = useQuery(staffQuery);
  const member = staff.data?.find((candidate) => candidate.id === userId);
  const back = { to: "/admin/settings/users" as const, label: nav("users") };

  if (staff.isError) {
    return (
      <SettingsPage page="users" back={back} title={nav("users")}>
        <SettingsLoadFailure title={t("staffTitle")} onRetry={staff.refetch} />
      </SettingsPage>
    );
  }
  if (!staff.data) {
    return (
      <SettingsPage page="users" back={back} title={nav("users")}>
        <SettingsCardLoading />
      </SettingsPage>
    );
  }
  if (!member) {
    return (
      <SettingsPage page="users" back={back} title={nav("users")}>
        <SettingsCard description={t("notFound")} />
      </SettingsPage>
    );
  }

  const status = getStaffStatus(member);
  const actions = staffActions({ id: member.id, isSuperAdmin: member.isSuperAdmin, status }, viewer);
  return (
    <SettingsPage
      page="users"
      back={back}
      title={member.name}
      actions={status !== "ready" ? <Badge variant="secondary">{t(status)}</Badge> : null}
    >
      <SettingsCard title={t("staffDetails")} action={actions.resendInvite ? <ResendInvite member={member} status={status} /> : null}>
        <ReadOnlyValue label={t("email")} value={member.email} />
        <ReadOnlyValue label={t("twoStepSignIn")} value={t(member.twoFactorEnabled ? "twoStepOn" : "twoStepOff")} />
      </SettingsCard>
      {actions.editAccess ? <StaffAccessForm key={member.id} member={member} /> : null}
      <AccountActions member={member} actions={actions} />
    </SettingsPage>
  );
}

function ResendInvite({ member, status }: { member: AdminUser; status: StaffStatus }) {
  const t = useMessages(usersMessages);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const resend = useCommand({
    mutationFn: () => apiData(postApiV1AdminAuthUsersByIdResendSetup({ path: { id: member.id } })),
    onSuccess: () => toast.success(t("inviteSent")),
    onError: async (error) => {
      const status = error instanceof AdminApiResponseError ? error.status : null;
      if (status !== 409 && status !== 404) return toast.error(failure(error, t, t("actionFailed")));
      // Accepted or cancelled since this page loaded: the reload below shows where it stands.
      toast.error(t("inviteNotPending"));
      if (status === 404) await navigate({ to: "/admin/settings/users" });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers.all }),
  });
  return (
    <Button type="button" variant="outline" size="sm" loading={resend.isPending} onClick={() => resend.mutate()}>
      {status === "invite_expired" ? t("sendNewInvite") : t("resendInvite")}
    </Button>
  );
}

const accessOf = (member: AdminUser): StaffAccess => ({ roleIds: member.roles.map((role) => role.id), ...member.overrides });

function StaffAccessForm({ member }: { member: AdminUser }) {
  const t = useMessages(usersMessages);
  const common = useMessages(settingsMessages);
  const roleName = useRoleName();
  const refresh = useAccessRefresh();
  const { data: roles, isError, refetch } = useQuery(rolesQuery);
  const viewer = useGiver(roles);
  const { draft: marks, setDraft: setMarks, base, entry } = useRecordDraft(member, {
    toDraft: (from) => accessMarks(accessOf(from!)),
    send: async (next, from) => {
      const changes = accessChanges(accessOf(from!), accessFromMarks(next));
      const userId = member.id;
      try {
        for (const roleId of changes.addRoles) await apiData(postApiV1AdminRbacUserRoles({ body: { userId, roleId } }));
        for (const roleId of changes.removeRoles) await apiData(deleteApiV1AdminRbacUserRoles({ body: { userId, roleId } }));
        for (const { permission, granted } of changes.setOverrides) {
          await apiData(postApiV1AdminRbacUserPermissions({ body: { userId, permission, granted } }));
        }
        for (const permission of changes.clearOverrides) {
          await apiData(deleteApiV1AdminRbacUserPermissions({ body: { userId, permission } }));
        }
      } finally {
        // Some calls may have landed before a failure; always reload what's true.
        await refresh();
      }
    },
  });
  const saved = accessOf(base!);
  const draft = accessFromMarks(marks);
  const setDraft = (next: StaffAccess) => setMarks(accessMarks(next));
  // A partial list would turn into wrong changes; don't edit what we can't fully see.
  const locked = !roles || member.rolesTruncated || member.overridesTruncated;
  const noRole = draft.roleIds.length === 0;
  useSaveBar({
    ...entry,
    locked,
    problems: problemsAt({ "staff-roles": noRole && t("pickRole") }),
    save: () => entry.save().catch((error: unknown) => {
      throw saveFailure(error, t, common("saveFailed"));
    }),
  });
  if (isError) return <SettingsLoadFailure title={t("roles")} onRetry={refetch} />;
  if (!roles) return <SettingsCardLoading />;
  const effective = effectivePermissions(draft, roles);
  const canGrant = (permission: string) => viewer.isOwner || viewer.permissions.has(permission);
  const boxes = {
    id: `staff-${member.id}`,
    checked: effective,
    disabled: locked,
    onChange: (next: Set<string>) => setDraft(setAccessPermissions(draft, roles, next)),
  };
  return (
    <>
      <SettingsCard title={t("roles")} description={roles.some((role) => !canGrantRole(role, viewer)) ? t("onlyYourAccess") : undefined}>
        <div id="staff-roles" role="group" aria-label={t("roles")}>
          {roles.map((role) => {
            const held = draft.roleIds.includes(role.id);
            return (
              <label key={role.id} className="flex min-h-11 items-start gap-3 py-2.5 text-body">
                <span className="flex h-lh items-center">
                  <Checkbox
                    checked={held}
                    // Anyone may take a role away; only roles within your own access can be given.
                    disabled={locked || (!held && !canGrantRole(role, viewer))}
                    onCheckedChange={(on) =>
                      setDraft({
                        ...draft,
                        roleIds: on === true ? [...draft.roleIds, role.id] : draft.roleIds.filter((id) => id !== role.id),
                      })}
                  />
                </span>
                {roleName(role)}
              </label>
            );
          })}
        </div>
        {noRole ? <p role="alert" className="text-body text-destructive">{t("pickRole")}</p> : null}
      </SettingsCard>
      <SettingsCard
        title={t("permissions")}
        description={member.rolesTruncated || member.overridesTruncated ? t("accessTooLarge") : t("personalHelp")}
        rows={
          <>
            <PermissionChecklist {...boxes} canGrant={canGrant} />
            <AppPermissionChecklist {...boxes} saved={effectivePermissions(saved, roles)} denied={draft.denials} />
          </>
        }
      />
    </>
  );
}

/** The account actions, bottom-left and apart from the save bar (Shopify's staff page). */
function AccountActions({ member, actions }: { member: AdminUser; actions: StaffActions }) {
  const t = useMessages(usersMessages);
  const common = useMessages(settingsMessages);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<"suspend" | "cancelInvite" | "remove" | null>(null);
  const reload = () => queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers.all });
  const onError = (error: unknown) => toast.error(failure(error, t, t("actionFailed")));
  const leave = async (message: string) => {
    toast.success(message);
    setConfirm(null);
    await reload();
    await navigate({ to: "/admin/settings/users" });
  };
  const suspend = useCommand({
    mutationFn: (suspended: boolean) =>
      apiData(postApiV1AdminAuthUsersByIdSuspension({ path: { id: member.id }, body: { suspended } })),
    onSuccess: async (_, suspended) => {
      toast.success(t(suspended ? "accessSuspended" : "restored"));
      setConfirm(null);
      await reload();
    },
    onError,
  });
  const cancelInvite = useCommand({
    mutationFn: () => apiData(deleteApiV1AdminAuthUsersById({ path: { id: member.id } })),
    onSuccess: () => leave(t("inviteCancelled")),
    onError: async (error) => {
      const status = error instanceof AdminApiResponseError ? error.status : null;
      if (status !== 409 && status !== 404) return onError(error);
      // Accepted or cancelled since this page loaded: say so and show where it stands now.
      toast.error(t("inviteNotPending"));
      setConfirm(null);
      await reload();
      // A cancelled invite took the person with it.
      if (status === 404) await navigate({ to: "/admin/settings/users" });
    },
  });
  const remove = useCommand({
    mutationFn: () => removeStaff(member.id),
    onSuccess: () => leave(t("staffRemoved")),
    onError,
  });
  const busy = suspend.isPending || cancelInvite.isPending || remove.isPending;
  if (!actions.restore && !actions.suspend && !actions.cancelInvite && !actions.remove) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {actions.restore ? (
        <Button type="button" variant="outline" disabled={busy} loading={suspend.isPending} onClick={() => suspend.mutate(false)}>
          {t("restoreAccess")}
        </Button>
      ) : null}
      {actions.suspend ? (
        <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirm("suspend")}>
          {t("suspendAccess")}
        </Button>
      ) : null}
      {actions.cancelInvite ? (
        <Button type="button" variant="destructive" disabled={busy} onClick={() => setConfirm("cancelInvite")}>
          {t("cancelInvite")}
        </Button>
      ) : null}
      {actions.remove ? (
        <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirm("remove")}>
          {t("removeStaff")}
        </Button>
      ) : null}
      <ConfirmDialog
        open={confirm === "suspend"}
        onOpenChange={(open) => setConfirm(open ? "suspend" : null)}
        title={t("suspendTitle", { name: member.name })}
        description={t("suspendConfirm")}
        confirmLabel={t("suspend")}
        cancelLabel={common("cancel")}
        loadingLabel={t("suspending")}
        isLoading={suspend.isPending}
        onConfirm={() => suspend.mutate(true)}
      />
      <ConfirmDialog
        open={confirm === "cancelInvite"}
        onOpenChange={(open) => setConfirm(open ? "cancelInvite" : null)}
        title={t("cancelInviteTitle", { name: member.name })}
        description={t("cancelInviteConfirm")}
        confirmLabel={t("cancelInvite")}
        cancelLabel={t("keepInvite")}
        loadingLabel={t("cancellingInvite")}
        isLoading={cancelInvite.isPending}
        onConfirm={() => cancelInvite.mutate()}
      />
      <ConfirmDialog
        open={confirm === "remove"}
        onOpenChange={(open) => setConfirm(open ? "remove" : null)}
        title={t("removeTitle", { name: member.name })}
        description={t("removeConfirm")}
        confirmLabel={t("removeStaff")}
        cancelLabel={common("cancel")}
        loadingLabel={t("removing")}
        isLoading={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </div>
  );
}
