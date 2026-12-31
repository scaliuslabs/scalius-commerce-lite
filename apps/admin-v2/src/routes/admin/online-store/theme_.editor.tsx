import { createFileRoute } from "@tanstack/react-router";
import { ThemeEditorPage } from "~/components/admin/online-store/theme-editor/ThemeEditor";
import { themeWorkspaceQueryOptions } from "~/lib/api-query-options/online-store";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";
import { INTENT_PREFETCH_MOUNT_GRACE_MS } from "~/lib/route-query-warming";
import { warmThemePreview } from "~/components/admin/online-store/theme-editor/preview-session";

// The theme editor takes the whole window (the admin frame steps aside for
// it); its code loads only when a merchant opens it.
export const Route = createFileRoute("/admin/online-store/theme_/editor")({
  /** `history`: the themes page leads straight to the versions. */
  validateSearch: (search: Record<string, unknown>): { history?: true } => (search.history ? { history: true } : {}),
  // Runs when the pointer reaches for a link here, then again on the click: the workspace is read afresh and the
  // canvas' session opened. The editor does not wait for a read it has an earlier one of: it takes the newer
  // draft when that arrives (useThemeDraft), and combines the two if the merchant was faster. A store seen without a
  // draft is read again first: the editor makes the first one, and must not make it twice.
  loader: ({ context: { queryClient } }) => {
    const options = themeWorkspaceQueryOptions();
    const read = queryClient.getQueryData(options.queryKey);
    const known = read && read.draft.revision > 0 ? read : null;
    const fresh = queryClient.fetchQuery({ ...options, staleTime: INTENT_PREFETCH_MOUNT_GRACE_MS });
    if (known) warmThemePreview(queryClient, known.draft.revision);
    else void fresh.then((workspace) => warmThemePreview(queryClient, workspace.draft.revision)).catch(() => undefined);
    return known ? void fresh.catch(() => undefined) : fresh.then(() => undefined);
  },
  head: () => pageHead("themeEditor"),
  component: ThemeEditorPage,
  errorComponent: RouteErrorComponent,
});
