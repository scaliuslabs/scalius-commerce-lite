/**
 * The editor's document and its life on the server (research P15, P16,
 * P24): the working document with undo and redo (autosave never touches
 * them), autosave of what can be saved now (an invalid part keeps its saved
 * value, saveable-draft.ts) against the draft revision it started from, one
 * honest status, someone else's save combined with these edits (asking only
 * about parts both changed, merge-drafts.ts), and publishing, restoring
 * and discarding with restore points kept by the server.
 */
import { renewStorefront } from "~/lib/renew-storefront";
import { announceSave, presenceKey } from "~/lib/realtime/store";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  postApiV1AdminSettingsThemeDiscard,
  postApiV1AdminSettingsThemeDraft,
  postApiV1AdminSettingsThemePublish,
  postApiV1AdminSettingsThemeRestore,
  postApiV1AdminSettingsThemeRestorePoint,
} from "@scalius/api-client/sdk";
import { compareThemeDocuments, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { toast } from "~/lib/toast";
import { useMessages } from "~/i18n";
import { themeEditorMessages } from "~/i18n/theme-editor";
import { AdminApiResponseError, isAdminApiConflictError } from "~/lib/admin-api-error";
import { draftSaver, type Actor } from "~/lib/actor";
import { apiData } from "~/lib/api";
import { themeWorkspaceQueryOptions, type ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { actionErrorText } from "../action-error";
import { editorHistory, startHistory, type EditorAction } from "./editor-state";
import type { SaveStatus } from "./EditorTopBar";
import type { DraftClash } from "./merge-drafts";
import type { MergeChoice } from "~/lib/three-way-merge";
import { invalidDraftParts, saveableDraft, type DraftApps } from "./saveable-draft";
import { themeVersionsKey } from "./theme-history-queries";
import { sameFormValue } from "~/lib/form-values";
import { getDashboardBasePath } from "~/lib/dashboard-base-path";

type Theme = StorefrontThemeDocument;

/** The theme draft is one document: everyone in the editor shares this presence key. */
export const THEME_PRESENCE_KEY = presenceKey("theme", "draft");

/** How long the editor waits after the last edit before saving the draft. */
const AUTOSAVE_DELAY_MS = 800;
const DRAFTS_KEPT = 8;

/**
 * Edits autosave cannot send yet (a setting to fix holds its part back) are
 * kept in this browser, so a reload does not lose them: they come back when
 * the shared draft is still the revision they were made on. Anything else
 * (another save, a discard, a restore) wins and the copy is dropped.
 */
export function heldEditsKey(staffId: string | null): string {
  // One store's dashboard (its base path) and one staff member: edits never reach another account or store.
  return `scalius.theme-editor.held-edits:${getDashboardBasePath()}:${staffId ?? ""}`;
}

/** The key held edits had before they were kept per store and staff member: nothing reads it any more. */
export const UNSCOPED_HELD_EDITS_KEY = "scalius.theme-editor.held-edits";

function readHeldEdits(key: string, revision: number): Theme | null {
  try {
    // A copy under the old key could belong to anyone who used this browser: it goes, unread.
    window.localStorage.removeItem(UNSCOPED_HELD_EDITS_KEY);
    const stored = JSON.parse(window.localStorage.getItem(key) ?? "null") as { revision?: unknown; theme?: unknown } | null;
    if (!stored || stored.revision !== revision || typeof stored.theme !== "object" || stored.theme === null) return null;
    return stored.theme as Theme;
  } catch {
    return null;
  }
}

function writeHeldEdits(key: string, value: { revision: number; theme: Theme } | null) {
  try {
    if (value) window.localStorage.setItem(key, JSON.stringify(value));
    else window.localStorage.removeItem(key);
  } catch {
    // A private window or full storage: the edits stay in this tab only.
  }
}

/**
 * A publish the server refused because shown app parts miss a required
 * setting (an app added one while the editor was open): their document paths.
 */
function appSettingsMissing(error: unknown): string[] | null {
  if (!(error instanceof AdminApiResponseError) || error.code !== "theme_app_settings_missing") return null;
  const paths = (error.details as { paths?: unknown } | undefined)?.paths;
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [];
}

export interface SavedDraft {
  theme: Theme;
  revision: number;
  basePublishedRevision: number;
}

/** Someone else's save that waits for the merchant: parts both changed, or a draft that could not be read. */
export interface Conflict {
  /** Who saved it, when the server's draft says. */
  by: Actor | null;
  at: string | null;
  /** Their draft; null when it could not be read. */
  theirs: Theme | null;
}

/** Asks which version of each clashing part to keep; null when the merchant leaves without choosing. */
export type SettleClashes = (clashes: readonly DraftClash[]) => Promise<Record<string, MergeChoice> | null>;

/**
 * One save at a time in this tab, whichever editor asks: two in one tick (the
 * editor drawn twice as it opens, a shortcut beside autosave) would both send
 * the same revision, and the second would read as someone else's draft.
 */
const saves = new WeakMap<QueryClient, { run: Promise<boolean> | null }>();
function saveOf(client: QueryClient): { run: Promise<boolean> | null } {
  const known = saves.get(client);
  if (known) return known;
  const save = { run: null };
  saves.set(client, save);
  return save;
}

export function useThemeDraft({ workspace, refetch, canEdit, apps, staffId = null }: {
  workspace: ThemeWorkspaceDocument;
  refetch: () => Promise<{ data?: ThemeWorkspaceDocument }>;
  canEdit: boolean;
  /** What the active apps declare: their values hold back like any invalid field. */
  apps: DraftApps;
  /** The signed-in staff member: edits kept in this browser are theirs alone. */
  staffId?: string | null;
}) {
  const t = useMessages(themeEditorMessages);
  const queryClient = useQueryClient();
  const [history, dispatchHistory] = useReducer(editorHistory, workspace.draft.theme as Theme, startHistory);
  const working = history.present;
  const [saved, setSaved] = useState<SavedDraft>({
    theme: workspace.draft.theme as Theme,
    revision: workspace.draft.revision,
    basePublishedRevision: workspace.draft.basePublishedRevision,
  });
  /** The last drafts by revision: a page on the canvas says which one it was drawn from. */
  const drafts = useRef(new Map<number, Theme>());
  if (!drafts.current.has(saved.revision)) {
    drafts.current.set(saved.revision, saved.theme);
    for (const old of [...drafts.current.keys()].slice(0, -DRAFTS_KEPT)) drafts.current.delete(old);
  }
  const [published, setPublished] = useState({ theme: workspace.published.theme as Theme, revision: workspace.published.revision });
  const [lastPublished, setLastPublished] = useState(workspace.lastPublished);
  /** The document last sent: unsaved means what can be saved differs from it. */
  const [lastSent, setLastSent] = useState<Theme>(workspace.draft.theme as Theme);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [failure, setFailure] = useState<{ for: Theme; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [publishing, setPublishing] = useState(false);
  /** The app parts a refused publish named as missing a required setting (`theme_app_settings_missing`), by document path. */
  const [settingsMissing, setSettingsMissing] = useState<string[] | null>(null);
  /** Save without waiting (a change the preview shows only once saved). */
  const [urgent, setUrgent] = useState(false);

  const saveable = useMemo(() => saveableDraft(working, saved.theme, apps), [working, saved.theme, apps]);
  const pending = saveable?.theme ?? null;
  const dirty = useMemo(() => pending !== null && !sameFormValue(pending, lastSent), [pending, lastSent]);
  // Nothing can be saved: every invalid part is what to fix (the fix link opens the first, and the edits stay in this browser).
  const held = useMemo(() => saveable?.held ?? invalidDraftParts(working, apps), [saveable, working, apps]);
  const unsavedEdits = useMemo(() => !sameFormValue(working, lastSent), [working, lastSent]);
  const failedHere = failure !== null && pending !== null && sameFormValue(failure.for, pending);

  const dispatch = useCallback((action: EditorAction) => {
    if (!canEdit && action.type !== "replace") return;
    dispatchHistory(action);
  }, [canEdit]);
  const setDraft = useCallback((next: Theme | ((theme: Theme) => Theme)) => {
    dispatch({ type: "edit", update: (current) => (typeof next === "function" ? next(current) : next), at: Date.now() });
  }, [dispatch]);

  const latest = useRef({ working, pending, saved, published, conflict, busy });
  latest.current = { working, pending, saved, published, conflict, busy };
  /** The save under way, so an action that needs the draft saved waits for it instead of acting on the old revision. */
  const underWay = saveOf(queryClient);
  /** The document last sent, as soon as its save answers (state reaches `lastSent` only on the next render). */
  const sentRef = useRef<Theme>(lastSent);

  /** Makes a workspace read the editor's saved state, under `document` (the draft itself, or the edits combined with it). */
  const adopt = useCallback((data: ThemeWorkspaceDocument, document: Theme) => {
    const newer: SavedDraft = { theme: data.draft.theme as Theme, revision: data.draft.revision, basePublishedRevision: data.draft.basePublishedRevision };
    setSaved(newer);
    setLastSent(newer.theme);
    sentRef.current = newer.theme;
    setPublished({ theme: data.published.theme as Theme, revision: data.published.revision });
    setLastPublished(data.lastPublished);
    // Undo starts again: an older step would take the other person's changes out unseen.
    dispatchHistory({ type: "replace", theme: document });
    setConflict(null);
    setFailure(null);
  }, []);

  /**
   * Someone else saved first: their draft and these edits, combined and saved
   * next. Parts both changed wait for the merchant (`settleClashes`, from the
   * notice); until then nothing is saved and nothing is dropped. `notice`
   * says what happened: "combined" only when this editor had edits.
   */
  const combine = useCallback(async (notice: "combined" | "tryAgain", settleClashes?: SettleClashes) => {
    setBusy(true);
    try {
      // Two saves met: only now is their merge needed.
      const [{ data }, { mergeThemeDrafts }] = await Promise.all([refetch(), import("./merge-drafts")]);
      const { saved: base, working: mine, published: live } = latest.current;
      const moved = data !== undefined && (data.draft.revision !== base.revision
        || data.draft.basePublishedRevision !== base.basePublishedRevision || data.published.revision !== live.revision);
      // The server refused, yet nothing newer reads: only the merchant tries again, never a loop.
      if (!data || (!moved && !settleClashes)) return setConflict({ by: null, at: null, theirs: null });
      const theirs = data.draft.theme as Theme;
      let combined = mergeThemeDrafts(base.theme, theirs, mine);
      if (combined.clashes.length > 0) {
        const choices = settleClashes ? await settleClashes(combined.clashes) : null;
        if (!choices) return setConflict({ by: draftSaver(data.draft), at: data.draft.updatedAt ?? null, theirs });
        combined = mergeThemeDrafts(base.theme, theirs, mine, choices);
      }
      adopt(data, combined.theme);
      if (notice === "tryAgain") toast.info(t("draftChangedTryAgain"));
      else if (!sameFormValue(mine, base.theme)) toast.info(t("draftCombined"));
    } catch {
      setConflict({ by: null, at: null, theirs: null });
    } finally {
      setBusy(false);
    }
  }, [refetch, adopt, t]);

  /**
   * The cached workspace follows every draft this editor saves, so the next
   * time the editor opens (its route reads the cache first) it starts from
   * this revision, not one it already replaced: that stale start sent the
   * first-draft save with an old revision and named the merchant's own
   * earlier save as a conflict.
   */
  const rememberSaved = useCallback((next: SavedDraft) => {
    // A read that began before this save would put the older draft back.
    void queryClient.cancelQueries({ queryKey: themeWorkspaceQueryOptions().queryKey });
    queryClient.setQueryData(themeWorkspaceQueryOptions().queryKey, (current) => (current
      ? { ...current, draft: { ...current.draft, theme: next.theme as typeof current.draft.theme, revision: next.revision, basePublishedRevision: next.basePublishedRevision } }
      : current));
  }, [queryClient]);

  const save = useCallback(async () => {
    const { pending: sending, saved: base, conflict: blocked, busy: replacing } = latest.current;
    if (!sending || underWay.run !== null || blocked || replacing) return false;
    setSaving(true);
    setUrgent(false);
    const run = (async () => { try {
      const result = await apiData(postApiV1AdminSettingsThemeDraft({
        body: { expectedDraftRevision: base.revision, basePublishedRevision: base.basePublishedRevision, theme: sending },
      }));
      const next = { theme: sending, revision: result.revision, basePublishedRevision: result.basePublishedRevision };
      // What waits on this save reads the new revision before React re-renders.
      latest.current = { ...latest.current, saved: next };
      sentRef.current = sending;
      setSaved(next);
      rememberSaved(next);
      setLastSent(sending);
      setFailure(null);
      // The other people in the editor hear it at once (realtime presence).
      announceSave(THEME_PRESENCE_KEY, result.revision);
      return true;
    } catch (error) {
      if (isAdminApiConflictError(error)) void combine("combined");
      else setFailure({ for: sending, message: actionErrorText(error) });
      return false;
    } finally {
      underWay.run = null;
      setSaving(false);
    } })();
    underWay.run = run;
    return run;
  }, [combine, rememberSaved]);

  /**
   * Before publishing or replacing the draft: waits for a save already under
   * way (an autosave the merchant didn't wait for), then saves what is still
   * unsaved. False when a save failed: acting then would use an older revision.
   */
  const settle = useCallback(async () => {
    while (underWay.run) {
      if (!(await underWay.run)) return false;
    }
    const { pending: now } = latest.current;
    return now && !sameFormValue(now, sentRef.current) ? save() : true;
  }, [save]);

  // Edits save themselves a moment after the last one (at once when the preview needs them saved).
  useEffect(() => {
    if (!canEdit || !dirty || saving || conflict || failedHere || busy) return;
    const timer = window.setTimeout(() => void save(), urgent ? 0 : AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pending, canEdit, dirty, saving, conflict, failedHere, busy, urgent, save]);

  // The line is back: what could not be saved saves itself.
  useEffect(() => {
    const retry = () => setFailure(null);
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, []);

  // Edits a setting to fix held back before a reload come back, as one undoable edit.
  const restoredHeld = useRef(false);
  useEffect(() => {
    if (restoredHeld.current || !canEdit) return;
    restoredHeld.current = true;
    const kept = readHeldEdits(heldEditsKey(staffId), workspace.draft.revision);
    if (!kept || sameFormValue(kept, workspace.draft.theme)) return;
    dispatchHistory({ type: "edit", update: () => kept, at: Date.now() });
    toast.info(t("heldRestored"));
  }, [canEdit, workspace.draft.revision, workspace.draft.theme, t, staffId]);
  // Keep the edits held back (not the ones autosave is about to send) until they can be saved.
  useEffect(() => {
    if (!canEdit || !restoredHeld.current) return;
    writeHeldEdits(heldEditsKey(staffId), held.length > 0 && unsavedEdits ? { revision: saved.revision, theme: working } : null);
  }, [canEdit, held.length, unsavedEdits, saved.revision, working, staffId]);

  // A store without a draft gets one, so the preview has a draft to render.
  useEffect(() => {
    if (canEdit && saved.revision === 0 && !saving && !busy && !conflict && !failure) void save();
  }, [canEdit, saved.revision, saving, busy, conflict, failure, save]);

  /** The server's draft again, after a restore or a discard. */
  const reload = useCallback(async () => {
    setBusy(true);
    try {
      const { data } = await refetch();
      if (data) adopt(data, data.draft.theme as Theme);
    } catch (error) {
      toast.error(actionErrorText(error));
    } finally {
      setBusy(false);
    }
  }, [refetch, adopt]);

  /**
   * A newer draft read while this editor has nothing unsaved (its open's
   * refetch, a refetch on focus, another tab's save on a phone, where no
   * presence runs) is taken at once: there is nothing to keep. With unsaved
   * edits it is left alone; the next autosave meets the newer revision and
   * the two are combined.
   */
  useEffect(() => {
    if (workspace.draft.revision <= latest.current.saved.revision) return;
    if (unsavedEdits || saving || busy || underWay.run !== null) return;
    adopt(workspace, workspace.draft.theme as Theme);
  }, [workspace, unsavedEdits, saving, busy, adopt]);

  /**
   * Restores a published version or a restore point to the draft, or discards
   * the draft's changes. The editor's unsaved edits are saved first, so the
   * restore point the server keeps holds them; when that save fails nothing
   * is replaced, and the edits stay with the save status saying why.
   */
  const replaceDraft = useCallback(async (source: { version: number } | { point: string } | null, withoutMissingImages = false): Promise<{ missingImages: number } | null> => {
    if (!(await settle())) return null;
    setBusy(true);
    try {
      const { saved: base } = latest.current;
      const body = { expectedDraftRevision: base.revision, basePublishedRevision: base.basePublishedRevision };
      const options = withoutMissingImages ? { withoutMissingImages } : {};
      if (source === null) await apiData(postApiV1AdminSettingsThemeDiscard({ body }));
      else if ("version" in source) await apiData(postApiV1AdminSettingsThemeRestore({ body: { ...body, sourceRevision: source.version, ...options } }));
      else await apiData(postApiV1AdminSettingsThemeRestorePoint({ body: { ...body, id: source.point, ...options } }));
      toast.success(t(source === null ? "discarded" : "restored"));
      void queryClient.invalidateQueries({ queryKey: themeVersionsKey });
    } catch (error) {
      setBusy(false);
      if (isAdminApiConflictError(error)) void combine("tryAgain");
      else if (source !== null && error instanceof AdminApiResponseError && error.code === "theme_version_images_missing") {
        const images = (error.details as { missingImages?: unknown } | undefined)?.missingImages;
        return { missingImages: typeof images === "number" ? images : 1 };
      } else toast.error(actionErrorText(error));
      return null;
    }
    setBusy(false);
    await reload();
    return null;
  }, [settle, combine, reload, queryClient, t]);

  /** Publishes: unsaved edits are saved first, then the exact saved revision goes live. */
  const publish = useCallback(async (note: string) => {
    setPublishing(true);

    setSettingsMissing(null);
    try {
      if (!(await settle())) return false;
      const { saved: base } = latest.current;
      const result = await apiData(postApiV1AdminSettingsThemePublish({
        body: { expectedPublishedRevision: published.revision, expectedDraftRevision: base.revision, ...(note ? { note } : {}) },
      }));
      setPublished({ theme: base.theme, revision: result.published.revision });
      // Publishing moves the draft onto the new live revision: later saves start from it.
      setSaved({ theme: base.theme, revision: result.draft.revision, basePublishedRevision: result.draft.basePublishedRevision });
      setLastPublished(result.lastPublished);
      void queryClient.invalidateQueries({ queryKey: themeVersionsKey });
      void queryClient.invalidateQueries({ queryKey: themeWorkspaceQueryOptions().queryKey });
      await renewStorefront(queryClient);
      toast.success(t("published"));
      return true;
    } catch (error) {
      const missing = appSettingsMissing(error);
      if (missing) setSettingsMissing(missing);
      else if (isAdminApiConflictError(error)) void combine("tryAgain");
      else toast.error(actionErrorText(error));
      return false;
    } finally {
      setPublishing(false);
    }
  }, [settle, published.revision, combine, queryClient, t]);

  const status: SaveStatus = !canEdit ? "readOnly"
    : conflict ? "conflict"
      : saving ? "saving"
        : failedHere ? "failed"
          : saveable === null ? (unsavedEdits ? "blocked" : "held")
            : dirty ? "unsaved"
              : held.length > 0 ? "held"
                : "saved";
  /**
   * The draft differs from what is live (saved or not), by the same comparison
   * the server and the publish summary use: the documents' meaning, never
   * their key order (a store that never published reads the built-in default,
   * whose keys are not in the order a saved draft reads back).
   */
  const differsFromLive = useMemo(
    () => unsavedEdits || (saved.revision > 0 && compareThemeDocuments(published.theme, saved.theme).length > 0),
    [unsavedEdits, saved, published.theme],
  );

  return {
    history,
    working,
    dispatch,
    setDraft,
    saved,
    draftAt: useCallback((revision: number) => drafts.current.get(revision), []),
    published,
    lastPublished,
    pending,
    held,
    dirty,
    unsavedEdits,
    status,
    failureMessage: failedHere ? failure?.message ?? null : null,
    conflict,
    busy,
    publishing,
    differsFromLive,
    save,
    saveSoon: () => setUrgent(true),
    reload,
    settleConflict: (settleClashes: SettleClashes) => combine("combined", settleClashes),
    replaceDraft,
    publish,
    settingsMissing,
    clearAppsProblem: () => {

      setSettingsMissing(null);
    },
  };
}
