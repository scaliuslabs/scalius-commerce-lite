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
  const changed = (Object.keys(body) as Array<keyof B>).filter((key) => !sameFormValue(body[key], before[key]));
  const sent = new Set(changed.flatMap((key) => [key, ...(needs[key] ?? [])]));
  return Object.fromEntries(Object.entries(body).filter(([key]) => sent.has(key as keyof B))) as Partial<B>;
}

/** `changedFields` of one save, by how its editor writes a body from the values it holds. */
export type ChangedBody<T> = <B extends object>(toBody: (values: T) => B, needs?: Parameters<typeof changedFields<B>>[2]) => Partial<B>;
export const changedBody = <T,>(values: T, before: T): ChangedBody<T> =>
  (toBody, needs) => changedFields(toBody(values), toBody(before), needs);

/** Use only for domain sets; ordered rows and payment methods must keep their order. */
export function sortedUniqueStrings<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}
