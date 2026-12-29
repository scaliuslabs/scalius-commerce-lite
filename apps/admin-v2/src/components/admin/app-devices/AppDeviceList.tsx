import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Smartphone } from "lucide-react";
import { deleteApiV1AdminAppSignInsAppsByAppIdById, deleteApiV1AdminAppSignInsById } from "@scalius/api-client/sdk";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { DataTableRowActions } from "~/components/admin/data-table/DataTableRowActions";
import { resourceMessages } from "~/i18n/resource";
import { formatDateTime, useMessages } from "~/i18n";
import { appDevicesMessages } from "~/i18n/app-devices";
import { apiData } from "~/lib/api";
import type { AppSignIn } from "~/lib/api-query-options/app-sign-ins";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import { useCommand } from "~/lib/use-command";

/** My account's own part of them, under its heading. */
export function MyAppDevices({ signIns }: { signIns: AppSignIn[] }) {
  const t = useMessages(appDevicesMessages);
  return (
    <section aria-labelledby="app-devices" className="mt-3 border-t border-border pt-3">
      <h3 id="app-devices" className="pb-3 text-body font-medium">{t("inApps")}</h3>
      <AppDeviceList signIns={signIns} of="me" />
    </section>
  );
}

/**
 * Devices signed in to apps, each with its sign-out: your own (named by app)
 * on My account, or every person's on one app's page (`of` that app).
 */
export function AppDeviceList({ signIns, of }: { signIns: AppSignIn[]; of: "me" | { appId: string } }) {
  const t = useMessages(appDevicesMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<AppSignIn | null>(null);
  const signOut = useCommand({
    mutationFn: (id: string) => apiData(of === "me"
      ? deleteApiV1AdminAppSignInsById({ path: { id } })
      : deleteApiV1AdminAppSignInsAppsByAppIdById({ path: { appId: of.appId, id } })),
    onSuccess: () => toast.success(t("signedOut")),
    onError: () => toast.error(t("signOutFailed")),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.appSignIns() });
      if (of !== "me") void queryClient.invalidateQueries({ queryKey: queryKeys.apps.signIns(of.appId) });
    },
  });
  return (
    <>
      <ul className="flex flex-col divide-y">
        {signIns.map((signIn) => (
          <li key={signIn.id} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
            <span className="flex h-lh items-center text-muted-foreground">
              <Smartphone className="size-4" aria-hidden="true" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="break-words text-body font-medium">{signIn.deviceName}</span>
              <span className="break-words text-body text-muted-foreground">
                {of === "me" ? signIn.app.name : signIn.personName}
                {" · "}
                {t("lastUsed", { date: formatDateTime(new Date(signIn.lastUsedAt), { dateStyle: "medium" }) })}
              </span>
            </div>
            <DataTableRowActions
              menuLabel={r("actionsFor", { name: signIn.deviceName })}
              isLoading={signOut.isPending && signOut.variables === signIn.id}
              extraActions={[{ label: t("signOut"), onClick: () => setConfirm(signIn) }]}
            />
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={t("signOutTitle", { device: confirm?.deviceName ?? "" })}
        description={t("signOutBody", { app: confirm?.app.name ?? "" })}
        confirmLabel={t("signOut")}
        cancelLabel={t("cancel")}
        onConfirm={() => {
          if (confirm) signOut.mutate(confirm.id);
          setConfirm(null);
        }}
      />
    </>
  );
}
