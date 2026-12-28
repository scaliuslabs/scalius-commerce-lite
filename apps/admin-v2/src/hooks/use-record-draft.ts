import { useEffect, useRef, useState, type SetStateAction } from "react";
import type { SaveBarEntry } from "~/components/admin/shared/SaveBar";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { changedBody, freshDraft, sameFormValue, type ChangedBody, type SettingsDraft } from "~/lib/form-values";
import type { MergeOptions } from "~/lib/three-way-merge";
import { useCommand } from "~/lib/use-command";

/** Rows of a list that merge one by one (a zone's charges), by each row's `key`. */
export const byKey = <Row extends { key: string }>(rows: readonly Row[]): Record<string, Row> =>
  Object.fromEntries(rows.map((row) => [row.key, row]));
/** Those rows as a list again; a row the merge removed is gone. */
export const rowsOf = <Row,>(rows: Record<string, Row>): Row[] => Object.values(rows).filter(Boolean);

/**
 * What moves edits onto a newer version. It loads with the first edit: a form
 * without edits takes any version as it is. Until it is here the edits keep
 * the version they were made on, so a save that met a colleague's is refused
 * and merged, never written over it.
 */
let rules: typeof import("~/lib/draft-rebase") | undefined;
const loadRules = async () => (rules ??= await import("~/lib/draft-rebase"));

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
  /** Reads the record again after a refused save; null when it is gone. Left out where the API refuses none (tags, staff roles). */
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
  const fresh = (from: Item | null): State => freshDraft(toDraft(from), from);
  /** Without versions, a read is newer when it says something else than the one before it. */
  const newer = (item: Item, than: Item | null | undefined) =>
    !than || (revisionOf ? revisionOf(item) > revisionOf(than) : !sameFormValue(toDraft(item), toDraft(than)));
  const [stored, setState] = useState(() => fresh(record));
  const [started, setStarted] = useState(session);
  // Forward only: right after a merge the parent may still hold the older read.
  const behind = (now: State, item: Item | null): item is Item => !!item && item !== now.savedRevision && newer(item, now.savedRevision);
  const edited = (now: State) => !sameFormValue(now.values, now.savedValues);
  /** A newer version under the edits. */
  const onto = (now: State, item: Item): State => {
    if (!rules || !edited(now)) return fresh(item);
    const next = rules.rebaseSettingsDraft<T, Item | null>(now, toDraft(item), item, coupled);
    // A save the API never refuses is made on the latest read, so it names this person's changes and none of a colleague's.
    return latest ? next : { ...next, base: next.savedValues, baseRevision: item };
  };
  let state = stored;
  if (session !== started) setStarted(session);
  if (session !== started ? session : behind(stored, record) && (rules || !edited(stored))) {
    state = session !== started ? fresh(record) : onto(stored, record!);
    setState(state);
  }
  const dirty = edited(state);
  const [, ruled] = useState(false);
  useEffect(() => {
    // Read again once they are here: a newer version may be waiting.
    if (dirty && !rules) void loadRules().then(() => ruled(true), () => undefined);
  }, [dirty]);
  const current = useRef(state);
  current.current = state;

  const save = useCommand({
    mutationFn: async (): Promise<{ sent: T; before: Item | null | undefined; merged?: boolean }> => {
      const { values, base, baseRevision, savedRevision } = current.current;
      try {
        await send(values, baseRevision ?? null, changedBody(values, base));
        return { sent: values, before: savedRevision };
      } catch (error) {
        if (!baseRevision || !latest || !isAdminApiConflictError(error)) throw error;
        const [{ mergeRefusedSave }, { mergeUneditedFields }] = await Promise.all([import("~/lib/merge-document"), loadRules()]);
        return mergeRefusedSave<T, Item>(error, { values, base, baseRevision }, {
          toDraft, newer, latest, send, coupled, fields, describe, show,
          // What was typed since Save was pressed stays, on top of the merge.
          onMerged: (merged, found) => setState((now) => ({ ...fresh(found), values: mergeUneditedFields(now.values, values, merged) })),
        });
      }
    },
    // What was sent is saved; what was typed meanwhile stays, and the server's own spelling of it comes back clean.
    onSuccess: ({ sent, before }) => setState((now) => behind({ ...now, savedRevision: before }, now.savedRevision ?? null)
      ? { ...freshDraft(now.savedValues, now.savedRevision), values: rules ? rules.mergeUneditedFields(now.values, sent, now.savedValues) : now.values }
      : { ...now, base: sent, savedValues: sent }),
  });

  const entry = {
    dirty,
    saving: save.isPending,
    fields: fields && ((path: string) => fields(path, state.values)),
    save: () => save.mutateAsync(),
    discard: () => setState((now) => freshDraft(now.savedValues, now.savedRevision)),
    /** The latest saved version under the edits: a field nobody edited here takes it. */
    reload: latest && (async () => {
      const [found] = await Promise.all([latest(), loadRules()]);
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
