// Quiet hours in a buyer's own time zone. A country with several zones is
// quiet while it is night in any of them, so nobody there is woken; where no
// hour is day everywhere, the first zone decides. Pure.

import { isValidTimeZone, timeZoneOffsetSeconds } from "./commerce-time";

const HOUR = 3_600;
const DAY = 24 * HOUR;

/** Hours of the day: quiet from `quietFrom` until `quietTo` (past midnight when it is the smaller). Equal: never quiet. */
export interface QuietHours {
  quietFrom: number;
  quietTo: number;
}

type LocaleTimeZones = Intl.Locale & { getTimeZones?: () => string[] | undefined; timeZones?: string[] };

/** The time zones of an ISO 3166-1 alpha-2 country, or none when it is unknown. */
export function countryTimeZones(country: string | null | undefined): string[] {
  if (!country || !/^[A-Z]{2}$/u.test(country)) return [];
  try {
    const locale = new Intl.Locale(`und-${country}`) as LocaleTimeZones;
    return (locale.getTimeZones?.() ?? locale.timeZones ?? []).filter(isValidTimeZone);
  } catch {
    return [];
  }
}

/** When the quiet time that covers `at` (epoch seconds) in one zone ends, or null when `at` is not quiet there. */
function quietEnd(at: number, zone: string, hours: QuietHours): number | null {
  const local = at + timeZoneOffsetSeconds(zone, at);
  const midnight = Math.floor(local / DAY) * DAY;
  const hour = Math.floor((local - midnight) / HOUR);
  const quiet = hours.quietFrom <= hours.quietTo
    ? hour >= hours.quietFrom && hour < hours.quietTo
    : hour >= hours.quietFrom || hour < hours.quietTo;
  if (!quiet) return null;
  const end = midnight + hours.quietTo * HOUR + (hour >= hours.quietTo ? DAY : 0);
  // The offset at the end may differ (daylight saving); a caller asks again at the answer.
  return Math.max(at + 60, end - timeZoneOffsetSeconds(zone, end - (local - at)));
}

/** The first time from `at` (epoch seconds) that is quiet in none of `zones`: `at` itself when it is day now. */
export function quietUntil(at: number, zones: readonly string[], hours: QuietHours): number {
  let time = at;
  while (time <= at + 2 * DAY) {
    const ends = zones.flatMap((zone) => quietEnd(time, zone, hours) ?? []);
    if (ends.length === 0) return time;
    time = Math.max(...ends);
  }
  return zones.length > 1 ? quietUntil(at, zones.slice(0, 1), hours) : time;
}
