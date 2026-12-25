import { createFileRoute, redirect } from "@tanstack/react-router";

import { DeviceSignInPage } from "~/components/admin/app-devices/DeviceSignInPage";
import { ThemeProvider } from "~/components/admin/layout/ThemeProvider";
import { DeferredToaster } from "~/components/ui/deferred-toaster";
import { opensApps } from "~/lib/admin-access";
import { getFreshAdminRouteContext } from "~/lib/admin-route-context";
import { RouteErrorComponent } from "~/lib/route-error";

export const Route = createFileRoute("/device")({
  beforeLoad: async () => {
    const context = await getFreshAdminRouteContext();
    if (!opensApps(context)) throw redirect({ to: "/admin" });
    return context;
  },
  head: () => ({
    meta: [
      { title: "Sign in a device" },
      { name: "referrer", content: "no-referrer" },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  errorComponent: RouteErrorComponent,
  component: DeviceRoute,
});

function DeviceRoute() {
  return (
    <ThemeProvider>
      <DeviceSignInPage />
      <DeferredToaster />
    </ThemeProvider>
  );
}
