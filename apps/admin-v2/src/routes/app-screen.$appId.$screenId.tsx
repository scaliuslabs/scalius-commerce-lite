import { createFileRoute, redirect } from "@tanstack/react-router";

import { AppScreenPage } from "~/components/admin/app-screen/AppScreenPage";
import { ThemeProvider } from "~/components/admin/layout/ThemeProvider";
import { AdminSessionSync } from "~/components/auth/AdminSessionSync";
import { DeferredToaster } from "~/components/ui/deferred-toaster";
import { canAccessAdminPath } from "~/lib/admin-access";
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
  const { user } = Route.useRouteContext();
  return (
    <ThemeProvider>
      <AdminSessionSync />
      <AppScreenPage key={`${appId}/${screenId}`} appId={appId} screenId={screenId} person={{ id: user.id, name: user.name }} />
      <DeferredToaster />
    </ThemeProvider>
  );
}
