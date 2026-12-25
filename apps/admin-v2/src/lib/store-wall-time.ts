import { commerceCalendarDayBounds, commerceWallTimeToEpoch, timeZoneOffsetSeconds } from "@scalius/shared/commerce-time";
import { getStoreTimeZone } from "./store-time-zone";

const WALL_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::([0-5]\d)(?:\.\d{1,3})?)?$/;

/**
 * An instant as the store's clock shows it, "2026-10-07T09:00" (its seconds
 * too when it has any), or "" for none. The dashboard types and shows every
 * time on the store's clock, never the laptop's.
 */
export function storeWallTime(instant: Date | null | undefined): string {
  if (!instant || Number.isNaN(instant.getTime())) return "";
  const offset = timeZoneOffsetSeconds(getStoreTimeZone(), Math.floor(instant.getTime() / 1_000));
  const wall = new Date(instant.getTime() + offset * 1_000).toISOString();
  return wall.slice(0, wall.slice(17, 19) === "00" ? 16 : 19);
}

/** The instant a time on the store's clock names, or null when it is not a whole, real date and time. */
export function storeInstant(wall: string): Date | null {
  const parts = WALL_TIME.exec(wall);
  if (!parts) return null;
  const epoch = commerceWallTimeToEpoch(getStoreTimeZone(), parts[1]!, Number(parts[2]), Number(parts[3]));
  return epoch === null ? null : new Date((epoch + Number(parts[4] ?? 0)) * 1_000);
}

/** The last second of a day on the store's calendar. */
export function storeDayEnd(day: string): Date {
  return new Date(commerceCalendarDayBounds(getStoreTimeZone(), day).end * 1_000);
}
