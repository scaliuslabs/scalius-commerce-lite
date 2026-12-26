// The addresses the merchant typed into the app's forms and the store owner
// agreed to, each with its own way out. Only the store's dialog adds one
// (ui/PluginUiRenderer.tsx).
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "~/components/ui/button";
import { usePermissions } from "~/contexts/PermissionContext";
import { useCommand } from "~/lib/use-command";
import { formatDateTime, useMessages } from "~/i18n";
import { installedAppsMessages } from "~/i18n/apps";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { removeMerchantHost } from "~/lib/api-mutations/apps";
import type { AppDetail } from "~/lib/api-query-options/apps";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";

export function AppMerchantHosts({ app }: { app: Pick<AppDetail, "id" | "name" | "merchantHosts"> }) {
  const t = useMessages(installedAppsMessages);
  const queryClient = useQueryClient();
  const canManage = usePermissions().hasPermission(ADMIN_PERMISSIONS.APPS_MANAGE);
  const remove = useCommand({
    mutationFn: (host: string) => removeMerchantHost(app.id, host),
    onSuccess: async (_answer, host) => {
      toast.success(t("merchantHostRemoved", { app: app.name, host }));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.apps.detail(app.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.apps.surfaces() }),
      ]);
    },
    onError: () => toast.error(t("merchantHostRemoveFailed")),
  });
  return (
    <section className="mt-4 space-y-2">
      <h3 className="text-body font-medium">{t("merchantHostsTitle")}</h3>
      <ul className="space-y-1.5">
        {app.merchantHosts.map(({ host, at }) => (
          <li key={host} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-body">
            <span className="min-w-0">
              <span className="block break-all font-mono">{host}</span>
              <span className="block text-caption text-muted-foreground">{t("merchantHostSince", { date: formatDateTime(new Date(at), { dateStyle: "medium" }) })}</span>
            </span>
            {canManage ? (
              <Button type="button" variant="outline" size="sm" disabled={remove.isPending} aria-label={`${t("merchantHostRemove")}: ${host}`} onClick={() => remove.mutate(host)}>
                {t("merchantHostRemove")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
