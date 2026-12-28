import { useState, type ReactNode } from "react";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminRbacRolesById,
  postApiV1AdminRbacRoles,
  getApiV1AdminRbacRolesById,
  putApiV1AdminRbacRolesById,
} from "@scalius/api-client/sdk";
import { Button } from "~/components/ui/button";
import { Card, CardContent } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { ReadOnlyValue } from "~/components/ui/field";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { useSaveBar, problemsAt } from "~/components/admin/shared/SaveBar";
import { SettingsLoadFailure } from "~/components/admin/settings/SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsField, SettingsPage } from "~/components/admin/settings/SettingsPage";
import {
  AppPermissionChecklist,
  PermissionChecklist,
  failure,
  saveFailure,
  useAccessRefresh,
  useRoleName,
  useViewer,
} from "~/components/admin/settings/UsersSettings";
import { roleKey } from "~/components/admin/settings/staff-access";
import { apiData } from "~/lib/api";
import { roleQueryOptions, type RbacRole } from "~/lib/api-query-options/rbac";
import { RouteErrorComponent } from "~/lib/route-error";
import { useMessages } from "~/i18n";
import { settingsMessages, settingsNavMessages } from "~/i18n/settings";
import { usersMessages } from "~/i18n/settings-users";
import { pageHead } from "~/i18n/page-titles";
import { roleSaveBody } from "~/components/admin/settings/role-save";
import { sameFormValue } from "~/lib/form-values";
import { useCommand } from "~/lib/use-command";

const NEW_ROLE = "new";

// A role is a full page (Shopify): the name, then permissions in collapsible
// sections. `/roles/new?from=<id>` starts a custom role from another one.
export const Route = createFileRoute("/admin/settings/users_/roles/$roleId")({
  validateSearch: (search: Record<string, unknown>): { from?: string } =>
    typeof search.from === "string" ? { from: search.from } : {},
  loaderDeps: ({ search }) => ({ from: search.from }),
  loader: ({ context: { queryClient }, params, deps }) => {
    const id = params.roleId === NEW_ROLE ? deps.from : params.roleId;
    return id ? queryClient.ensureQueryData(roleQueryOptions(id)) : undefined;
  },
  head: () => pageHead("roles"),
  errorComponent: RouteErrorComponent,
  component: RolePage,
});

function RolePage() {
  const { roleId } = Route.useParams();
  const { from } = Route.useSearch();
  const t = useMessages(usersMessages);
  const nav = useMessages(settingsNavMessages);
  const roleName = useRoleName();
  const back = { to: "/admin/settings/users" as const, label: nav("users") };
  const creating = roleId === NEW_ROLE;
  const id = creating ? from : roleId;
  const query = useQuery({ ...roleQueryOptions(id ?? ""), enabled: Boolean(id) });
  const role = creating ? null : query.data;
  const template = creating ? query.data : undefined;

  const page = (title: string, body: ReactNode, actions?: ReactNode) => (
    <SettingsPage page="users" back={back} title={title} actions={actions}>{body}</SettingsPage>
  );
  if (query.isError) return page(t("rolesTitle"), <SettingsLoadFailure title={t("rolesTitle")} onRetry={query.refetch} />);
  if (id && !query.data) return page(t("rolesTitle"), <SettingsCardLoading />);
  if (role === undefined) return page(t("rolesTitle"), <SettingsCard description={t("notFound")} />);

  if (role?.isSystem) {
    return page(
      roleName(role),
      <RoleForm key={role.id} role={role} readOnly />,
      <Button variant="outline" size="sm" asChild>
        <Link to="/admin/settings/users/roles/$roleId" params={{ roleId: NEW_ROLE }} search={{ from: role.id }}>
          {t("duplicateRole")}
        </Link>
      </Button>,
    );
  }
  return page(
    role ? role.displayName : t("addRole"),
    <RoleForm
      key={role?.id ?? `new:${template?.id ?? ""}`}
      role={role}
      initial={template ? { name: t("copyOf", { name: roleName(template) }), permissions: template.permissions } : undefined}
    />,
  );
}

