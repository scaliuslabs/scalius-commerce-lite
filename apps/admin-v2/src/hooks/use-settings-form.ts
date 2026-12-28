import { useCallback, useContext, useEffect, useRef, useState, type SetStateAction } from "react";
import { announceSave } from "~/lib/realtime/store";
import { PresenceScopeContext } from "~/lib/realtime/store";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import { useSaveBar, type SaveBarEntry, type SaveProblem } from "~/components/admin/shared/SaveBar";
import { readSettingsRevisionConflict } from "~/lib/admin-api-error";
import { translate } from "~/i18n";
import { savedNotOnText } from "~/i18n/api-refusals";
import { saveBarMessages } from "~/i18n/save-bar";
import type { MergeOptions } from "~/lib/three-way-merge";
import { mergeUneditedFields, rebaseSettingsDraft } from "~/lib/draft-rebase";
import { changedBody, freshDraft, sameFormValue, type ChangedBody, type SettingsDraft } from "~/lib/form-values";
import { useCommand } from "~/lib/use-command";

/**
 * A settings document's revision as its GET returns it (`data.revision`): a
 * number, or one number per document for an endpoint that edits several.
 */
export type SettingsRevision = number | Record<string, number>;

interface UseSettingsFormOptions<T extends object, SaveResult, R extends SettingsRevision> {
  queryKey: readonly unknown[];
  /** The GET payload; its `revision` is kept apart from the form values. */
  fetchFn: () => Promise<Partial<T>>;
  /**
   * Sends the save at the revision the values were loaded at (`expectedRevision`).
   * `changed(toBody)` is the part of the body this person changed: all an endpoint
   * that takes partial changes needs.
   */
  saveFn: (values: T, expectedRevision: R, changed: ChangedBody<T>) => Promise<SaveResult>;
  resolveSavedValues?: (result: SaveResult, submittedValues: T) => T | undefined;
  defaultValues: T;
  /** The same editable representation for cached reads, reloads and save acknowledgements. */
  toDraft?: (values: T) => T;
  successMessage?: string;
  errorMessage?: string;
  invalidateQueryKeys?: readonly (readonly unknown[])[];
  /** What to fix before Save, each with its words and its control (`SaveBarEntry.problems`). */
  problems?: (values: T) => SaveProblem[];
  /** False: this person may not save it. */
  canEdit?: boolean;
  /** Names this card in the page's "couldn't save" banner. */
  label?: string;
  /** API body path → control id, so a rejected field is marked in place (see `SaveBarEntry.fields`). */
  fields?: SaveBarEntry["fields"];
  /**
   * Fields that must keep one person's version together when two saves meet
   * (lib/three-way-merge.ts). Every other field merges on its own.
   */
  coupled?: MergeOptions["coupled"];
}

function readRevision(data: unknown): SettingsRevision | undefined {
  const revision = data && typeof data === "object" ? (data as { revision?: unknown }).revision : undefined;
  return typeof revision === "number" || (revision !== null && typeof revision === "object")
    ? revision as SettingsRevision
    : undefined;
}

/** The revision travels beside the values, never inside them. */
function withoutRevision<T extends object>(data: T): T {
  const { revision: _revision, notOn: _notOn, ...fields } = data as T & { revision?: unknown; notOn?: unknown };
  return fields as T;
}

function formValues<T extends object>(defaults: T, data: Partial<T> | undefined, toDraft?: (values: T) => T): T {
  const values = { ...defaults, ...withoutRevision(data ?? {}) } as T;
  return toDraft ? toDraft(values) : values;
}

/**
 * One settings card: loads its document, keeps the merchant's draft, and saves
 * it at the revision it was loaded at. Inside a page save bar the bar owns
 * Save/Discard and the error banner; a save refused because someone else saved
 * first offers "Reload and keep my edits" there (never a silent overwrite).
 */
export function useSettingsForm<
  T extends object,
  SaveResult = unknown,
  R extends SettingsRevision = number,
