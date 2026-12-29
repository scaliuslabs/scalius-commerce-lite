import { createFileRoute } from "@tanstack/react-router";
import { ThemePage } from "~/components/admin/online-store/ThemePage";
import { storefrontOrigin } from "~/components/admin/online-store/theme-editor/preview-session";
import { navigationResourcesListOptions } from "~/lib/api-query-options/navigation";
import { themeWorkspaceQueryOptions } from "~/lib/api-query-options/online-store";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/admin/online-store/theme")({
  loader: ({ context: { queryClient } }) => {
    // The editor is one press away, and its canvas starts with the store's address.
    void storefrontOrigin(queryClient).catch(() => undefined);
    // What the store holds suggests what it sells: read beside the theme, so no picture changes place when it arrives.
    return Promise.all([
      queryClient.ensureQueryData(themeWorkspaceQueryOptions()),
      queryClient.prefetchQuery(navigationResourcesListOptions("category")),
      queryClient.prefetchQuery(navigationResourcesListOptions("product")),
    ]).then(() => undefined);
  },
  head: () => pageHead("theme"),
  component: ThemePage,
  errorComponent: RouteErrorComponent,
});
