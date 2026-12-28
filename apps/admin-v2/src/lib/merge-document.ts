/**
 * The merge an editor runs when a save meets a newer revision.
 * Loaded only then (`import()`),
 * so editors pay nothing for it until two saves meet.
 */
import { formatNumber, translate } from "~/i18n";
import { realtimeMergeMessages } from "~/i18n/realtime-merge";
import { SaveConflict } from "~/components/admin/shared/save-errors";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { toast } from "~/lib/toast";
import { changedBody, sameFormValue, type ChangedBody } from "./form-values";
import { mergeDisplayValue, requestMergeChoice, type MergeChoiceRow } from "./merge-choice";
import { resolveMerge, threeWayMerge, type MergeClash, type MergeOptions } from "./three-way-merge";

export { mergeDisplayValue, requestMergeChoice, threeWayMerge };

/** Words for showing a value in the side-by-side choice. */
export function mergeWords() {
  return {
    empty: translate(realtimeMergeMessages, "emptyValue"),
    on: translate(realtimeMergeMessages, "valueOn"),
    off: translate(realtimeMergeMessages, "valueOff"),
    items: (count: number) => translate(realtimeMergeMessages, "valueItems", { count }),
    number: (value: number) => formatNumber(value),
  };
}

/** The toast after a save that combined two saves. */
export function mergedMessage(): string {
  return translate(realtimeMergeMessages, "merged");
}

/** One side-by-side row per clash, with the editor's labels and value formatting. */
export function clashRows(
  clashes: readonly MergeClash[],
  label: (path: string) => string,
  show: (path: string, value: unknown) => string = (_path, value) => mergeDisplayValue(value, mergeWords()),
): MergeChoiceRow[] {
  return clashes.map((clash) => ({
    key: clash.key,
    label: [...new Set(clash.paths.map(label))].join(", "),
    theirs: clash.paths.map((path) => show(path, clash.theirs[path])).join(" · "),
    mine: clash.paths.map((path) => show(path, clash.mine[path])).join(" · "),
    coupled: clash.paths.length > 1,
  }));
}

/** The label the page shows for a field: its control's `<label>`, else null. */
function controlLabel(path: string, fields: Record<string, string> | ((path: string) => string | undefined) | undefined): string | null {
  const lookup = (key: string) => typeof fields === "function" ? fields(key) : fields?.[key];
  const controlId = lookup(path) ?? lookup(path.split(".")[0]!);
  if (controlId && typeof document !== "undefined" && typeof CSS !== "undefined") {
    const text = document.querySelector(`label[for="${CSS.escape(controlId)}"]`)?.textContent?.trim();
    if (text) return text;
  }
  return null;
}

/** A field with no label on the page: its key in words. */
function keyInWords(path: string): string {
  const last = path.split(".").pop() ?? path;
  const words = last.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A settings document's three-way merge: the merged values, or null when the
 * merchant cancelled the choice for a real same-field clash.
 */
export async function mergeSettingsDraft<T extends object>(
  base: T,
  theirs: T,
  mine: T,
  options: {
    coupled?: MergeOptions["coupled"];
    fields?: Record<string, string> | ((path: string) => string | undefined);
    describe?: (path: string) => string | undefined;
    show?: (path: string, value: unknown) => string | undefined;
  },
): Promise<T | null> {
  const result = threeWayMerge(base, theirs, mine, { coupled: options.coupled });
  if (result.clashes.length === 0) return result.merged;
  const words = mergeWords();
  const label = (path: string) => {
    const owner = options.describe?.(path);
    // A whole row (`rates.<key>`) is its own name: its key is internal and never shown.
    const field = controlLabel(path, options.fields) ?? (owner && path.split(".").length <= 2 ? null : keyInWords(path));
    return [owner, field].filter(Boolean).join(" · ");
  };
  const choices = await requestMergeChoice({
    rows: clashRows(
      result.clashes,
      label,
      (path, value) => options.show?.(path, value) ?? mergeDisplayValue(value, words),
    ),
  });
  return choices ? resolveMerge(result, choices) : null;
}

/**
 * The save of a record draft (`useRecordDraft`) that met a newer version: the
 * edits go out again on top of it, once the merchant has chosen where both
 * changed the same field.
 */
export async function mergeRefusedSave<T extends object, Item>(
  error: unknown,
  { values, base, baseRevision }: { values: T; base: T; baseRevision: Item },
  { toDraft, newer, latest, send, onMerged, coupled, fields, describe, show }: {
    toDraft: (record: Item) => T;
    newer: (item: Item, than: Item) => boolean;
    latest: () => Promise<Item | null | undefined>;
    send: (draft: T, base: Item, changed: ChangedBody<T>) => Promise<unknown>;
    onMerged: (merged: T, found: Item) => void;
    coupled?: MergeOptions["coupled"];
    fields?: (path: string, draft: T) => string | undefined;
    describe?: (path: string, draft: T) => string | undefined;
    show?: (path: string, value: unknown) => string | undefined;
  },
): Promise<{ sent: T; before: Item; merged: true }> {
  const found = await latest();
  // A 409 with nothing newer saved is a rule the draft breaks: its own words say which.
  if (!found || !newer(found, baseRevision)) throw error;
  const theirs = toDraft(found);
  const merged = await mergeSettingsDraft(base, theirs, values, {
    coupled,
    fields: fields && ((path) => fields(path, values)),
    // A row one side removed is named by a version that still has it.
    describe: describe && ((path) => describe(path, values) ?? describe(path, theirs) ?? describe(path, base)),
    show,
  });
  // Not chosen yet: the edits stay, against the version they were made on.
  if (!merged) throw new SaveConflict();
  onMerged(merged, found);
  // Both made the same change, or the merchant kept theirs: it is all saved already, and the API refuses a save of nothing.
  if (!sameFormValue(merged, theirs)) await send(merged, found, changedBody(merged, theirs)).catch(async (again: unknown) => {
    const newest = isAdminApiConflictError(again) && await latest();
    throw newest && newer(newest, found) ? new SaveConflict() : again;
  });
  toast.success(mergedMessage());
  return { sent: merged, before: found, merged: true };
}