>({
  queryKey,
  fetchFn,
  saveFn,
  resolveSavedValues,
  defaultValues,
  toDraft,
  successMessage = translate(saveBarMessages, "saved"),
  errorMessage = translate(saveBarMessages, "notSavedOne"),
  invalidateQueryKeys = [],
  problems,
  canEdit = true,
  label,
  fields,
  coupled,
}: UseSettingsFormOptions<T, SaveResult, R>) {
  const queryClient = useQueryClient();
  // The settings page's presence key: a save here tells its other viewers at once.
  const scopeKey = useContext(PresenceScopeContext);

  const { data, dataUpdatedAt, error, isError, isLoading } = useQuery({
    queryKey: queryKey as unknown[],
    queryFn: fetchFn,
  });
  const dataUpdateCount =
    queryClient.getQueryState(queryKey as unknown[])?.dataUpdateCount ?? 0;
  const hasLoaded = data !== undefined && !isError;

  const defaultValuesRef = useRef(defaultValues);
  const toDraftRef = useRef(toDraft);
  toDraftRef.current = toDraft;
  // Route loaders prefetch settings: seed from the cache so navigation never
  // flashes default values.
  const cachedDraft = () => {
    const cached = queryClient.getQueryData<Partial<T>>(queryKey as unknown[]);
    return freshDraft(formValues(defaultValues, cached, toDraft), readRevision(cached) as R | undefined);
  };
  const [storedDraft, setDraft] = useState<SettingsDraft<T, R>>(cachedDraft);
  // Another document under the same form (a message in another language) starts from its own values:
  // text of the one before is never shown, or saved, as this one's.
  const documentKey = JSON.stringify(queryKey);
  const [draftOf, setDraftOf] = useState(documentKey);
  let draftState = storedDraft;
  if (draftOf !== documentKey) {
    draftState = cachedDraft();
    setDraftOf(documentKey);
    setDraft(draftState);
  }
  const openDocument = useRef(documentKey);
  openDocument.current = documentKey;
  const { values, savedValues } = draftState;
  const coupledRef = useRef(coupled);
  coupledRef.current = coupled;
  const inSaveBarRef = useRef(false);
  const ignoredReads = useRef({ document: documentKey, updates: -1 });

  // A refresh may acknowledge normalization even when structural sharing keeps
  // the same data object. Preserve local edits against the prior saved snapshot.
  useEffect(() => {
    const ignored = ignoredReads.current;
    if (data && (ignored.document !== documentKey || dataUpdateCount > ignored.updates)) {
      const nextValues = formValues(defaultValuesRef.current, data, toDraftRef.current);
      setDraft((current) => rebaseSettingsDraft(current, nextValues, readRevision(data) as R | undefined, coupledRef.current));
    }
  }, [data, dataUpdatedAt, dataUpdateCount, documentKey]);

  /** Loads the latest saved version under the draft, keeping edited fields. */
  const reloadLatest = useCallback(
    () => queryClient.invalidateQueries({ queryKey: queryKey as unknown[] }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key's content, not its identity
    [queryClient, documentKey],
  );

  // The version the draft was edited from: the merge's base and the revision a save asserts.
  const draftRef = useRef(draftState);
  draftRef.current = draftState;

  /**
   * Someone saved first: merge their version with this draft field by field
   * (lib/three-way-merge.ts) and save again at their revision. A field both
   * changed differently goes to the merchant's side-by-side choice; cancelling
   * it keeps the draft unsaved and the conflict on screen.
   */
  const mergeAfterConflict = async (draft: T): Promise<{ values: T; theirs: T; revision: R } | null> => {
    const latest = await fetchFn();
    const revision = readRevision(latest);
    if (revision === undefined) return null;
    const theirs = formValues(defaultValuesRef.current, latest, toDraftRef.current);
    const { mergeSettingsDraft } = await import("~/lib/merge-document");
    const values = await mergeSettingsDraft(draftRef.current.base, theirs, draft, { coupled, fields });
    return values ? { values, theirs, revision: revision as R } : null;
  };

  const mutation = useCommand({
    // The revision the edits were made against. Cards that share a document
    // rebase onto the cached one at save time (another card's save just moved
    // it), so one save bar never conflicts with itself; a field both changed
    // keeps the old revision and the server refuses it.
    mutationFn: async (typed: T): Promise<{ result: SaveResult; submitted: T; merged: boolean; savedKey: readonly unknown[] }> => {
      const savedKey = queryKey;
      const cached = queryClient.getQueryData<Partial<T>>(queryKey as unknown[]);
      const pinned = { ...draftRef.current, values: typed };
      const cachedRevision = readRevision(cached) as R | undefined;
      const current = cached && cachedRevision !== undefined && !sameFormValue(cachedRevision, pinned.baseRevision)
        ? rebaseSettingsDraft(pinned, formValues(defaultValuesRef.current, cached, toDraftRef.current), cachedRevision, coupled)
        : pinned;
      const draft = current.values;
      try {
        const result = await saveFn(draft, current.baseRevision as R, changedBody(draft, current.base));
        return { result, submitted: draft, merged: false, savedKey };
      } catch (error) {
        if (!readSettingsRevisionConflict(error)) throw error;
        const merged = await mergeAfterConflict(draft).catch(() => null);
        if (!merged) throw error;
        // The form shows the merged draft over the other save while it saves.
        setDraft((current) => ({
          values: mergeUneditedFields(current.values, draft, merged.values),
          savedValues: merged.theirs,
          savedRevision: merged.revision,
          base: merged.theirs,
          baseRevision: merged.revision,
        }));
        const result = await saveFn(merged.values, merged.revision, changedBody(merged.values, merged.theirs));
        return { result, submitted: merged.values, merged: true, savedKey };
      }
    },
    onSuccess: async ({ result, submitted: submittedValues, merged, savedKey }) => {
      if (merged) void import("~/lib/merge-document").then(({ mergedMessage }) => toast.success(mergedMessage()));
      if (scopeKey) {
        // The fields this save changed (names, never values), so other viewers can say what merged.
        const base = draftRef.current.base as Record<string, unknown>;
        const sent = submittedValues as Record<string, unknown>;
        announceSave(scopeKey, null, Object.keys(sent).filter((key) => !sameFormValue(sent[key], base[key])));
      }
      const savedRevision = readRevision(result);
      const resolved = resolveSavedValues?.(result, submittedValues);
      const canonicalValues = resolved && withoutRevision(resolved);
      if (canonicalValues || savedRevision !== undefined) {
        await queryClient.cancelQueries({ queryKey: savedKey as unknown[] });
        queryClient.setQueryData<Partial<T>>(savedKey as unknown[], (cached) => ({
          ...(canonicalValues ?? cached),
          ...(savedRevision === undefined ? {} : { revision: savedRevision }),
        }) as Partial<T>);
      }
      // Ignore reads published before this write was acknowledged, even if
      // their React effects are still queued.
      const savedDocument = JSON.stringify(savedKey);
      const stillOpen = openDocument.current === savedDocument;
      if (stillOpen) {
        ignoredReads.current = { document: savedDocument, updates: queryClient.getQueryState(savedKey as unknown[])?.dataUpdateCount ?? 0 };
      }
      const nextValues = formValues(defaultValuesRef.current, canonicalValues ?? submittedValues, toDraftRef.current);
      // Compare with what this request submitted, including edits that revert
      // to the previous saved value while the request is in flight.
      if (stillOpen) setDraft((current) => {
        const revision = (savedRevision ?? current.savedRevision) as R | undefined;
        return {
          values: mergeUneditedFields(current.values, submittedValues, nextValues),
          savedValues: nextValues,
          savedRevision: revision,
          base: nextValues,
          baseRevision: revision,
        };
      });

      const invalidations = invalidateQueryKeys.map((key) =>
        queryClient.invalidateQueries({ queryKey: key as unknown[] }),
      );
      if (!canonicalValues) {
        invalidations.push(
          queryClient.invalidateQueries({ queryKey: savedKey as unknown[] }),
        );
      }
      await Promise.all(invalidations);
      // A page save bar reports one success for all of its cards.
      const notOn = savedNotOnText(result);
      if (notOn) toast.warning(notOn, { duration: 10_000 });
      else if (!inSaveBarRef.current) toast.success(successMessage);
    },
    onError: (error) => {
      // In a save scope the page banner lists the problem instead.
      if (inSaveBarRef.current) return;
      if (readSettingsRevisionConflict(error)) {
        toast.error(translate(saveBarMessages, "conflict"), {
          duration: 10_000,
          action: { label: translate(saveBarMessages, "reloadKeepEdits"), onClick: () => void reloadLatest() },
        });
        return;
      }
      toast.error(error instanceof Error && error.message ? error.message : errorMessage);
    },
  });

  // An edit changes the fields it names and keeps the rest of the document: a setter that returns
  // only its own fields (a message editor's `templates`) never drops what the read also carried
  // (its language, the store), which would leave the form unsaved after the edit is undone.
  const setValues = useCallback((next: SetStateAction<T>) => {
    setDraft((current) => {
      const values = { ...current.values, ...(typeof next === "function" ? (next as (previous: T) => T)(current.values) : next) };
      // Back to the saved version: the next edit is made against the latest one.
      return sameFormValue(values, current.savedValues) ? freshDraft(current.savedValues, current.savedRevision) : { ...current, values };
    });
  }, []);

  const setValue = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  }, [setValues]);

  const isDirty = !sameFormValue(values, savedValues);
  const reset = useCallback(() => {
    setDraft((current) => freshDraft(current.savedValues, current.savedRevision));
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!hasLoaded) {
      toast.error(translate(saveBarMessages, "reloadFirst"));
      return;
    }
    await mutation.mutateAsync(values);
  }, [hasLoaded, values, mutation]);

  inSaveBarRef.current = useSaveBar({
    dirty: isDirty,
    saving: mutation.isPending,
    locked: !canEdit,
    // Kept edits whose document could not be read again: nothing says what they would overwrite.
    problems: hasLoaded ? problems?.(values) : [{ message: translate(saveBarMessages, "reloadFirst") }],
    label,
    fields,
    save: () => mutation.mutateAsync(values).then(({ result }) => result),
    discard: reset,
    reload: reloadLatest,
  });

  return {
    values,
    savedValues,
    setValue,
    setValues,
    isDirty,
    reset,
    isLoading,
    isLoaded: hasLoaded,
    isLoadError: isError,
    loadError: error,
    isSaving: mutation.isPending,
    handleSubmit,
    refetch: reloadLatest,
  };
}

