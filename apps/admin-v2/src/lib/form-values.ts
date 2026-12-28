/** Compare drafts without treating object key order as an edit.
 * Arrays stay ordered. Null and empty strings differ from missing/undefined fields.
 */
export function sameFormValue(a: unknown, b: unknown): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => sameFormValue(value, b[index]));
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const aPrototype = Object.getPrototypeOf(a);
  const bPrototype = Object.getPrototypeOf(b);
  if ((aPrototype !== Object.prototype && aPrototype !== null)
    || (bPrototype !== Object.prototype && bPrototype !== null)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .every((key) => sameFormValue(left[key], right[key]));
}

/**
 * What a save sends: the top-level fields of its request body that differ from
 * the body the version it was edited from gives. A field nobody changed stays
 * out, so it never undoes a colleague's change to it, and one the form cannot
 * show is never written over. `needs` names the fields the API reads together
 * with a changed one, or resets when that one comes alone.
 */
export function changedFields<B extends object>(body: B, before: B, needs: Partial<Record<keyof B, ReadonlyArray<keyof B>>> = {}): Partial<B> {
  const keys = Object.keys(body) as Array<keyof B>;
  const changed = keys.filter((key) => !sameFormValue(body[key], before[key]));
  return Object.fromEntries(keys.filter((key) => changed.some((other) => other === key || needs[other]?.includes(key))).map((key) => [key, body[key]])) as Partial<B>;
}

/**
 * Whether `changedFields` left anything to send. A space typed after a name
 * is an edit of the form and no change of the record, and some updates refuse
 * a body that changes nothing.
 */
export const hasChanges = (body: object) => Object.keys(body).length > 0;

/** `changedFields` of one save, by how its editor writes a body from the values it holds. */
export type ChangedBody<T> = <B extends object>(toBody: (values: T) => B, needs?: Parameters<typeof changedFields<B>>[2]) => Partial<B>;
export const changedBody = <T,>(values: T, before: T): ChangedBody<T> =>
  (toBody, needs) => changedFields(toBody(values), toBody(before), needs);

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

/** Use only for domain sets; ordered rows and payment methods must keep their order. */
export function sortedUniqueStrings<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}
