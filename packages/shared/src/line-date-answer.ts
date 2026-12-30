// The day (and time) a buyer chose, as a cart line and an order keep it, and its words. Apart from the rules it was
// chosen by (./line-date-input): every page that lists a cart reads an answer, only the page that asks needs the rules
// and the store's clock. Pure, browser-safe.
import { formatDateTime, numberLocale } from "./locale-format";

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const ANSWER = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?:-\d{2}:\d{2})?))?$/;

/** "14:30", or "10:00-12:00" with its end after its start. */
export function isDateInputTime(value: string): boolean {
  const [start, end, more] = value.split("-");
  return more === undefined && TIME.test(start!) && (end === undefined || (TIME.test(end) && end > start!));
}

export interface DateAnswer {
  /** `YYYY-MM-DD`. */
  day: string;
  /** One of the offered times, as offered; null for a day alone. */
  time: string | null;
}

/** An answer as a line keeps it: `2027-01-05`, `2027-01-05T14:30`, `2027-01-05T10:00-12:00`. */
export function readDateAnswer(value: string): DateAnswer | null {
  const match = ANSWER.exec(value);
  if (!match || (match[2] !== undefined && !isDateInputTime(match[2]))) return null;
  const day = match[1]!;
  // A day of the calendar: 30 February rolls over, or is no date at all.
  const read = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(read.getTime()) || read.toISOString().slice(0, 10) !== day) return null;
  return { day, time: match[2] ?? null };
}

interface DateReader {
  language: string;
  region: string | null | undefined;
}

/** "10:00 am", or a slot's "10:00 am – 12:00 pm", as the reader's country writes times. */
export function dateInputTimeText(time: string, reader: DateReader): string {
  return time.split("-").map((part) => formatDateTime(new Date(`2000-01-01T${part}:00Z`), numberLocale(reader.language, reader.region), {
    hour: "numeric", minute: "2-digit", timeZone: "UTC",
  })).join(" – ");
}

/** "5 January 2027", without a weekday, for a sentence. */
export function dateInputDayText(day: string, reader: DateReader): string {
  return formatDateTime(new Date(`${day}T00:00:00Z`), numberLocale(reader.language, reader.region), { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** An answer as people read it: "Tuesday, 5 January 2027, 10:00 am – 12:00 pm"; the text itself when it is no answer. */
export function dateAnswerText(value: string, reader: DateReader): string {
  const answer = readDateAnswer(value);
  if (!answer) return value;
  const day = formatDateTime(new Date(`${answer.day}T00:00:00Z`), numberLocale(reader.language, reader.region), {
    weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  });
  return answer.time ? `${day}, ${dateInputTimeText(answer.time, reader)}` : day;
}
