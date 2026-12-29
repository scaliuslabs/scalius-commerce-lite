/**
 * What a tag field does with typed or pasted text (`tag-field.tsx`): which
 * characters part it into values, what one entry becomes, and when two are one.
 */

/** One entry as the value it is kept as, or why it is not one. */
export type TagReading = { value: string } | { problem: string };

export interface TagRules {
  /** What parts typed or pasted text. Default `TAG_SEPARATOR`. */
  separator?: RegExp;
  /** Default: the entry's words with single spaces. */
  read?: (entry: string) => TagReading;
  /** Two values with the same key are one. Default: letter case aside. */
  key?: (value: string) => string;
  /** What a chip shows when that is shorter than the value (an address without "https://"). */
  show?: (value: string) => string;
}

/** Tags, which may hold spaces: commas and lines part them. */
const TAG_SEPARATOR = /[,\n]+/;
/** Values with no space in them (addresses, e-mails, codes): spaces and semicolons part them too. */
export const WORD_SEPARATOR = /[\s,;]+/;
/** Phrases that may hold a number: a comma that groups its digits ("10,000 mAh", "1,00,000") stays. */
export const PHRASE_SEPARATOR = /\n+|(?<!\p{Nd}),|,(?!(?:\p{Nd}{2},)*\p{Nd}{3}(?!\p{Nd}))/u;
/** Lines of text, commas and all. A field holds no line break, so what stays in it is parted by " | ". */
export const LINE_SEPARATOR = /\n+|\s\|\s/;

export function splitTags(text: string, separator: RegExp = TAG_SEPARATOR): string[] {
  return text.split(separator).map((part) => part.trim()).filter(Boolean);
}

/** Entries put back into the field as text its separator parts again. */
export function joinTags(entries: readonly string[], separator: RegExp = TAG_SEPARATOR): string {
  return entries.join(separator.test(",") ? ", " : separator.test(" ") ? " " : " | ");
}

export interface TagAddition {
  values: string[];
  rejected: Array<{ entry: string; problem: string }>;
  /** The values already held that were entered again, as held. */
  repeated: string[];
  /** Left out because `max` values are in. */
  over: string[];
}

/** Adds what was typed or pasted to `current`: each entry read, one of each, at most `max`. */
export function addTags(current: readonly string[], text: string, rules: TagRules = {}, max = Infinity): TagAddition {
  const { separator, read = (entry: string) => ({ value: entry.replace(/\s+/g, " ") }), key = (value: string) => value.toLocaleLowerCase() } = rules;
  const addition: TagAddition = { values: [...current], rejected: [], repeated: [], over: [] };
  const held = new Map(current.map((value) => [key(value), value]));
  for (const entry of splitTags(text, separator)) {
    const reading = read(entry);
    if ("problem" in reading) {
      addition.rejected.push({ entry, problem: reading.problem });
      continue;
    }
    const same = held.get(key(reading.value));
    if (same !== undefined) addition.repeated.push(same);
    else if (addition.values.length >= max) addition.over.push(entry);
    else {
      addition.values.push(reading.value);
      held.set(key(reading.value), reading.value);
    }
  }
  return addition;
}
