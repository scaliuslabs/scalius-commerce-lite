/**
 * What the themes page does to the draft (theme-actions.ts), which of it runs
 * now, and the preview. The file with the actions comes once the page stands,
 * so that a press finds it there.
 */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themePageMessages } from "~/i18n/theme-page";
import { ahead } from "~/lib/ahead";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { toast } from "~/lib/toast";
import { actionErrorText } from "./action-error";
import type { ThemeAction, themeActions } from "./theme-actions";
import { useOpenThemePreview } from "./theme-preview";

const load = ahead(() => import("./theme-actions"));
type Actions = ReturnType<typeof themeActions>;

export function useThemeActions(workspace: ThemeWorkspaceDocument, refetch: () => Promise<unknown>) {
  const t = useMessages(onlineStoreMessages);
  const words = useMessages(themePageMessages);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const openPreview = useOpenThemePreview();
  const [busy, setBusy] = useState<ThemeAction | null>(null);
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((task: () => void) => window.setTimeout(task, 200));
    idle(() => void load().catch(() => undefined));
  }, []);
  /** Runs one of the actions; false when it was refused, or its file did not come, which it has said. */
  const act = (what: (actions: Actions) => Promise<boolean>): Promise<boolean> =>
    load().then((file) => what(file.themeActions({ workspace, refetch, queryClient, navigate, setBusy, t, words })), (error: unknown) => {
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
