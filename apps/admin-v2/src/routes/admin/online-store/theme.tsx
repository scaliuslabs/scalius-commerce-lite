import { createFileRoute } from "@tanstack/react-router";
import { ThemePage } from "~/components/admin/online-store/ThemePage";
import { storefrontOrigin } from "~/components/admin/online-store/theme-editor/preview-session";
import { themeWorkspaceQueryOptions } from "~/lib/api-query-options/online-store";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/admin/online-store/theme")({
  loader: ({ context: { queryClient } }) => {
    // The editor is one press away, and its canvas starts with the store's address.
    void storefrontOrigin(queryClient).catch(() => undefined);
    return queryClient.ensureQueryData(themeWorkspaceQueryOptions());
  },
  head: () => pageHead("theme"),
  component: ThemePage,
  errorComponent: RouteErrorComponent,
});
