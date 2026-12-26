import { createFileRoute, redirect } from "@tanstack/react-router";

import { AppScreenPage } from "~/components/admin/app-screen/AppScreenPage";
import { ThemeProvider } from "~/components/admin/layout/ThemeProvider";
import { AdminSessionSync } from "~/components/auth/AdminSessionSync";
import { DeferredToaster } from "~/components/ui/deferred-toaster";
import { ADMIN_ACCOUNT_PATH, canAccessAdminPath, getDefaultAdminPath } from "~/lib/admin-access";
import { getFreshAdminRouteContext } from "~/lib/admin-route-context";
import { RouteErrorComponent } from "~/lib/route-error";

export const Route = createFileRoute("/app-screen/$appId/$screenId")({
  beforeLoad: async ({ location }) => {
    const context = await getFreshAdminRouteContext();
    if (!canAccessAdminPath(location.pathname, context)) throw redirect({ to: "/admin" });
    return context;
  },
  head: () => ({
    meta: [
      { title: "App screen" },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  errorComponent: RouteErrorComponent,
  component: AppScreenRoute,
});

function AppScreenRoute() {
  const { appId, screenId } = Route.useParams();
  const context = Route.useRouteContext();
  const { user } = context;
  // Home would open the screen again for staff who have nothing else: closing it leaves them on their account.
  const closeTo = getDefaultAdminPath(context) === ADMIN_ACCOUNT_PATH ? ADMIN_ACCOUNT_PATH : undefined;
  return (
    <ThemeProvider>
      <AdminSessionSync />
      <AppScreenPage key={`${appId}/${screenId}`} appId={appId} screenId={screenId} person={{ id: user.id, name: user.name }} closeTo={closeTo} />
      <DeferredToaster />
    </ThemeProvider>
  );
}
