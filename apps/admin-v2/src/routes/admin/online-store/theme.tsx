import { createFileRoute } from "@tanstack/react-router";
import { ThemePage } from "~/components/admin/online-store/ThemePage";
import { storefrontOrigin } from "~/components/admin/online-store/theme-editor/preview-session";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { navigationResourcesListOptions } from "~/lib/api-query-options/navigation";
import { themeWorkspaceQueryOptions } from "~/lib/api-query-options/online-store";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/admin/online-store/theme")({
  loader: ({ context: { queryClient, isSuperAdmin, permissions } }) => {
    // The editor is one press away, and its canvas starts with the store's address.
    void storefrontOrigin(queryClient).catch(() => undefined);
    // What the store holds suggests what it sells: read beside the theme, so no picture changes place when it arrives,
    // by staff who may read it (the others see no suggestion).
    const maySuggest = isSuperAdmin || permissions.includes(ADMIN_PERMISSIONS.SETTINGS_HEADER_EDIT);
    return Promise.all([
      queryClient.ensureQueryData(themeWorkspaceQueryOptions()),
      ...(maySuggest ? (["category", "product"] as const).map((type) => queryClient.prefetchQuery(navigationResourcesListOptions(type))) : []),
    ]).then(() => undefined);
  },
  head: () => pageHead("theme"),
  component: ThemePage,
  errorComponent: RouteErrorComponent,
});
