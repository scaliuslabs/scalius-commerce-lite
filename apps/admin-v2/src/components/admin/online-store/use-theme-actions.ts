/**
 * What the themes page does to the draft (theme-actions.ts), which of it runs
 * now, and the preview. The actions come once the page stands (theme-later.ts).
 */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { toast } from "~/lib/toast";
import { actionErrorText } from "./action-error";
import type { ThemeAction, themeActions } from "./theme-actions";
import { loadThemeLater } from "./theme-later";
import { useOpenThemePreview } from "./theme-preview";

type Actions = ReturnType<typeof themeActions>;

export function useThemeActions(workspace: ThemeWorkspaceDocument, refetch: () => Promise<unknown>) {
  const t = useMessages(onlineStoreMessages);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const openPreview = useOpenThemePreview();
  const [busy, setBusy] = useState<ThemeAction | null>(null);
  /** Runs one of the actions; false when it was refused, or its file did not come, which it has said. */
  const act = (what: (actions: Actions) => Promise<boolean>): Promise<boolean> =>
    loadThemeLater().then((file) => what(file.themeActions({ workspace, refetch, queryClient, navigate, setBusy })), (error: unknown) => {
      toast.error(actionErrorText(error));
      return false;
    });
  return {
    busy,
    act,
    preview: async () => {
      setBusy("preview");
      const result = await openPreview(workspace.draft.revision, "/");
      setBusy(null);
      if (result !== "opened") toast.error(t("themePreviewFailed"));
    },
  };
}
