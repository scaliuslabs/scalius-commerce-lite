// The app lifecycle dialogs. Activation is a Super Admin's consent: the
// dialog lists exactly the access the API reported and sends back its grant
// key with the revision, so a request that changed meanwhile is refused and
// shown again. Deactivate and uninstall are guarded by the revision too, and
// both list the published theme's parts the app draws, which then show the
// store's own design.
import { TypedConfirmField, typedConfirmMatches } from "~/components/admin/shared/TypedConfirmField";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { toast } from "~/lib/toast";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { formatList } from "@scalius/shared/locale-words";
import { useLocale, useMessages } from "~/i18n";
import { installedAppsMessages } from "~/i18n/apps";
import { appsLifecycleMessages } from "~/i18n/apps-lifecycle";
import { type AppDetail } from "~/lib/api-query-options/apps";
import { activateApp, appErrorCode, appFieldInTheme, deactivateApp, isAppChangedError, uninstallApp } from "~/lib/api-mutations/apps";
import { queryKeys } from "~/lib/query-keys";
import { AppAccess } from "./AppAccess";
import { providerConfigured } from "./app-settings-draft";
import { ThemeAppFallbackNotice } from "./ThemeAppParts";
import { useCommand } from "~/lib/use-command";

interface DialogProps {
  app: AppDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** What buyers lose with this app: the ways to pay checkout offers now, and the store's text messages. */
function AppServicesLost({ app }: { app: AppDetail }) {
  const t = useMessages(appsLifecycleMessages);
  const locale = useLocale();
  const running = (app.providers ?? []).filter((provider) => app.status === "active" && providerConfigured(app, provider));
  const named = (use: "offered" | "chosen") => formatList(running.filter((provider) => provider.use === use).map((provider) => provider.name), locale);
  const lines = [["stopAllPayments", named("offered")], ["stopAllSms", named("chosen")]].filter((line): line is ["stopAllPayments" | "stopAllSms", string] => Boolean(line[1]));
  if (lines.length === 0) return null;
  return (
    <Alert variant="warning" data-app-services-lost>
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>{t("stopAllLoses")}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-0.5 ps-5">{lines.map(([key, names]) => <li key={key}>{t(key, { names })}</li>)}</ul>
      </AlertDescription>
    </Alert>
  );
}

/** Shared outcome handling: the fresh app, the list, and an app hook that failed without stopping the change. */
export function useAppMutationResult(app: Pick<AppDetail, "id" | "name">) {
  const t = useMessages(installedAppsMessages);
  const queryClient = useQueryClient();
  return {
    applied(next: AppDetail | null, hookError: string | null, message: string) {
      if (next) queryClient.setQueryData(queryKeys.apps.detail(app.id), next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.list() });
      // Activation, deactivation and removal change which pages, cards, actions and widgets show.
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.surfaces() });
      queryClient.removeQueries({ queryKey: queryKeys.apps.document(app.id) });
      toast.success(message);
      if (hookError) toast.warning(t("hookFailed", { name: app.name }), { description: hookError, duration: 10000 });
    },
    /** True when the app changed after the page loaded it: it reloads and says so. */
    changed(error: unknown): boolean {
      if (!isAppChangedError(error)) return false;
      toast.error(t("changedReview"));
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.detail(app.id) });
      return true;
    },
  };
}

/** What a person agrees to by turning an app on: where it runs and who made it, then all it may do. */
export function ActivationConsent({ app }: { app: AppDetail }) {
  const t = useMessages(installedAppsMessages);
  return (
    <>
      {/* A built-in app runs in the store's own Workers, with no sandbox, whoever made it. */}
      {app.runtime === "bundled" ? (
        <Alert variant="info">
          <AlertDescription>{t("trustedCode", { author: app.author.name })}</AlertDescription>
        </Alert>
      ) : null}
      {/* "Read and change" only for an app granted store data; its changes are then recorded as the approver's. */}
      <AppAccess app={app} consent={<p className="text-body">{t(app.scopes.length > 0 ? "consentWarning" : "consentListed", { name: app.name })}</p>} />
    </>
  );
}

