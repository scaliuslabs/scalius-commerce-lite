import { useQueryClient } from "@tanstack/react-query";
import { useMessages } from "~/i18n";
import { installedAppsMessages } from "~/i18n/apps";
import { isAppChangedError } from "~/lib/api-mutations/apps";
import type { AppDetail } from "~/lib/api-query-options/apps";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";

/** Shared outcome handling: the fresh app, the list, and an app hook that failed without stopping the change. */
export function useAppMutationResult(app: Pick<AppDetail, "id" | "name">) {
  const t = useMessages(installedAppsMessages);
  const queryClient = useQueryClient();
  return {
    applied(next: AppDetail | null, hookError: string | null, message: string) {
      if (next) queryClient.setQueryData(queryKeys.apps.detail(app.id), next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.list() });
      // Activation, deactivation and removal change which pages, cards, actions and widgets show.
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.surfaces() });
      queryClient.removeQueries({ queryKey: queryKeys.apps.document(app.id) });
      toast.success(message);
      if (hookError) toast.warning(t("hookFailed", { name: app.name }), { description: hookError, duration: 10000 });
    },
    /** True when the app changed after the page loaded it: it reloads and says so. */
    changed(error: unknown): boolean {
      if (!isAppChangedError(error)) return false;
      toast.error(t("changedReview"));
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.detail(app.id) });
      return true;
    },
  };
}
