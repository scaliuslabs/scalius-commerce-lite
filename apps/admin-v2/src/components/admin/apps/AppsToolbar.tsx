// The Apps page's lifecycle controls, loaded after the list: Upload app and
// the overflow menu (Stop all apps, Registries and trusted
// developers). The upload and registry dialogs load the first time they open.
import { Suspense, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { usePermissions } from "~/contexts/PermissionContext";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useLocale, useMessages } from "~/i18n";
import { appsLifecycleMessages } from "~/i18n/apps-lifecycle";
import { resourceMessages } from "~/i18n/resource";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import type { AppSummary } from "~/lib/api-query-options/apps";
import { stopAllApps, stopAllPreviewQueryOptions } from "~/lib/api-query-options/apps-lifecycle";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import { useCommand } from "~/lib/use-command";
import { lazy } from "~/lib/lazy";
import { formatList } from "@scalius/shared/locale-words";
import { localizedApp } from "./app-text";

const UploadAppDialog = lazy(() => import("./UploadAppDialog").then((module) => ({ default: module.UploadAppDialog })));
const RegistrySettingsDialog = lazy(() => import("./RegistrySettingsDialog").then((module) => ({ default: module.RegistrySettingsDialog })));

type DialogName = "upload" | "stop" | "registries" | null;

/** What goes off with the apps, by name: a shop in trouble decides on this, not on who made an app. */
function StopAllLoses({ apps }: { apps: AppSummary[] }) {
  const t = useMessages(appsLifecycleMessages);
  const locale = useLocale();
  const { data, isPending } = useQuery(stopAllPreviewQueryOptions());
  if (isPending) return <p className="text-body text-muted-foreground" role="status">{t("stopAllChecking")}</p>;
  const named = (kind: "payment" | "courier" | "sms", marketing = false) => formatList((data?.services ?? []).filter((service) => service.kind === kind && service.marketing === marketing).map((service) => service.ready ? service.name : t("stopAllNotSetUp", { name: service.name })), locale);
  const themes = apps.filter((app) => data?.themeApps.includes(app.id)).map((app) => localizedApp(app, locale).name);
  const lines = data ? [
    ["stopAllPayments", named("payment")],
    ["stopAllCouriers", named("courier")],
    ["stopAllSms", named("sms")],
    ["stopAllMarketingSms", named("sms", true)],
    ["stopAllTheme", formatList(themes, locale)],
  ].filter((line): line is ["stopAllPayments" | "stopAllCouriers" | "stopAllSms" | "stopAllMarketingSms" | "stopAllTheme", string] => Boolean(line[1])) : [];
  if (data && lines.length === 0) return null;
  return (
    <Alert variant="warning">
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>{t(data ? "stopAllLoses" : "stopAllUnknown")}</AlertTitle>
      {data ? (
        <AlertDescription>
          <ul className="list-disc space-y-0.5 ps-5">
            {lines.map(([key, names]) => <li key={key}>{t(key, { names })}</li>)}
          </ul>
        </AlertDescription>
      ) : null}
    </Alert>
  );
}

function StopAllDialog({ apps, open, onOpenChange }: { apps: AppSummary[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useMessages(appsLifecycleMessages);
  const queryClient = useQueryClient();
  const stop = useCommand({
    mutationFn: stopAllApps,
    onSuccess: ({ apps: stopped }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.all });
      toast.success(stopped.length > 0 ? t("stopAllDone", { count: stopped.length }) : t("stopAllNone"));
      onOpenChange(false);
    },
    onError: () => {
      toast.error(t("stopAllFailed"));
      onOpenChange(false);
    },
  });
  return (
    <AlertDialog open={open} onOpenChange={stop.guardClose(onOpenChange)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("stopAllTitle", { count: apps.length })}</AlertDialogTitle>
          <AlertDialogDescription>{t("stopAllBody")}</AlertDialogDescription>
        </AlertDialogHeader>
        <StopAllLoses apps={apps} />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={stop.isPending}>{t("cancel")}</AlertDialogCancel>
          <Button type="button" variant="destructive" loading={stop.isPending} onClick={() => stop.mutate()}>
            {t("stopAllConfirm")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Buttons for the page header. `liveInstalls`: the store can install from the dashboard (a package upload). */
export function AppsToolbar({ apps, liveInstalls }: { apps: AppSummary[]; liveInstalls: boolean }) {
  const t = useMessages(appsLifecycleMessages);
  const r = useMessages(resourceMessages);
  const { hasPermission } = usePermissions();
  const canManage = hasPermission(ADMIN_PERMISSIONS.APPS_MANAGE);
  const [dialog, setDialog] = useState<DialogName>(null);
  const uploadLoaded = useOpenedOnce(dialog === "upload");
  const registriesLoaded = useOpenedOnce(dialog === "registries");
  const running = apps.filter((app) => app.status === "active");
  const closeDialog = (open: boolean) => {
    if (!open) setDialog(null);
  };
  return (
    <>
      {canManage && liveInstalls ? (
        <Button type="button" variant="outline" onClick={() => setDialog("upload")}>{t("uploadApp")}</Button>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline">
            {r("moreActions")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {canManage && running.length > 0 ? (
            <DropdownMenuItem variant="destructive" onSelect={() => setDialog("stop")}>{t("stopAll")}</DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => setDialog("registries")}>{t("registrySettings")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {canManage ? <StopAllDialog apps={running} open={dialog === "stop"} onOpenChange={closeDialog} /> : null}
      {uploadLoaded ? (
        <Suspense fallback={null}>
          <UploadAppDialog open={dialog === "upload"} onOpenChange={closeDialog} />
        </Suspense>
      ) : null}
      {registriesLoaded ? (
        <Suspense fallback={null}>
          <RegistrySettingsDialog open={dialog === "registries"} onOpenChange={closeDialog} />
        </Suspense>
      ) : null}
    </>
  );
}
