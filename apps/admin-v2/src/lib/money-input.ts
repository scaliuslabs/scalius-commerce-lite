/**
 * The amount in a draft's plain text (what `NumberTextInput` reports: "60",
 * "1500.5"), or null when it is empty, no number, below zero or finer than two
 * decimals. It never sees what was typed: the field reads that.
 */
export function draftAmount(text: string): number | null {
  return /^\d{1,12}(?:\.\d{1,2})?$/.test(text) ? Number(text) : null;
}
