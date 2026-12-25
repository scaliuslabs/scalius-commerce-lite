// What staff type to find a person's record, read one way by every list and
// the dashboard's search: "rahim", "রহিম" and "Rohim" name one buyer; a phone
// is found by its whole number in any form, its beginning, or the last digits
// a caller reads out; "#1516" is an order. Every part is an index range, so a
// search reads its matches only, however many orders the store has.
import type { Database } from "@scalius/database/client";
import { toLatinDigits } from "@scalius/shared/phone-input";
import { isEmailAddress } from "@scalius/shared/text-scan";
import { sql, type SQL } from "drizzle-orm";
import { nameSpellings } from "./name-spellings";
import { isFts5SearchEnabled, searchKeyColumn, searchKeys } from "./text-search";

/** The people a list searches, and where each keeps a phone and an e-mail. */
const PEOPLE = {
  orders: { phone: "customer_phone", email: "customer_email" },
  customers: { phone: "phone", email: "email" },
} as const;
export type PeopleSource = keyof typeof PEOPLE;

/** The fewest digits that name a phone: a caller's "last four". */
const PHONE_DIGITS = 4;
/** The fewest that find phones by their beginning: "0171" begins a quarter of a store's phones. */
const BEGINNING_DIGITS = 5;
/** Digits written as a phone is: spaces, dashes, dots and brackets between them, a plus before. */
const PHONE_RUN = /(?<![\p{L}\p{M}\p{N}])\+?\(?\d(?:[\s().-]*\d)+(?![\p{L}\p{M}\p{N}])/gu;

/** A typed phone's digits without what a caller adds or leaves out: the 00 or 0 before the number. */
const significant = (digits: string) => digits.replace(/^0+/, "");

/** How a stored phone can begin when it was typed from its start: as typed, or Bangladesh's number with and without its code. */
export function phoneBeginnings(digits: string): string[] {
  const number = significant(digits);
  const national = number.startsWith("880") ? number.slice(3) : number;
  return [...new Set([digits, number, national, `0${national}`, `880${national}`])].filter((form) => form.length >= PHONE_DIGITS);
}

export interface PeopleQuery {
  /** A whole e-mail address: only that one is meant. */
  email: string | null;
  phones: string[];
  /** The rest, as typed. */
  words: string;
}

export function readPeopleQuery(typed: string): PeopleQuery {
  const text = typed.trim();
  if (isEmailAddress(text)) return { email: text, phones: [], words: "" };
  const phones: string[] = [];
  const words = toLatinDigits(text).replace(PHONE_RUN, (run) => {
    const digits = run.replace(/\D/g, "");
    if (digits.length < PHONE_DIGITS) return run;
    phones.push(digits);
    return " ";
  });
  return { email: null, phones, words };
}

/**
 * The keys (`searchKeyColumn`) of the records of `source` a typed text finds:
 * every word and every phone in it must match. Undefined when it holds nothing
 * to search by.
 */
export function peopleKeys(db: Database, source: PeopleSource, typed: string): SQL | undefined {
  const table = sql.raw(source);
  const key = sql.raw(searchKeyColumn(db));
  const { email, phones, words } = readPeopleQuery(typed);
  if (email) return sql`SELECT ${key} FROM ${table} WHERE lower(trim(${sql.raw(PEOPLE[source].email)})) = lower(${email})`;
  const parts: SQL[] = [];
  const named = searchKeys(db, source, words, { forms: nameSpellings });
  if (named) parts.push(named);
  const phone = sql.raw(PEOPLE[source].phone);
  for (const digits of phones) {
    // Its last digits seek the index on the last four, whatever the country code before them: as typed ("0123" may end
    // a phone), or without the 0 a stored number does not have ("0151 23456789" is +4915123456789).
    const endsWith = (end: string) => sql`substr(${phone}, length(${phone}) - ${sql.raw(String(end.length - 1))}) = ${end}`;
    const ends = sql`SELECT ${key} FROM ${table} WHERE ${endsWith(digits.slice(-PHONE_DIGITS))} AND (${endsWith(digits)} OR ${endsWith(significant(digits))})`;
    const begins = digits.length < BEGINNING_DIGITS ? undefined
      : searchKeys(db, source, digits, { column: PEOPLE[source].phone as never, forms: () => phoneBeginnings(digits) });
    parts.push(begins ? sql`SELECT * FROM (${begins} UNION ${ends}) AS phone_matches` : ends);
  }
  // In one SELECT: SQLite gives UNION and INTERSECT one precedence, and a caller unions this with other keys.
  return parts.length > 1 || (named && !isFts5SearchEnabled(db)) ? sql`SELECT * FROM (${sql.join(parts, sql` INTERSECT `)}) AS people` : parts[0];
}