function RoleForm({ role, initial, readOnly = false }: {
  role: RbacRole | null;
  initial?: { name: string; permissions: readonly string[] };
  readOnly?: boolean;
}) {
  const t = useMessages(usersMessages);
  const common = useMessages(settingsMessages);
  const roleName = useRoleName();
  const viewer = useViewer();
  const refresh = useAccessRefresh();
  const navigate = useNavigate();
  const [saved, setSaved] = useState(() => ({
    name: role ? roleName(role) : "",
    permissions: [...(role?.permissions ?? [])].sort(),
  }));
  const [draft, setDraft] = useState(() => (initial
    ? { name: initial.name, permissions: [...initial.permissions].sort() }
    : saved));
  useSaveBar({
    fields: { name: "role-name", displayName: "role-name" },
    dirty: !readOnly && !sameFormValue(draft, saved),
    problems: problemsAt({ "role-name": !draft.name.trim() && t("roleNameRequired") }),
    save: async () => {
      const displayName = draft.name.trim();
      try {
        if (role) {
          const path = { id: role.id };
          const body = await roleSaveBody(saved, draft, async () => (await apiData(getApiV1AdminRbacRolesById({ path }))).role.permissions);
          const after = (await apiData(putApiV1AdminRbacRolesById({ path, body }))).role;
          // The page goes on from the role as it is now, a colleague's changes included.
          const now = { name: displayName, permissions: [...after.permissions].sort() };
          setSaved(now);
          setDraft(now);
          await refresh();
          return;
        }
        const created = await apiData(postApiV1AdminRbacRoles({
          body: { name: roleKey(displayName), displayName, permissions: draft.permissions },
        }));
        setSaved(draft);
        await refresh();
        // Still saving, so the leave-page guard lets this through.
        await navigate({ to: "/admin/settings/users/roles/$roleId", params: { roleId: created.role.id }, replace: true });
      } catch (error) {
        throw saveFailure(error, t, common("saveFailed"), t("roleExists"));
      }
    },
    discard: () => setDraft(saved),
  });
  const checked = new Set(draft.permissions);
  const canGrant = (permission: string) => viewer.isOwner || viewer.permissions.has(permission);
  const boxes = {
    id: `role-${role?.id ?? "new"}`,
    checked,
    disabled: readOnly,
    onChange: (next: Set<string>) => setDraft({ ...draft, permissions: [...next].sort() }),
  };
  return (
    <>
      <Card>
        <CardContent className="pt-4">
          {/* A built-in role cannot change: its name is text, not a disabled field (DESIGN R5). */}
          {readOnly ? <ReadOnlyValue label={t("roleName")} value={draft.name} help={t("builtInHelp")} /> : (
            <SettingsField id="role-name" label={t("roleName")}>
              <Input
                id="role-name"
                maxLength={100}
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </SettingsField>
          )}
        </CardContent>
      </Card>
      <SettingsCard
        title={t("permissions")}
        rows={
          <>
            <PermissionChecklist {...boxes} canGrant={canGrant} />
            {/* A built-in role holds no app's permission, so there is nothing to show. */}
            {readOnly ? null : <AppPermissionChecklist {...boxes} saved={new Set(saved.permissions)} />}
          </>
        }
      />
      {role && !readOnly ? <DeleteRole role={role} /> : null}
    </>
  );
}

/** Bottom-left, Shopify style. A role that staff still hold can't be deleted; the dialog says why. */
function DeleteRole({ role }: { role: RbacRole }) {
  const t = useMessages(usersMessages);
  const common = useMessages(settingsMessages);
  const roleName = useRoleName();
  const refresh = useAccessRefresh();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const remove = useCommand({
    mutationFn: () => apiData(deleteApiV1AdminRbacRolesById({ path: { id: role.id } })),
    onSuccess: async () => {
      toast.success(t("roleDeleted"));
      setOpen(false);
      await refresh();
      await navigate({ to: "/admin/settings/users", ignoreBlocker: true });
    },
    onError: (error) => toast.error(failure(error, t, t("actionFailed"), t("roleInUse"))),
  });
  const inUse = role.staffCount > 0;
  return (
    <div>
      <Button type="button" variant="destructive" onClick={() => setOpen(true)}>{t("deleteRole")}</Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{common("deleteNamed", { name: roleName(role) })}</AlertDialogTitle>
            <AlertDialogDescription>
              {inUse
                ? role.staffCount === 1 ? t("roleInUseOne") : t("roleInUseMany", { count: role.staffCount })
                : t("deleteRoleConfirm")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>{common("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={inUse || remove.isPending}
              onClick={(event) => {
                event.preventDefault();
                remove.mutate();
              }}
            >
              {remove.isPending ? t("deletingRole") : common("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
