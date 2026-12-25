// The D1 database's size against the store's cap. D1 refuses writes once a
// database reaches it (storeFacts().databaseBytes), and checkout is a write,
// so Home and the readiness probe report the size well before then, and the
// size saved once a day says until when there is room. Turso and PostgreSQL
// bill and cap storage by their own plans: no reading there.
import { storeFacts } from "@scalius/shared/capacity";

export type DatabaseStorageState = "ok" | "warning" | "critical";

export interface DatabaseStorage {
  usedBytes: number;
  capBytes: number;
  state: DatabaseStorageState;
}

/** Warn at 70% of the cap (room to export, prune or move); critical from 90%. */
export const DATABASE_STORAGE_WARNING_RATIO = 0.7;
export const DATABASE_STORAGE_CRITICAL_RATIO = 0.9;

export function databaseStorage(usedBytes: number, capBytes = storeFacts().databaseBytes): DatabaseStorage {
  const ratio = usedBytes / capBytes;
  return {
    usedBytes,
    capBytes,
    state: ratio >= DATABASE_STORAGE_CRITICAL_RATIO ? "critical" : ratio >= DATABASE_STORAGE_WARNING_RATIO ? "warning" : "ok",
  };
}

/** The sizes saved once a day: UTC day number to bytes. */
export type DatabaseSizes = Record<string, string>;

const DAY_MS = 86_400_000;
/** A pace is a month's: the oldest size kept. */
const SIZES_KEPT_DAYS = 31;
/** Fewer days say nothing: a sale or a clean-up would set the date. */
const PACE_MIN_DAYS = 14;
/** Room for longer than this is no date worth naming. */
const FARTHEST_DAYS = 3_650;
/** Home warns when room ends within half a year: moving a store takes planning. */
const ROOM_WARNING_DAYS = 183;

const dayOf = (at: number) => Math.floor(at / DAY_MS);

/** The saved sizes with today's in, a month's at most. */
export function withTodaysSize(sizes: DatabaseSizes, usedBytes: number, now: number): DatabaseSizes {
  const today = dayOf(now);
  return Object.fromEntries([...Object.entries(sizes).filter(([day]) => Number(day) > today - SIZES_KEPT_DAYS && Number(day) < today), [String(today), String(usedBytes)]]);
}

export interface DatabaseRoom extends DatabaseStorage {
  /** The day the database is full at the last month's pace (ISO date); null when that is years away, or unknown yet. */
  roomUntil: string | null;
  /** Whether enough days were saved to know the pace. */
  paceKnown: boolean;
}

/** Until when there is room, from the sizes saved so far and the size now. */
export function databaseRoom(storage: DatabaseStorage, sizes: DatabaseSizes, now: number): DatabaseRoom {
  const today = dayOf(now);
  const first = Object.keys(sizes).map(Number).filter((day) => day > today - SIZES_KEPT_DAYS && day < today).sort((left, right) => left - right)[0];
  const days = first === undefined ? 0 : today - first;
  if (days < PACE_MIN_DAYS) return { ...storage, roomUntil: null, paceKnown: false };
  const perDay = (storage.usedBytes - Number(sizes[String(first)])) / days;
  const left = perDay > 0 ? Math.max(0, storage.capBytes - storage.usedBytes) / perDay : Infinity;
  return {
    ...storage,
    state: storage.state === "ok" && left < ROOM_WARNING_DAYS ? "warning" : storage.state,
    roomUntil: left < FARTHEST_DAYS ? new Date((today + Math.floor(left)) * DAY_MS).toISOString().slice(0, 10) : null,
    paceKnown: true,
  };
}

/** The size a D1 result reports (`meta.size_after`, the database after the statement), or null when it reports none. */
export function d1ResultStorage(result: { meta?: unknown } | null | undefined): DatabaseStorage | null {
  const size = result?.meta && typeof result.meta === "object" ? Reflect.get(result.meta, "size_after") : undefined;
  return typeof size === "number" && Number.isFinite(size) && size > 0 ? databaseStorage(size) : null;
}

/** The part of a D1 binding the size read needs (core stays provider-neutral). */
export interface SizeReportingBinding {
  prepare(sql: string): { run(): Promise<{ meta?: unknown }> };
}

/** One statement: D1 reports the database's size with every result. */
export async function readD1DatabaseStorage(binding: SizeReportingBinding): Promise<DatabaseStorage | null> {
  return d1ResultStorage(await binding.prepare("SELECT 1").run());
}
