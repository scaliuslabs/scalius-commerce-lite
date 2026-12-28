// How a form's unsaved edits move onto a newer saved version: the rules the
// settings form and the record draft share, apart from both.
import { sameFormValue } from "~/lib/form-values";
import type { MergeOptions } from "~/lib/three-way-merge";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/**
 * The incoming saved version with the draft's edits on top. Nested settings
 * objects merge field by field: an edit to `a.x` keeps the other save's
 * `a.y`, never the whole `a` the draft started from (which a later save would
 * write back over theirs).
 */
export function mergeUneditedFields<T extends object>(current: T, baseline: T, incoming: T): T {
  const next = { ...incoming };
  for (const key of Object.keys({ ...baseline, ...current }) as (keyof T)[]) {
    const mine: unknown = current[key];
    const base: unknown = baseline[key];
    if (sameFormValue(mine, base)) continue;
    const theirs: unknown = incoming[key];
    next[key] = (isPlainObject(mine) && isPlainObject(base) && isPlainObject(theirs)
      ? mergeUneditedFields(mine, base, theirs)
      : mine) as T[keyof T];
  }
  return next;
}

/**
 * A card's draft: what the merchant typed (`values`), the latest saved
 * version under it (`savedValues`, what Discard returns to), and the version
 * the edits were made against (`base`, `baseRevision`): the save asserts
 * `baseRevision`, so a refetch never moves the version an edit claims.
 */
export interface SettingsDraft<T, R> {
  values: T;
  savedValues: T;
  savedRevision: R | undefined;
  base: T;
  baseRevision: R | undefined;
}

export function freshDraft<T, R>(values: T, revision: R | undefined): SettingsDraft<T, R> {
  return { values, savedValues: values, savedRevision: revision, base: values, baseRevision: revision };
}

/** Both saves changed the same value, differently (what `threeWayMerge` lists; that module loads only once a save is refused). */
function bothChanged(base: unknown, theirs: unknown, mine: unknown): boolean {
  if (sameFormValue(theirs, base) || sameFormValue(mine, base) || sameFormValue(mine, theirs)) return false;
  if (!isPlainObject(base) || !isPlainObject(theirs) || !isPlainObject(mine)) return true;
  return [...new Set([...Object.keys(base), ...Object.keys(theirs), ...Object.keys(mine)])].some((key) => bothChanged(base[key], theirs[key], mine[key]));
}

/** Whether a newer save and the draft clash: in one field, or in a group that changes together. */
export function saveClash<T extends object>(base: T, theirs: T, mine: T, groups: (keyof T)[][] = []): boolean {
  const differ = (a: T, b: T, keys: (keyof T)[]) => keys.some((key) => !sameFormValue(a[key], b[key]));
  return bothChanged(base, theirs, mine)
    || groups.some((group) => differ(base, theirs, group) && differ(base, mine, group) && differ(theirs, mine, group));
}

/**
 * A newer saved version arrives under the draft (a realtime refetch, another
 * card's save, a focus refetch). Untouched fields take it. The edits move onto
 * it only when the other save changed none of the fields they changed (the
 * three-way merge a refused save would make anyway); otherwise the edits keep
 * the version they were made against, so the save is refused and the merchant
 * chooses field by field, never a silent overwrite of the other save.
 */
export function rebaseSettingsDraft<T extends object, R>(
  draft: SettingsDraft<T, R>,
  incoming: T,
  revision: R | undefined,
  coupled?: MergeOptions["coupled"],
): SettingsDraft<T, R> {
  if (sameFormValue(draft.values, draft.savedValues)) return freshDraft(incoming, revision);
  const groups = Object.values(coupled ?? {}) as (keyof T)[][];
  const values = mergeUneditedFields(draft.values, draft.savedValues, incoming);
  // A group that changes together stays whole: an edit to part of it is never shown inside the other save's version.
  for (const group of groups) {
    if (group.every((key) => sameFormValue(draft.values[key], draft.savedValues[key]))) continue;
    for (const key of group) values[key] = draft.values[key];
  }
  const clean = !saveClash(draft.base, incoming, draft.values, groups);
  return clean
    ? { values, savedValues: incoming, savedRevision: revision, base: incoming, baseRevision: revision }
    : { ...draft, values, savedValues: incoming, savedRevision: revision };
}
