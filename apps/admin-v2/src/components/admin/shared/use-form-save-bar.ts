import * as React from "react";
import type { FieldErrors, FieldValues, Path, PathValue, UseFormReturn } from "react-hook-form";
import { translate } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { mergeUneditedFields, saveClash } from "~/lib/draft-rebase";
import { changedBody, sameFormValue, type ChangedBody } from "~/lib/form-values";
import { SaveNeedsFixes, SaveNotCompleted, useSaveBar, useSaveScope, type SaveProblem } from "./SaveBar";

export { SaveNotCompleted };

interface FormSaveBarOptions<T extends FieldValues, R extends FieldValues> {
  form: UseFormReturn<T, unknown, R>;
  saving: boolean;
  /** The merchant may not save (role, fail-closed lock). */
  locked?: boolean;
  /**
   * Saves valid values; throws when the save failed. `changed(toBody)` is the
   * part of the request body this person changed: what an update sends.
   */
  save: (values: R, changed: ChangedBody<R>) => Promise<unknown>;
  /** Fields the server set on save (a new id, the next revision), from what `save` resolved with. */
  savedValues?: (result: unknown) => Partial<T>;
  /**
   * The saved record as its query reads it now, as form values. A newer one
   * (another save, a page opened on a cached record) moves under the edits,
   * unless both changed the same field: that save is refused and `reload` offered.
   */
  record?: T;
  /** After a revision conflict: puts the latest saved record under the merchant's edits (`rebaseForm`). */
  reload?: () => Promise<unknown>;
}

const EMPTY = {};
/** The version a form's values carry (a collection's is `version`). */
const versionOf = (values: object = EMPTY) => (values as { revision?: number }).revision ?? (values as { version?: number }).version ?? 0;

/** A deep copy of form values (plain objects, arrays, dates; files and other instances as they are). */
export function copyValues<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyValues) as T;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyValues(item)])) as T;
  }
  return value;
}

/**
 * Makes `saved` the form's last-saved values without losing work: a field the
 * merchant changed since `before` was taken (while a save was on its way, or
 * before a reload) keeps the edit and stays dirty; every other field, also one
 * nested beside it, takes its saved value.
 */
export function rebaseForm<T extends FieldValues, C, R extends FieldValues>(
  form: UseFormReturn<T, C, R>,
  before: T,
  saved: T,
) {
  const current = form.getValues();
  const merged = mergeUneditedFields(current, before, saved);
  form.reset(saved, { keepValues: true });
  for (const key of Object.keys({ ...saved, ...current }) as Array<Path<T>>) {
    const next = merged[key] as PathValue<T, Path<T>>;
    // Marks the edits dirty again (reset cleared the list) and puts saved values in place.
    if (!sameFormValue(next, current[key]) || !sameFormValue(next, saved[key])) form.setValue(key, next, { shouldDirty: true });
  }
}

/**
 * Every message in a form's errors, rows and nested fields included: a value
 * that is refused where no control shows it (a row in a closed section) is
 * still said, and one without words gets the general ones.
 */
export function formProblems(errors: FieldErrors | undefined): SaveProblem[] {
  const problems: SaveProblem[] = [];
  const read = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const { type, message } = node as { type?: unknown; message?: unknown };
    if (typeof type === "string" || typeof message === "string") {
      problems.push({ message: typeof message === "string" && message ? message : translate(fieldErrorMessages, "invalid") });
      return;
    }
    // A field's own element is no error.
    for (const [key, value] of Object.entries(node)) if (key !== "ref") read(value);
  };
  read(errors);
  return problems;
}

/**
 * The save banner's line for each field a failed save found invalid. Call the
 * returned function with the failed submit's errors for the lines to throw in
 * a `SaveNotCompleted`; once a field is valid again (fixed, or reset) its line
 * comes off the banner, which closes with its last line.
 */
