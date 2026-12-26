import { createFileRoute, redirect } from "@tanstack/react-router";
import { Card } from "~/components/ui/card";
import { SampleCatalogStep } from "~/components/admin/onboarding/SampleCatalogStep";
import { StoreSetupForm, useLeaveSetup } from "~/components/admin/onboarding/StoreSetupForm";
import { storeSetupQueryOptions } from "~/lib/api-query-options/store-defaults";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";

/**
 * The new-store setup step, full window like Shopify's. A store that is
 * already set up (an order, or edited markets) goes straight to Home, except
 * for the last step alone (`?samples=true`), which Home's guide opens.
 */
export const Route = createFileRoute("/admin/welcome")({
  validateSearch: (search: Record<string, unknown>): { samples?: true } => (search.samples ? { samples: true } : {}),
  loaderDeps: ({ search }) => ({ samples: search.samples }),
  loader: async ({ context: { queryClient }, deps }) => {
    if (deps.samples) return { status: null };
    const status = await queryClient.fetchQuery(storeSetupQueryOptions());
    if (!status.needed) throw redirect({ to: "/admin" });
    return { status };
  },
  head: () => pageHead("storeSetup"),
  errorComponent: RouteErrorComponent,
  component: StoreSetupPage,
});

function StoreSetupPage() {
  const { status } = Route.useLoaderData();
  const { user } = Route.useRouteContext();
  const leaveSetup = useLeaveSetup();
  return (
    <main className="flex h-full flex-col items-center overflow-y-auto bg-background px-4 py-10">
      <Card className="w-full max-w-lg p-6 sm:mt-[8vh] sm:p-8">
        {status ? <StoreSetupForm status={status} email={user.email} /> : <SampleCatalogStep onDone={() => void leaveSetup()} />}
      </Card>
    </main>
  );
}
