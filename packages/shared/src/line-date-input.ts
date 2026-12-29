// A product's date input (a cake for a day, a table, a ticket, a visit): what
// the merchant allows, the answer a cart line and an order keep, and its words.
// One more type of the buyer inputs (./line-properties), checked by the same
// functions in the page, the cart, the quote and the order. Days and times are
// the store's own, on its clock. Pure, browser-safe.
import { commerceCalendarDateKey, commerceWallTimeToEpoch, shiftCommerceCalendarDateKey } from "./commerce-time";
import { formatDateTime, numberLocale } from "./locale-format";
import { isRecord } from "./record";

export const DATE_INPUT_LIMITS = { noticeDays: 365, noticeHours: 720, maxDays: 730, times: 48 } as const;

export interface DateInputRules {
  /**
   * How long before it the buyer must order. `days`: calendar days, 0 is the
   * same day. `hours`: before the time chosen, so only with `times`.
   */
  notice: { count: number; unit: "days" | "hours" };
  /** The last day that can be chosen, in days after today. */
  maxDays: number;
  /** Weekdays never offered: 0 Sunday to 6 Saturday. */
  closedWeekdays: number[];
  /** The times offered on every day, each "14:30" or a slot "10:00-12:00"; empty: a day alone. */
  times: string[];
}

/** The store's clock an answer is judged by. */
export interface DateInputClock {
  now: Date | number;
  timeZone: string;
}

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const ANSWER = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?:-\d{2}:\d{2})?))?$/;

/** "14:30", or "10:00-12:00" with its end after its start. */
export function isDateInputTime(value: string): boolean {
  const [start, end, more] = value.split("-");
  return more === undefined && TIME.test(start!) && (end === undefined || (TIME.test(end) && end > start!));
}

/** The rules as stored, or why they are refused. Left out they are refused too: an edit would open every day. */
export function readDateInputRules(raw: unknown, path: string, issues: string[]): DateInputRules {
  const input = isRecord(raw) ? raw : {};
  if (!isRecord(raw)) issues.push(`${path} is required: how long before it to order, the last day, closed weekdays and times`);
  const whole = (value: unknown, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
  const notice = isRecord(input.notice) ? input.notice : { count: 0, unit: "days" };
  const unit = notice.unit === "hours" ? "hours" : "days";
  const most = unit === "hours" ? DATE_INPUT_LIMITS.noticeHours : DATE_INPUT_LIMITS.noticeDays;
  if (notice.unit !== "hours" && notice.unit !== "days") issues.push(`${path}.notice.unit is days or hours`);
  if (!whole(notice.count, most)) issues.push(`${path}.notice.count must be a whole number from 0 to ${most}`);
  const maxDays = input.maxDays ?? DATE_INPUT_LIMITS.noticeDays;
  if (!whole(maxDays, DATE_INPUT_LIMITS.maxDays)) issues.push(`${path}.maxDays must be a whole number from 0 to ${DATE_INPUT_LIMITS.maxDays}`);
  const closed = Array.isArray(input.closedWeekdays) ? input.closedWeekdays : [];
  if (!closed.every((day) => whole(day, 6))) issues.push(`${path}.closedWeekdays are numbers from 0 (Sunday) to 6`);
  const closedWeekdays = [...new Set(closed as number[])].sort((left, right) => left - right);
  if (closedWeekdays.length === 7) issues.push(`${path}.closedWeekdays must leave a day open`);
  const listed = Array.isArray(input.times) ? input.times : [];
  if (listed.length > DATE_INPUT_LIMITS.times) issues.push(`${path}.times must have at most ${DATE_INPUT_LIMITS.times} entries`);
  if (!listed.every((time) => typeof time === "string" && isDateInputTime(time))) issues.push(`${path}.times are "14:30" or "10:00-12:00"`);
  const times = [...new Set(listed.map(String))].sort();
  if (unit === "hours" && times.length === 0) issues.push(`${path}.notice in hours needs times`);
  const rules = {
    notice: { count: whole(notice.count, most) ? notice.count : 0, unit },
    maxDays: whole(maxDays, DATE_INPUT_LIMITS.maxDays) ? maxDays : DATE_INPUT_LIMITS.noticeDays,
    closedWeekdays,
    times,
  } satisfies DateInputRules;
  if (issues.length === 0 && noticeDays(rules) > rules.maxDays) issues.push(`${path}.maxDays ends before the notice does`);
  return rules;
}

const noticeDays = ({ notice }: DateInputRules) => notice.unit === "days" ? notice.count : Math.floor(notice.count / 24);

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
  try {
    if (shiftCommerceCalendarDateKey(day, 0) !== day) return null;
  } catch {
    return null;
  }
  return { day, time: match[2] ?? null };
}

