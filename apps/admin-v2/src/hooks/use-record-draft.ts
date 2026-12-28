import { useRef, useState, type SetStateAction } from "react";
import { SaveConflict, type SaveBarEntry } from "~/components/admin/shared/SaveBar";
import { freshDraft, mergeUneditedFields, rebaseSettingsDraft, type SettingsDraft } from "~/lib/draft-rebase";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { changedBody, sameFormValue, type ChangedBody } from "~/lib/form-values";
import type { MergeOptions } from "~/lib/three-way-merge";
import { toast } from "~/lib/toast";
import { useCommand } from "~/lib/use-command";

/** Rows of a list that merge one by one (a zone's charges), by each row's `key`. */
export const byKey = <Row extends { key: string }>(rows: readonly Row[]): Record<string, Row> =>
  Object.fromEntries(rows.map((row) => [row.key, row]));
/** Those rows as a list again; a row the merge removed is gone. */
export const rowsOf = <Row,>(rows: Record<string, Row>): Row[] => Object.values(rows).filter(Boolean);

/**
 * The draft of one record its page or list already read (a delivery zone, a
 * tax rate, a menu's places), kept with the version it was made against: the
 * settings form's rules (`useSettingsForm`) for a record that comes from a
 * parent. A newer version fills the fields nobody edited here and becomes the
 * base only when it changed none of the edited ones; otherwise the save goes
 * out against the old one, is refused, and the merchant chooses field by
 * field. A colleague's change is never overwritten unseen.
 */
export function useRecordDraft<Item, T extends object>(record: Item | null, {
  toDraft,
  revisionOf,
  latest,
  send,
  coupled,
  fields,
  describe,
  show,
  session,
}: {
  /** The record as the form edits it; null for a new one. */
  toDraft: (record: Item | null) => T;
  /** Grows with every save of the record. Left out for a record the API keeps no version of: a newer one is a read that says something else. */
  revisionOf?: (record: Item) => number;
  /** Reads the record again after a refused save; null when it is gone. */
  latest?: () => Promise<Item | null | undefined>;
  /**
   * Saves the draft against the version it was made on (`base`), then refreshes
   * the reads. `changed(toBody)` is the part of the body this person changed:
   * what an update sends.
   */
  send: (draft: T, base: Item | null, changed: ChangedBody<T>) => Promise<unknown>;
  /** Fields that change together, as one choice (`MergeOptions.coupled`). */
  coupled?: MergeOptions["coupled"];
  /** A draft or API body path → control id. */
  fields?: (path: string, draft: T) => string | undefined;
  /** What a path belongs to, when its label alone does not say (which charge a price is of); a whole row's own name. */
  describe?: (path: string, draft: T) => string | undefined;
  /** A value in words, where it is no plain text, number or choice. */
  show?: (path: string, value: unknown) => string | undefined;
  /** One editing session of a form that stays mounted (a dialog's opening): a new one starts from the record as it is. */
  session?: string | null;
}) {
  type State = SettingsDraft<T, Item | null>;
  const [stored, setState] = useState<State>(() => freshDraft<T, Item | null>(toDraft(record), record));
  const [read, setRead] = useState(record);
  /** Without versions, a read is newer when it says something else than the one before it. */
  const newer = (item: Item, than: Item | null | undefined) =>
    !than || (revisionOf ? revisionOf(item) > revisionOf(than) : !sameFormValue(toDraft(item), toDraft(than)));
  const onto = (now: State, item: Item) => rebaseSettingsDraft<T, Item | null>(now, toDraft(item), item, coupled);
  let state = stored;
  const [started, setStarted] = useState(session);
  if (session !== started) {
    setStarted(session);
    if (session) {
      setRead(record);
      state = freshDraft(toDraft(record), record);
      setState(state);
    }
  }
  // Forward only: right after a merge the parent may still hold the older read.
  if (record && record !== read && (revisionOf || newer(record, read))) {
    setRead(record);
    if (!revisionOf || newer(record, stored.savedRevision)) {
      state = onto(stored, record);
      setState(state);
    }
  }
  const current = useRef(state);
  current.current = state;

  const save = useCommand({
    mutationFn: async (): Promise<{ sent: T; before: Item | null | undefined; merged: boolean }> => {
      const { values, base, baseRevision, savedRevision } = current.current;
      try {
        await send(values, baseRevision ?? null, changedBody(values, base));
        return { sent: values, before: savedRevision, merged: false };
      } catch (error) {
        if (!baseRevision || !latest || !isAdminApiConflictError(error)) throw error;
        const found = await latest();
        // A 409 with nothing newer saved is a rule the draft breaks: its own words say which.
        if (!found || !newer(found, baseRevision)) throw error;
        const theirs = toDraft(found);
        const { mergeSettingsDraft } = await import("~/lib/merge-document");
        const merged = await mergeSettingsDraft(base, theirs, values, {
          coupled,
          fields: fields && ((path) => fields(path, values)),
          // A row one side removed is named by a version that still has it.
          describe: describe && ((path) => describe(path, values) ?? describe(path, theirs) ?? describe(path, base)),
          show,
        });
        // Not chosen yet: the edits stay, against the version they were made on.
        if (!merged) throw new SaveConflict();
        // What was typed since Save was pressed stays, on top of the merge.
        setState((now) => ({
          values: mergeUneditedFields(now.values, values, merged),
          savedValues: theirs, savedRevision: found, base: theirs, baseRevision: found,
        }));
        await send(merged, found, changedBody(merged, theirs)).catch(async (again: unknown) => {
          const newest = isAdminApiConflictError(again) && await latest();
          throw newest && newer(newest, found) ? new SaveConflict() : again;
        });
        return { sent: merged, before: found, merged: true };
      }
    },
    onSuccess: ({ sent, before, merged }) => {
      if (merged) void import("~/lib/merge-document").then(({ mergedMessage }) => toast.success(mergedMessage()));
      // What was sent is saved; what was typed meanwhile stays, and the server's own spelling of it comes back clean.
      setState((now) => now.savedRevision && now.savedRevision !== before && newer(now.savedRevision, before)
        ? { ...freshDraft<T, Item | null>(now.savedValues, now.savedRevision), values: mergeUneditedFields(now.values, sent, now.savedValues) }
        : { ...now, base: sent, savedValues: sent });
    },
  });

  const entry = {
    dirty: !sameFormValue(state.values, state.savedValues),
    saving: save.isPending,
    fields: fields && ((path: string) => fields(path, state.values)),
    save: () => save.mutateAsync(),
    discard: () => setState((now) => freshDraft(now.savedValues, now.savedRevision)),
    /** The latest saved version under the edits: a field nobody edited here takes it. */
    reload: latest && (async () => {
      const found = await latest();
      if (found) setState((now) => onto(now, found));
    }),
  } satisfies SaveBarEntry;
  return {
    draft: state.values,
    setDraft: (next: SetStateAction<T>) => setState((now) => {
      const values = typeof next === "function" ? next(now.values) : next;
      // Back to the saved version: the next edit is made against the latest one.
      return sameFormValue(values, now.savedValues) ? freshDraft(now.savedValues, now.savedRevision) : { ...now, values };
    }),
    /** The version on screen: what a delete names. */
    base: state.baseRevision ?? null,
    entry,
  };
}
