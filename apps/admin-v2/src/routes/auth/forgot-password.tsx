import { createFileRoute, redirect } from "@tanstack/react-router";
import { ForgotPasswordForm } from "~/components/auth/ForgotPasswordForm";
import { dashboardSignInDestination, readDashboardSession } from "~/lib/auth-guards";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/auth/forgot-password")({
  beforeLoad: async () => {
    // A signed-in user only lands here to finish a required password change.
    const { session, signIn } = await readDashboardSession();
    if (session) {
      const destination = dashboardSignInDestination(session);
      if (destination !== "/auth/forgot-password") throw redirect({ to: destination });
    } else if (signIn.localLoginDisabled) {
      // A password opens nothing here: the sign-in page has what does.
      throw redirect({ to: "/auth/login" });
    }
    return { signedInEmail: session?.user.email, service: signIn.service };
  },
  head: () => pageHead("forgotPassword"),
  component: ForgotPasswordPage,
});

function ForgotPasswordPage() {
  const { signedInEmail, service } = Route.useRouteContext();
  return <ForgotPasswordForm signedInEmail={signedInEmail} service={service} />;
}
