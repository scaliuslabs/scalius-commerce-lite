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
import { LIST_LEAD_LIMIT } from "../utils/list-lead";
import { isFts5SearchEnabled, searchKeyColumn, searchKeyParts, searchKeys, searchMatcher } from "./text-search";

/** The people a list searches, and where each keeps a phone and an e-mail. */
const PEOPLE = {
  orders: { phone: "customer_phone", email: "customer_email", text: ["customer_name", "customer_phone", "customer_email", "id"] },
  customers: { phone: "phone", email: "email", text: ["name", "phone", "email"] },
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

/** What a search reads of a record to test it: its searched columns, and the two it is identified by. */
interface PersonText {
  text: ReadonlyArray<string | null>;
  phone: string | null;
  email: string | null;
}

export interface PeopleSearch {
  /** The keys (`searchKeyColumn`) of the records found. */
  keys: SQL;
  /** The same asked of a record already read (`utils/list-lead.ts`). */
  matches: (person: PersonText) => boolean;
  /**
   * Of a search with several parts, the records found, read from the rarest
   * part's: "Md 0122" reads the phones that end so and looks for "Md" on
   * them, never every "Md". `rarest` alone when even that part names more
   * than `LIST_LEAD_LIMIT` rows. Undefined with one part.
   */
  narrow?: () => Promise<{ found: SQL } | { rarest: SQL }>;
}

/**
 * The records of `source` a typed text finds: every word and every phone in
 * it must match. Undefined when it holds nothing to search by.
 */
export function peopleSearch(db: Database, source: PeopleSource, typed: string): PeopleSearch | undefined {
  const table = sql.raw(source);
  const key = sql.raw(searchKeyColumn(db));
  const { email, phones, words } = readPeopleQuery(typed);
  if (email) {
    return {
      keys: sql`SELECT ${key} FROM ${table} WHERE lower(trim(${sql.raw(PEOPLE[source].email)})) = lower(${email})`,
      matches: (person) => person.email?.trim().toLowerCase() === email.toLowerCase(),
    };
  }
  const parts: SQL[] = [];
  const tests: Array<(person: PersonText) => boolean> = [];
  const named = searchKeys(db, source, words, { forms: nameSpellings });
  const hasNames = searchMatcher(db, words, nameSpellings);
  if (named && hasNames) {
    parts.push(...searchKeyParts(db, source, words, nameSpellings));
    tests.push(({ text }) => hasNames(text));
  }
  const phone = sql.raw(PEOPLE[source].phone);
  for (const digits of phones) {
    // Its last digits seek the index on the last four, whatever the country code before them: as typed ("0123" may end
    // a phone), or without the 0 a stored number does not have ("0151 23456789" is +4915123456789).
    const ends = [digits, significant(digits)].filter((end) => end.length >= PHONE_DIGITS);
    const endsWith = (end: string) => sql`substr(${phone}, length(${phone}) - ${sql.raw(String(end.length - 1))}) = ${end}`;
    const byEnd = sql`SELECT ${key} FROM ${table} WHERE ${endsWith(digits.slice(-PHONE_DIGITS))} AND (${sql.join(ends.map(endsWith), sql` OR `)})`;
    const beginnings = digits.length < BEGINNING_DIGITS ? [] : phoneBeginnings(digits);
    const options = { column: PEOPLE[source].phone as never, forms: () => beginnings };
    parts.push(beginnings.length > 0 ? sql`SELECT * FROM (${searchKeys(db, source, digits, options)!} UNION ALL ${byEnd}) AS phone_matches` : byEnd);
    const begins = beginnings.length > 0 ? searchMatcher(db, digits, options.forms) : undefined;
    tests.push((person) => person.phone !== null && (ends.some((end) => person.phone!.endsWith(end)) || (begins?.([person.phone]) ?? false)));
  }
  if (parts.length === 0) return undefined;
  const narrow = async () => {
    const sizes = await db.select(Object.fromEntries(parts.map((part, index) =>
      [index, sql<number>`(SELECT count(*) FROM (SELECT 1 FROM (${part}) AS part LIMIT ${LIST_LEAD_LIMIT + 1}) AS capped_part)`.as(`part_${index}`)])))
      .from(sql`(SELECT 1 AS one) AS counted`) as Array<Record<number, number>>;
    const size = (index: number) => Number(sizes[0]![index]);
    const rarest = parts.reduce((least, _, index) => (size(index) < size(least) ? index : least), 0);
    if (size(rarest) > LIST_LEAD_LIMIT) return { rarest: parts[rarest]! };
    const columns = PEOPLE[source].text;
    const rows = await db.select({
      key: sql<string | number>`people.${key}`.as("person_key"),
      ...Object.fromEntries(columns.map((column) => [column, sql<string | null>`people.${sql.raw(column)}`.as(`person_${column}`)])),
    }).from(sql`${table} AS people`).where(sql`people.${key} IN (${parts[rarest]})`) as Array<Record<string, string | null> & { key: string | number }>;
    const found = rows.filter((row) => tests.every((test) => test({
      text: columns.map((column) => row[column]!), phone: row[PEOPLE[source].phone]!, email: row[PEOPLE[source].email]!,
    })));
    const type = sql.raw(isFts5SearchEnabled(db) ? "INTEGER" : "TEXT");
    return { found: sql`SELECT CAST(value AS ${type}) AS ${key} FROM json_each(${JSON.stringify(found.map((row) => row.key))})` };
  };
  return {
    narrow: parts.length > 1 ? narrow : undefined,
    // In one SELECT: SQLite gives UNION and INTERSECT one precedence, and a list unions this with its other sources.
    keys: parts.length > 1 || (named && !isFts5SearchEnabled(db)) ? sql`SELECT * FROM (${sql.join(parts, sql` INTERSECT `)}) AS people` : parts[0]!,
    matches: (person) => tests.every((test) => test(person)),
  };
}