export const dateAnswerValue = (day: string, time: string | null | undefined) => day && time ? `${day}T${time}` : day;

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();

/** Whether the time can still be ordered on the day: in the future, and with the notice before it. */
function inTime(rules: DateInputRules, day: string, time: string, clock: DateInputClock): boolean {
  const [hours, minutes] = time.slice(0, 5).split(":").map(Number);
  const starts = commerceWallTimeToEpoch(clock.timeZone, day, hours!, minutes!);
  const notice = rules.notice.unit === "hours" ? rules.notice.count * 3_600 : 0;
  return starts !== null && starts * 1_000 >= Number(clock.now) + notice * 1_000;
}

/** The first and last day that can be chosen now; the last may be a closed weekday. */
export function dateInputBounds(rules: DateInputRules, clock: DateInputClock): { min: string; max: string } {
  const today = commerceCalendarDateKey(clock.timeZone, clock.now);
  const first = rules.notice.unit === "days"
    ? shiftCommerceCalendarDateKey(today, rules.notice.count)
    : commerceCalendarDateKey(clock.timeZone, Number(clock.now) + rules.notice.count * 3_600_000);
  // A day whose last time is over (or too soon) is no choice.
  const open = rules.times.length === 0 || rules.times.some((time) => inTime(rules, first, time, clock));
  let min = open ? first : shiftCommerceCalendarDateKey(first, 1);
  for (let days = 0; days < 7 && rules.closedWeekdays.includes(weekday(min)); days += 1) min = shiftCommerceCalendarDateKey(min, 1);
  return { min, max: shiftCommerceCalendarDateKey(today, rules.maxDays) };
}

/** The offered times that can still be ordered on a day. */
export function openDateInputTimes(rules: DateInputRules, day: string, clock: DateInputClock): string[] {
  return rules.times.filter((time) => inTime(rules, day, time, clock));
}

export type DateInputProblem =
  /** Sooner than the store can do it: `day` is the first it can. */
  | { kind: "too_early"; day: string }
  | { kind: "too_late"; day: string }
  | { kind: "closed_day" }
  /** The day needs one of the offered times. */
  | { kind: "time_required" }
  /** Not a time the store offers. */
  | { kind: "time_unavailable" }
  | { kind: "invalid" };

/** Why a day that is one can't be had now (`date_unavailable`), as a cart, a quote or an order answers it. */
export type DateUnavailableProblem = Exclude<DateInputProblem, { kind: "invalid" }>;

/** Why an answer can't be taken now; null when it can. */
export function dateInputProblem(rules: DateInputRules, value: string, clock: DateInputClock): DateInputProblem | null {
  const answer = readDateAnswer(value);
  if (!answer) return { kind: "invalid" };
  const { min, max } = dateInputBounds(rules, clock);
  if (answer.day < min) return { kind: "too_early", day: min };
  if (answer.day > max) return { kind: "too_late", day: max };
  if (rules.closedWeekdays.includes(weekday(answer.day))) return { kind: "closed_day" };
  if (rules.times.length === 0) return answer.time === null ? null : { kind: "time_unavailable" };
  if (answer.time === null) return { kind: "time_required" };
  if (!rules.times.includes(answer.time)) return { kind: "time_unavailable" };
  // Too soon on the first day itself: a later time of it is still open.
  return inTime(rules, answer.day, answer.time, clock) ? null : { kind: "too_early", day: min };
}

// ── Words ─────────────────────────────────────────────────────────────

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