export function useFieldErrorLines<T extends FieldValues, C, R extends FieldValues>(form: UseFormReturn<T, C, R>) {
  const resolveErrors = useSaveScope()?.resolveErrors;
  const shown = React.useRef(new Map<string, string>());
  // Read while rendering so the form keeps telling this hook when its errors change.
  const invalid = Object.keys(form.formState.errors).join(",");
  React.useEffect(() => {
    const invalidFields = invalid.split(",");
    const fixed = [...shown.current].filter(([field]) => !invalidFields.includes(field));
    if (fixed.length === 0) return;
    for (const [field] of fixed) shown.current.delete(field);
    resolveErrors?.(fixed.map(([, line]) => line));
  }, [invalid, resolveErrors]);
  return React.useCallback((errors: FieldErrors<T>, describe: (field: keyof T & string) => string): string[] => {
    shown.current = new Map((Object.keys(errors) as Array<keyof T & string>).map((field) => [field, describe(field)]));
    return [...shown.current.values()];
  }, []);
}

/**
 * Whether the form's values differ from its last-saved values, by the same
 * rule as every other draft (`sameFormValue`). react-hook-form's own
 * `isDirty` counts object keys, so a control that mounts without a default
 * (an optional field shown only in another mode) adds an `undefined` key and
 * keeps the form dirty after every edit is undone. Its `isDirty` is still the
 * cheap first check, and `dirtyFields` is read so a field returning to its
 * saved value re-renders the caller.
 */
export function useFormDirty<T extends FieldValues, C, R extends FieldValues>(form: UseFormReturn<T, C, R>): boolean {
  const { isDirty, dirtyFields, defaultValues } = form.formState;
  void dirtyFields;
  return isDirty && !sameFormValue(form.getValues(), defaultValues);
}

/**
 * Puts a react-hook-form editor on the page's contextual save bar. The bar
 * appears once the form is dirty; Save validates and runs `save`, then the
 * values sent become the last-saved ones (edits typed meanwhile stay unsaved),
 * and Discard returns to the last saved values. Call it inside a `SaveBarProvider`.
 */
export function useFormSaveBar<T extends FieldValues, R extends FieldValues>({
  form,
  saving,
  locked = false,
  save,
  savedValues,
  record,
  reload,
}: FormSaveBarOptions<T, R>) {
  const isDirty = useFormDirty(form);
  const saved = () => form.formState.defaultValues as T;
  React.useEffect(() => {
    if (!record || saving || versionOf(record) <= versionOf(saved())) return;
    if (!saveClash(saved(), record, form.getValues())) rebaseForm(form, copyValues(saved()), record);
  });
  const { errors } = form.formState;
  const latestLocked = React.useRef(locked);
  latestLocked.current = locked;
  useSaveBar({
    dirty: isDirty,
    locked,
    saving,
    problems: formProblems(errors),
    save: () =>
      new Promise<void>((resolve, reject) => {
        if (latestLocked.current) { reject(new SaveNotCompleted(translate(resourceMessages, "readOnly")).as("refused")); return; }
        let refused = false;
        form
          .handleSubmit(
            async (values) => {
              if (latestLocked.current) throw new SaveNotCompleted(translate(resourceMessages, "readOnly")).as("refused");
              const sent = copyValues(form.getValues());
              // The same values with every edit undone: their bodies differ by the edits alone.
              const before = { ...values };
              for (const key of Object.keys({ ...saved(), ...sent })) {
                if (!sameFormValue(sent[key], saved()[key])) (before as FieldValues)[key] = saved()[key];
              }
              const result = await save(values, changedBody(values, before));
              rebaseForm(form, sent, { ...sent, ...savedValues?.(result) });
              resolve();
            },
            () => { refused = true; },
          )()
          // Once the form has marked its fields: Save names them.
          .then(() => { if (refused) reject(new SaveNeedsFixes()); }, reject);
      }),
    discard: () => form.reset(),
    reload,
  });
}
