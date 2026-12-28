// Loaded once a newer version of the record on screen arrives.
import type { FieldValues, UseFormReturn } from "react-hook-form";
import { mergeUneditedFields, saveClash } from "~/lib/draft-rebase";
import { copyValues, rebaseForm, versionOf } from "./use-form-save-bar";

const fileOf = (value: unknown) => (value as { id?: string } | null | undefined)?.id;

/**
 * Puts a newer saved version under the form's edits, also an edit's nested
 * neighbours. Where both changed the same field the form stays as it is: its
 * save is refused, and the merchant asks for the newer one (`asked`).
 */
export function takeNewerRecord<T extends FieldValues, C, R extends FieldValues>(form: UseFormReturn<T, C, R>, newer: T, asked = false) {
  const before = copyValues(form.formState.defaultValues as T);
  const mine = form.getValues();
  if (asked || (versionOf(newer) > versionOf(before) && !saveClash(before, newer, mine))) {
    const merged: FieldValues = mergeUneditedFields(mine, before, newer);
    // A picked file goes whole: never one picture's address with another's size and words.
    for (const key of Object.keys(mine)) if (fileOf(mine[key]) !== fileOf(before[key])) merged[key] = mine[key];
    rebaseForm(form, before, newer, merged as T);
  }
}
