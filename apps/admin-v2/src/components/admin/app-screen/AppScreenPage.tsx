// An app's full screen (a till, a label station): its own code over the whole
// window, in a sealed frame, under a bar the dashboard draws. The bar is how
// a person tells the app's screen from the dashboard: it always names the
// app and who is signed in, and always closes.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { AppWindow, WifiOff, X } from "lucide-react";
import { APP_PAGE_SANDBOX } from "@scalius/shared/plugins/app-frame";
import { EmptyState } from "~/components/admin/states/EmptyState";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useLocale, useMessages } from "~/i18n";
import { appScreenMessages } from "~/i18n/app-screen";
import { ADMIN_SESSION_LOST_EVENT } from "~/lib/admin-session-lost";
import { appSurfacesQueryOptions, type AppAdminSurfaces } from "~/lib/api-query-options/apps";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { signInHref } from "~/lib/sign-in-return";
import { localizedSurfaces } from "../apps/app-text";
import { ScreenScanDialog } from "./ScreenScanDialog";
import { useScreenFrame } from "./use-screen-frame";

interface ScreenPerson {
  id: string;
  name: string;
}

function subscribeConnection(changed: () => void) {
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
}

/** Back to the dashboard page that opened the screen, else Home; or to the one page named. */
function leaveScreen(closeTo?: string) {
  if (closeTo) return window.location.assign(withDashboardBasePath(closeTo));
  const opener = document.referrer;
  if (window.history.length > 1 && opener && new URL(opener).origin === window.location.origin) window.history.back();
  else window.location.assign(withDashboardBasePath("/admin"));
}

export function AppScreenPage({ appId, screenId, person, closeTo }: { appId: string; screenId: string; person: ScreenPerson; closeTo?: string }) {
  const t = useMessages(appScreenMessages);
  const locale = useLocale();
  const { data, isPending } = useQuery(appSurfacesQueryOptions());
  const app = useMemo(() => {
    const found = data?.find((entry) => entry.id === appId);
    return found && localizedSurfaces(found, locale);
  }, [appId, data, locale]);
  const screen = app?.screens.find((entry) => entry.id === screenId);
  if (app && screen) return <OpenScreen app={app} screen={screen} person={person} onClose={() => leaveScreen(closeTo)} />;
  return (
    <main className="flex h-svh items-center justify-center bg-background p-4 text-foreground">
      {isPending ? null : (
        <EmptyState
          icon={AppWindow}
          title={t("missing")}
          description={t("missingHelp")}
          help={false}
          action={<Button asChild><a href={withDashboardBasePath("/admin")}>{t("backToDashboard")}</a></Button>}
        />
      )}
    </main>
  );
}

function OpenScreen({ app, screen, person, onClose }: { app: AppAdminSurfaces; screen: AppAdminSurfaces["screens"][number]; person: ScreenPerson; onClose: () => void }) {
  const t = useMessages(appScreenMessages);
  const online = useSyncExternalStore(subscribeConnection, () => navigator.onLine);
  const [signedOut, setSignedOut] = useState(false);
  const view = useScreenFrame({ app, screenId: screen.id, person, onClose });
  const names = { screen: screen.title, app: app.name };

  useEffect(() => {
    const lost = () => setSignedOut(true);
    window.addEventListener(ADMIN_SESSION_LOST_EVENT, lost);
    return () => window.removeEventListener(ADMIN_SESSION_LOST_EVENT, lost);
  }, []);

  return (
    // `data-keep-page`: a session that ends here is signed in to again beside the screen, which keeps its work (admin-session-lost.ts).
    <div className="flex h-svh flex-col bg-background text-foreground" data-keep-page="">
      <header className="flex min-h-12 shrink-0 items-center gap-2 border-b bg-sidebar px-3 text-sidebar-foreground">
        <h1 className="min-w-0 truncate text-body font-medium">{t("screenOf", names)}</h1>
        <div className="ms-auto flex shrink-0 items-center gap-2" role="status">
          {online ? null : <Badge variant="warning"><WifiOff aria-hidden />{t("offline")}</Badge>}
          {view.queue.waiting > 0 ? <Badge variant="info">{t("waiting", { count: view.queue.waiting })}</Badge> : null}
          {view.queue.refused > 0 ? (
            <>
              <Badge variant="destructive" title={t("refusedHelp", names)}>{t("refused", { count: view.queue.refused })}</Badge>
              <Button type="button" variant="ghost" size="sm" title={t("refusedHelp", names)} onClick={view.retryRefused}>{t("tryAgain")}</Button>
            </>
          ) : null}
        </div>
        <span className="hidden max-w-48 truncate text-body text-sidebar-muted-foreground sm:inline" title={t("signedInAs", { name: person.name })}>{person.name}</span>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          <X aria-hidden />
          {t("close")}
        </Button>
      </header>
      {signedOut ? (
        <Alert variant="warning" className="m-3 w-auto shrink-0">
          <AlertDescription>
            <div className="flex flex-wrap items-center gap-3">
              {t("signedOut")}
              <Button asChild size="sm" variant="outline">
                <a href={signInHref()} target="_blank" rel="noreferrer" onClick={() => setSignedOut(false)}>{t("signInAgain")}</a>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
      <main className="relative min-h-0 flex-1">
        {view.state === "failed" || view.state === "stopped" ? (
          <div className="flex h-full items-center justify-center p-4">
            <EmptyState
              icon={AppWindow}
              title={t(view.state, names)}
              description={view.state === "failed" ? t("failedHelp") : undefined}
              help={false}
              action={<Button type="button" onClick={view.retry}>{t("tryAgain")}</Button>}
            />
          </div>
        ) : (
          <>
            {view.state === "opening" ? <p className="absolute inset-0 flex items-center justify-center text-body text-muted-foreground" role="status">{t("opening", names)}</p> : null}
            <iframe
              key={view.attempt}
              title={t("screenOf", names)}
              sandbox={APP_PAGE_SANDBOX}
              src={withDashboardBasePath(`/api/v1/admin/apps/${encodeURIComponent(app.id)}/screens/${encodeURIComponent(screen.id)}`)}
              className="relative size-full border-0"
              onLoad={(event) => {
                view.connect(event.currentTarget);
                // A cashier's barcode reader types: the screen has the keyboard from the start.
                event.currentTarget.focus();
              }}
            />
          </>
        )}
      </main>
      <ScreenScanDialog open={view.scanning} onResult={view.endScan} />
    </div>
  );
}