export function ActivateAppDialog({ app, open, onOpenChange }: DialogProps) {
  const t = useMessages(installedAppsMessages);
  const queryClient = useQueryClient();
  const result = useAppMutationResult(app);
  const update = app.needsApproval;
  const activate = useCommand({
    mutationFn: () => activateApp(app),
    onSuccess: ({ app: next, hookError }) => {
      result.applied(next, hookError, t(update ? "approved" : "activated"));
      onOpenChange(false);
    },
    onError: (error) => {
      // Changed meanwhile: the dialog stays open on the fresh request to review again.
      if (result.changed(error)) return;
      if (appErrorCode(error) === "installation_settings_incomplete") {
        toast.error(t("settingsIncomplete"));
        void queryClient.invalidateQueries({ queryKey: queryKeys.apps.detail(app.id) });
        return;
      }
      toast.error(t("activateFailed"));
    },
  });
  const missing = app.settings.fields.filter((field) => app.settings.missing.includes(field.key));
  return (
    <Dialog open={open} onOpenChange={activate.guardClose(onOpenChange)}>
      <DialogContent className="sm:max-w-160">
        <DialogHeader>
          <DialogTitle>{t(update ? "approveTitle" : "activateTitle", { name: app.name })}</DialogTitle>
          <DialogDescription>{t(update ? "approveIntro" : app.features.length > 0 ? "activateFeaturesIntro" : "activateIntro", { name: app.name })}</DialogDescription>
        </DialogHeader>
        <ActivationConsent app={app} />
        {missing.length > 0 ? (
          <Alert variant="warning">
            <TriangleAlert aria-hidden="true" />
            <AlertTitle>{t("missingTitle")}</AlertTitle>
            <AlertDescription>{t("missingBody", { settings: missing.map((field) => field.label).join(", ") })}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={activate.isPending} onClick={() => onOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            loading={activate.isPending}
            disabled={missing.length > 0 || !app.runtimeAvailable}
            onClick={() => activate.mutate()}
          >
            {t(update ? "approve" : "activate")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeactivateAppDialog({ app, open, onOpenChange }: DialogProps) {
  const t = useMessages(installedAppsMessages);
  const result = useAppMutationResult(app);
  const deactivate = useCommand({
    mutationFn: () => deactivateApp(app),
    onSuccess: ({ app: next, hookError }) => {
      result.applied(next, hookError, t("deactivated"));
      onOpenChange(false);
    },
    onError: (error) => {
      if (!result.changed(error)) toast.error(t("deactivateFailed"));
      onOpenChange(false);
    },
  });
  return (
    <AlertDialog open={open} onOpenChange={deactivate.guardClose(onOpenChange)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("deactivateTitle", { name: app.name })}</AlertDialogTitle>
          <AlertDialogDescription>{t("deactivateBody", { name: app.name })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AppServicesLost app={app} />
        <ThemeAppFallbackNotice name={app.name} usage={app.themeUsage} action="deactivate" />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deactivate.isPending}>{t("cancel")}</AlertDialogCancel>
          <Button type="button" variant="destructive" loading={deactivate.isPending} onClick={() => deactivate.mutate()}>
            {t("deactivate")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function UninstallAppDialog({ app, open, onOpenChange }: DialogProps) {
  const t = useMessages(installedAppsMessages);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const result = useAppMutationResult(app);
  const [keepData, setKeepData] = useState(true);
  const [typed, setTyped] = useState("");
  const uninstall = useCommand({
    mutationFn: () => uninstallApp(app, keepData),
    onSuccess: async ({ hookError }) => {
      result.applied(null, hookError, t("uninstalled"));
      onOpenChange(false);
      await navigate({ to: "/admin/apps" });
      queryClient.removeQueries({ queryKey: queryKeys.apps.detail(app.id) });
    },
    onError: (error) => {
      const field = appFieldInTheme(error);
      if (field !== null) toast.error(t("uninstallFieldInTheme", { field }));
      else if (!result.changed(error)) toast.error(t("uninstallFailed"));
      onOpenChange(false);
    },
  });
  const changeOpen = (next: boolean) => {
    if (uninstall.isPending) return;
    // Each opening starts on the safe choice.
    if (!next) {
      setKeepData(true);
      setTyped("");
    }
    onOpenChange(next);
  };
  const choices = [
    { value: "keep", label: t("keepData"), help: t("keepDataHelp") },
    { value: "delete", label: t("deleteData"), help: t("deleteDataHelp") },
  ];
  return (
    <AlertDialog open={open} onOpenChange={changeOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("uninstallTitle", { name: app.name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {app.runtime === "bundled" ? t("uninstallBundled", { name: app.name }) : t("uninstallBody", { name: app.name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AppServicesLost app={app} />
        <ThemeAppFallbackNotice name={app.name} usage={app.themeUsage} action="uninstall" />
        <RadioGroup
          aria-label={t("dataChoice")}
          value={keepData ? "keep" : "delete"}
          disabled={uninstall.isPending}
          onValueChange={(value) => setKeepData(value === "keep")}
        >
          {choices.map((choice) => (
            <label key={choice.value} className="flex min-h-11 items-start gap-2 py-1 text-body">
              <span className="flex h-lh items-center">
                <RadioGroupItem value={choice.value} aria-label={choice.label} />
              </span>
              <span>
                <span className="block font-medium">{choice.label}</span>
                <span className="block text-muted-foreground">{choice.help}</span>
              </span>
            </label>
          ))}
        </RadioGroup>
        {/* Deleting the data cannot be undone: the app's name is typed first. */}
        {!keepData ? <TypedConfirmField phrase={app.name} value={typed} onChange={setTyped} disabled={uninstall.isPending} /> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={uninstall.isPending}>{t("cancel")}</AlertDialogCancel>
          <Button type="button" variant="destructive" loading={uninstall.isPending} disabled={!keepData && !typedConfirmMatches(app.name, typed)} onClick={() => uninstall.mutate()}>
            {t("uninstall")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
