import { createFileRoute, redirect } from "@tanstack/react-router";
import { isCameraDocumentPath } from "@scalius/shared/scanner-auth";
import { firstAppPage } from "~/components/admin/apps/first-app-page";
import { opensApps } from "~/components/admin/apps/ui/nav-pages";
import { useSuspenseQuery } from "@tanstack/react-query";
import { ProfileHeader } from "~/components/admin/account-settings/ProfileHeader";
import { ChangePasswordForm } from "~/components/admin/account-settings/ChangePasswordForm";
import { SignInElsewhere } from "~/components/admin/account-settings/SignInElsewhere";
import { TwoFactorSetup } from "~/components/admin/account-settings/TwoFactorSetup";
import { AccountSessions } from "~/components/admin/account-settings/AccountSessions";
import { ThisDeviceNotifications } from "~/components/admin/account-settings/ThisDeviceNotifications";
import { webPushQuery } from "~/lib/web-push";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { SaveBarProvider, SaveErrorBanner } from "~/components/admin/shared/SaveBar";
import { accountSecurityQueryOptions } from "~/lib/api-query-options/auth-management";
import { RouteErrorComponent } from "~/lib/route-error";
import { useMessages } from "~/i18n";
import { shellMessages } from "~/i18n/shell";
import { pageHead } from "~/i18n/page-titles";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";

export const Route = createFileRoute("/admin/account")({
  loader: async ({ context, location }) => {
    const { queryClient } = context;
    // Sent here from the dashboard's own address (routes/admin.tsx) because no page of the store's opens for them:
    // staff whose whole access is an app's (a cashier) start on the first page it gives them, a full screen as its own document.
    const start = "start" in location.search && opensApps(context) ? await firstAppPage(queryClient) : null;
    if (start) throw redirect({ href: withDashboardBasePath(start), ...(isCameraDocumentPath(start) ? { reloadDocument: true } : {}) });
    const [security] = await Promise.all([
      queryClient.ensureQueryData(accountSecurityQueryOptions()),
      // "Notifications on this device" appears whole; it shows its own state if this read fails.
      queryClient.ensureQueryData(webPushQuery).catch(() => null),
    ]);
    return security;
  },
  head: () => pageHead("account"),
  errorComponent: RouteErrorComponent,
  component: AccountPage,
});

/** My account: profile, password, two-step verification, notifications on this device and signed-in devices, in one column. */
function AccountPage() {
  const t = useMessages(shellMessages);
  const { user } = Route.useRouteContext();
  const { data: security } = useSuspenseQuery(accountSecurityQueryOptions());
  const accountUser = {
    ...user,
    twoFactorEnabled: user.twoFactorEnabled ?? false,
    twoFactorMethod: security.twoFactorMethod,
  };

  return (
    <SaveBarProvider>
      <div className="mx-auto max-w-3xl pb-8">
        <PageHeader title={t("accountTitle")} />
        <div className="flex flex-col gap-4">
          <SaveErrorBanner />
          <ProfileHeader user={accountUser} />
          {security.hasPassword ? (
            <>
              <ChangePasswordForm />
              <TwoFactorSetup user={accountUser} required={security.twoFactorRequired} />
            </>
          ) : <SignInElsewhere service={security.signInService} user={accountUser} />}
          <ThisDeviceNotifications />
          <AccountSessions />
        </div>
      </div>
    </SaveBarProvider>
  );
}
