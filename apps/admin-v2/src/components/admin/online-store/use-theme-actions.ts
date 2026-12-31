/**
 * What the themes page does to the draft, each with its way back in the
 * toast: another theme, a theme update, sections taken out or shown. The
 * server keeps the draft each of the first two replaces (`workspace.undo`); the
 * others are small edits, saved back as they were. Nothing here is live before
 * it is published, and no word of the server's checks is shown: a draft that
 * needs fixing says so and leads to the editor, which says where.
 */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  postApiV1AdminSettingsThemeDiscard,
  postApiV1AdminSettingsThemeDraft,
  postApiV1AdminSettingsThemePublish,
  postApiV1AdminSettingsThemeRestorePoint,
  postApiV1AdminSettingsThemeTemplate,
  postApiV1AdminSettingsThemeTemplateUpdate,
} from "@scalius/api-client/sdk";
import type { StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themePageMessages } from "~/i18n/theme-page";
import { isAdminApiConflictError, readAdminApiError } from "~/lib/admin-api-error";
import { apiData } from "~/lib/api";
import { themeWorkspaceQueryOptions, type ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { renewStorefront } from "~/lib/renew-storefront";
import { toast } from "~/lib/toast";
import { actionErrorText } from "./action-error";
import { updatePlaceOf, type ThemeUpdate, type ThemeUpdateLeftOut } from "./theme-update";
import { useOpenThemePreview } from "./theme-preview";

export type ThemeAction = "theme" | "update" | "sections" | "undo" | "publish" | "preview";
type SwitchBody = Parameters<typeof postApiV1AdminSettingsThemeTemplate>[0]["body"];

/** How long a toast with a way back stands. */
const UNDO_MS = 10_000;

export function useThemeActions(workspace: ThemeWorkspaceDocument, refetch: () => Promise<unknown>) {
  const t = useMessages(onlineStoreMessages);
  const words = useMessages(themePageMessages);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const openPreview = useOpenThemePreview();
  const [busy, setBusy] = useState<ThemeAction | null>(null);

  // A toast outlives the page as it was drawn: its way back starts from the draft as it is then.
  const now = () => queryClient.getQueryData(themeWorkspaceQueryOptions().queryKey) ?? workspace;
  const revisions = () => {
    const { draft } = now();
    return { expectedDraftRevision: draft.revision, basePublishedRevision: draft.basePublishedRevision };
  };
  const refresh = async () => {
    await refetch();
    void queryClient.invalidateQueries({ queryKey: ["theme-versions"] });
  };
  /** Runs one action, reads the workspace again, then says what `work` answers; false when it was refused, which it has said. */
  const run = async (action: ThemeAction, work: () => Promise<() => void>): Promise<boolean> => {
    setBusy(action);
    try {
      const say = await work();
      await refresh();
      say();
      return true;
    } catch (error) {
      const conflict = isAdminApiConflictError(error);
      if (conflict) toast.error(t("themeActionConflict"));
      else if ((readAdminApiError(error)?.details as { issues?: unknown } | undefined)?.issues) {
        toast.error(words("needsFixing"), { duration: UNDO_MS, action: { label: words("customize"), onClick: () => void navigate({ to: "/admin/online-store/theme/editor" }) } });
      } else toast.error(actionErrorText(error));
      if (conflict) await refresh();
      return false;
    } finally {
      setBusy(null);
    }
  };
  const done = (message: string, back: () => Promise<unknown>, description?: string) =>
    toast.success(message, { duration: UNDO_MS, ...(description ? { description } : {}), action: { label: words("undo"), onClick: () => void back() } });
  /** The draft of a restore point back; with none, the draft was the live theme. */
  const restore = (point: { id: string } | null) => run("undo", async () => {
    await apiData(point
      ? postApiV1AdminSettingsThemeRestorePoint({ body: { id: point.id, ...revisions(), withoutMissingImages: true } })
      : postApiV1AdminSettingsThemeDiscard({ body: revisions() }));
    return () => { toast.success(words("undone")); };
  });
  /** Says so, with the way back to the draft just replaced, whatever he does to the new one meanwhile. */
  const replaced = (message: string, description?: string) => () => {
    const point = now().undo;
    done(message, () => restore(point), description);
  };
  const save = (theme: StorefrontThemeDocument) => apiData(postApiV1AdminSettingsThemeDraft({ body: { theme, ...revisions() } as never }));

  return {
    busy,
    /** Takes back the draft's last change (`workspace.undo`). */
    undo: () => restore(workspace.undo),
    take: (body: Omit<SwitchBody, "expectedDraftRevision" | "basePublishedRevision">) => run("theme", async () => {
      await apiData(postApiV1AdminSettingsThemeTemplate({ body: { ...body, ...revisions() } }));
      return replaced(words("changed"));
    }),
    /** Takes `take` of the update into the draft, and says which places stay as they are. */
    update: (update: ThemeUpdate, take: readonly string[], compare = false) => run("update", async () => {
      const { leftOut } = await apiData(postApiV1AdminSettingsThemeTemplateUpdate({ body: { ...revisions(), digest: update.digest, take: [...take], ...(compare ? { compare } : {}) } }));
      return replaced(words("updated"), staysText(update, leftOut, words));
    }),
    /** Saves the draft with some sections changed; the way back saves it as it was. */
    sections: (theme: StorefrontThemeDocument, message: string) => {
      const before = workspace.draft.theme as StorefrontThemeDocument;
      return run("sections", async () => {
        await save(theme);
        return () => {
          done(message, () => run("undo", async () => {
            await save(before);
            return () => { toast.success(words("undone")); };
          }));
        };
      });
    },
    discard: () => run("undo", async () => {
      await apiData(postApiV1AdminSettingsThemeDiscard({ body: revisions() }));
      return replaced(words("discarded"));
    }),
    publish: () => run("publish", async () => {
      await apiData(postApiV1AdminSettingsThemePublish({ body: { expectedPublishedRevision: workspace.published.revision, expectedDraftRevision: workspace.draft.revision } }));
      await renewStorefront(queryClient);
      return () => { toast.success(t("themePublished")); };
    }),
    preview: async () => {
      setBusy("preview");
      const result = await openPreview(workspace.draft.revision, "/");
      setBusy(null);
      if (result !== "opened") toast.error(t("themePreviewFailed"));
    },
  };
}

type Words = (key: keyof (typeof themePageMessages)["en"], vars?: Record<string, string | number>) => string;

/** Which places an update leaves as they are, and why; a place once. */
export function staysText(update: Pick<ThemeUpdate, "items">, leftOut: ThemeUpdateLeftOut, words: Words): string {
  const said = new Map(leftOut.flatMap(({ itemIds, reason }) => update.items.flatMap((item) => (itemIds.includes(item.id) ? [[updatePlaceOf(item), reason] as const] : []))));
  return [...said].map(([place, reason]) => words(`stays_${reason}`, { place: words(`place_${place}`) })).join(" ");
}
