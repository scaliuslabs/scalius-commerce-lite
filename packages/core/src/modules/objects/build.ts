// Indexes and totals a change of an object type adds, built over the records
// there were. The change says what is missing (`object_types.build_json`) in
// the write that changes the type; from then on every write of a record fills
// it, and this walks the older records by id, a page a call: the change does
// the first pages itself, so a small type is ready at once, and the
// maintenance drain the rest. Until the walk ends a read through a new index
// or total is refused (`object_index_building`), and the others go on.
//
// A page is written in the batch that moves the walk on and reads the next
// one, and only while the type is as it was read. A write that still saw the
// type before the change fills nothing new, and where writes run beside each
// other it may be read only after a page went past its record. So there the walk
// begins once every such write is over (`walkMayBegin`), and no order waits for a
// type of an app, nor an app's update for the orders. The same walk states the
// records again that such a write added as the type was (`STATE_SLOT`).
import { buildBatchGuard, holdRows, isBatchGuardError, isDatabaseError, safeBatch, type Database } from "@scalius/database/client";
import { registeredSnapshotWrites } from "@scalius/database/provider";
import { settledBefore } from "@scalius/database/settled-writes";
import { objectRecords, objectTypes } from "@scalius/database/schema";
import { OBJECT_INDEX_COLUMNS, OBJECT_UNIQUE_COLUMNS } from "@scalius/shared/plugins/app-storage";
import type { ObjectField } from "@scalius/shared/plugins/objects";
import { and, asc, eq, gt, isNotNull, sql, type SQL } from "drizzle-orm";
import { ObjectError } from "./errors";
import { restateRecords } from "./records";
import { buildPercent, fillSlots, objectTypeFlags, parseBuild, STATE_SLOT, type ObjectBuild, type ObjectSlots, type StoredObjectType } from "./slots";

/** Records one page holds; each is one database call. */
export const OBJECT_BUILD_PAGE = 90;
/** Bytes one page's statement binds: D1 takes 2 MB, which 90 long records would pass. One more record may follow (at most 64 KiB, quoted). */
const PAGE_TEXT_MAX = 1_000_000;
const MOVED = "object_build_moved";
type Column = (typeof OBJECT_INDEX_COLUMNS)[number] | (typeof OBJECT_UNIQUE_COLUMNS)[number] | "totalsJson";
const encoder = new TextEncoder();

/**
 * `build_json` after a change of a type's slots: what `added` lacks its records, beside what was still being built and
 * stands where it stood. A walk nothing joined goes on from where it is. A type without records needs none, but where
 * writes run beside each other the first one may be on its way, written as the type was: there it is walked all the same.
 */
export function buildJsonSql(db: Database, typeId: string, before: string | null, from: ObjectSlots, to: ObjectSlots, added: readonly string[], records: number): SQL<string | null> | string | null {
  const build = parseBuild(before);
  const kept = (build?.slots ?? []).filter((slot) => !added.includes(slot) && (slot === STATE_SLOT || (slot.startsWith("t:") ? to.t?.includes(slot.slice(2)) : to[slot as "k1"] === from[slot as "k1"] && to[slot as "k1"] !== undefined)));
  if (!added.length) return build && kept.length ? JSON.stringify({ ...build, slots: kept }) : null;
  const slots = [...kept, ...added];
  const walks = new Set(slots.map((slot) => slot.startsWith("u"))).size;
  const walk = JSON.stringify({ slots, after: "", done: 0, total: records * walks } satisfies ObjectBuild);
  return registeredSnapshotWrites(db) ? walk : sql<string | null>`CASE WHEN EXISTS (SELECT 1 FROM ${objectRecords} WHERE ${objectRecords.typeId} = ${typeId}) THEN ${walk} ELSE NULL END`;
}

/**
 * Refuses a change no walk could finish, before anything is written: records that share a value now to be
 * unique, or hold a text too long to index. One read of the type's records, only when something is new.
 */
export async function assertBuildable(db: Database, typeId: string, fields: readonly ObjectField[], slots: ObjectSlots, added: readonly string[]): Promise<void> {
  const value = (field: string) => sql.raw(`CAST(json_extract("object_records"."data_json", '$.${field}') AS TEXT)`);
  const refused = (condition: SQL | undefined, group?: SQL) => {
    const rows = db.select({ id: sql<string>`min(${objectRecords.id})` }).from(objectRecords).where(and(eq(objectRecords.typeId, typeId), condition));
    return group ? rows.groupBy(group).having(sql`count(*) > 1`).limit(1).get() : rows.get();
  };
  for (const column of OBJECT_UNIQUE_COLUMNS) {
    if (!added.includes(column)) continue;
    const keys = slots[column]!.split("+");
    const found = await refused(and(...keys.map((key) => sql`${value(key)} IS NOT NULL`)), sql.join(keys.map(value), sql`, `));
    if (found) throw new ObjectError("object_unique_violation", `Existing records share a value required to be unique (${keys.join(" + ")}), record ${found.id} among them.`, { fields: keys });
  }
  const indexed = added.flatMap((slot) => (slot.startsWith("t:") ? slot.slice(2).split(":")[0]! : slots[slot as "k1"]!).split("+"));
  const texts = [...new Set(indexed)].filter((key) => /_text$|^url$/.test(fields.find((field) => field.key === key)?.type ?? ""));
  if (!texts.length) return;
  // Bytes, as the encoding counts them: 100 letters of Bangla are 300.
  const found = await refused(sql`(${sql.join(texts.map((key) => sql`octet_length(${value(key)}) > 256`), sql` OR `)})`);
  if (found?.id) throw new ObjectError("object_invalid_index_value", `Record ${found.id} holds more than 256 bytes in a field to be indexed (${texts.join(", ")}).`);
}

export const objectBuildDueProbes = (db: Database) => [db.select({ id: objectTypes.id }).from(objectTypes).where(isNotNull(objectTypes.buildJson)).limit(1)];

type BuildingType = StoredObjectType & { id: string; revision: number; buildJson: string | null };
interface Room {
  /** Pages left, one database call each; a page of a unique set asks once more for each set. */
  pages: number;
  /** Rows of the database left to write (an estimate: `rowWrites`). */
  writes: number;
  /** Wait here, a second or two, for the writes that may have seen the type before its change; else the next run goes on. */
  waits?: boolean;
  /** The day it is for whoever tells the app how far a walk is and what stops it. Left out, the caller tells nobody, and the next run that does says it. */
  day?: string;
}
/** Rows one filled record writes: itself, an entry for each index or total, and one it leaves or starts. */
const rowWrites = (slots: number) => 2 + slots;

export interface ObjectBuildResult {
  records: number;
  rowsWritten: number;
  /** What stops a walk until a record changes, told once. */
  blocked: Array<{ typeId: string; message: string }>;
  /** How far each walk is, once a day while it lasts, and once more when it ends. */
  progress: Array<{ typeId: string; percent: number }>;
  more: boolean;
}

/** Walks on through the types that lack something, one of them when `typeId` says so. */
export async function buildObjectTypes(db: Database, room: Room, typeId?: string): Promise<ObjectBuildResult> {
  const result: ObjectBuildResult = { records: 0, rowsWritten: 0, blocked: [], progress: [], more: false };
  const left = { ...room };
  let failure: unknown;
  const types = await db.select({
    id: objectTypes.id, revision: objectTypes.revision, fieldsJson: objectTypes.fieldsJson, slotsJson: objectTypes.slotsJson, buildJson: objectTypes.buildJson, ...objectTypeFlags,
  }).from(objectTypes).where(and(isNotNull(objectTypes.buildJson), typeId === undefined ? undefined : eq(objectTypes.id, typeId))).orderBy(asc(objectTypes.id)).all();
  for (const type of types) {
    try {
      if (!(await buildType(db, type, left, result))) result.more = true;
    } catch (error) {
      // The type changed, or another run is on it: that one goes on.
      if (isBatchGuardError(error, MOVED)) continue;
      // One type's failure stops no other's walk; it is told once every type had its turn.
      failure ??= error;
      result.more = true;
    }
  }
  if (failure !== undefined && result.records === 0) throw failure;
  if (failure !== undefined) console.warn(`[objects] an index is built later (${failure instanceof Error ? failure.name : "error"})`);
  return result;
}

const WALK_WAITS = 12;
const WALK_WAIT_MS = 250;

/**
 * Whether every write that could have read the type before its last change is over. The walk notes when it first saw
 * the change (`seen`: the change was saved by then, so no later write reads the type before it) and goes on once all
 * that ran then ended (settled-writes.ts). A database that runs its writes one at a time has none.
 */
async function walkMayBegin(db: Database, type: BuildingType, build: ObjectBuild, waits: boolean): Promise<ObjectBuild | null> {
  if (build.settled || !registeredSnapshotWrites(db)) return build;
  let noted = build;
  if (noted.seen === undefined) {
    const [row] = await db.select({ now: sql<number>`unixepoch()` }).from(sql`(SELECT 1) AS clock`).all();
    noted = { ...build, seen: Number(row!.now) };
    const saved = await db.update(objectTypes).set({ buildJson: JSON.stringify(noted) })
      .where(and(eq(objectTypes.id, type.id), eq(objectTypes.revision, type.revision), eq(objectTypes.buildJson, type.buildJson!))).returning({ id: objectTypes.id });
    if (!saved.length) return null;
  }
  for (let look = 0; ; look += 1) {
    const before = await settledBefore(db, "begun");
    const [row] = await db.select({ over: sql<number>`CASE WHEN ${before} > ${noted.seen} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1) AS clock`).all();
    if (Number(row!.over) === 1) return { ...noted, settled: true };
    if (!waits || look >= WALK_WAITS) return null;
    await new Promise((resolve) => setTimeout(resolve, WALK_WAIT_MS));
  }
}

type PageRow = Record<Column, string | null> & { id: string; dataJson: string };
/** The place in a page a walk cannot pass, and why. */
interface Stop { at: number; message: string }
type Fill = { id: string; data: string } & Partial<Record<Column, string | null>>;

/** Whether the walk of one type ended (or stands still at a record). */
async function buildType(db: Database, type: BuildingType, room: Room, result: ObjectBuildResult): Promise<boolean> {
  const held = JSON.parse(type.slotsJson) as ObjectSlots;
  const begun = await walkMayBegin(db, type, parseBuild(type.buildJson)!, room.waits ?? false);
  if (!begun) return false;
  // As it is stored: the page that goes on from here says that it may.
  let text = begun.settled && !parseBuild(type.buildJson)!.settled ? JSON.stringify({ ...begun, settled: undefined }) : type.buildJson!;
  let build = begun;
  if (build.slots.includes(STATE_SLOT)) {
    // One statement for them all: nothing but a record written beside the type's change says anything else than its type.
    const slots = build.slots.filter((slot) => slot !== STATE_SLOT);
    const next = slots.length > 0 ? JSON.stringify({ ...build, slots } satisfies ObjectBuild) : null;
    const at = and(eq(objectTypes.id, type.id), eq(objectTypes.revision, type.revision), eq(objectTypes.buildJson, text));
    room.pages -= 1;
    await safeBatch(db, [
      ...holdRows(db, objectTypes, type.id),
      buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${objectTypes} WHERE ${at})`, MOVED),
      db.update(objectTypes).set({ buildJson: next }).where(at),
      restateRecords(db, type.id, type),
    ] as never);
    if (next === null) return true;
    [text, build] = [next, { ...build, slots }];
  }
  let page: PageRow[] | null = null;
  while (room.pages > 0) {
    // Unique sets last, in a walk of their own: a shared value holds up nothing else.
    const uniques = build.slots.filter((slot) => slot.startsWith("u"));
    const slots = uniques.length < build.slots.length ? build.slots.filter((slot) => !uniques.includes(slot)) : uniques;
    const columns = [...new Set(slots.map((slot) => (slot.startsWith("t:") ? "totalsJson" : slot) as Column))];
    if (room.writes < OBJECT_BUILD_PAGE * rowWrites(slots.length)) return false;
    // The first call only claims the walk, and reads its page in the same transaction.
    let next: ObjectBuild | null = build;
    let fills: Fill[] = [];
    let stands = false;
    if (!page && room.day && build.told !== room.day) {
      next = { ...build, told: room.day };
      result.progress.push({ typeId: type.id, percent: buildPercent(build) });
    }
    if (page) {
      const { blocked: _passed, ...at } = build;
      const past = (records: number) => ({ ...at, done: (build.done ?? 0) + records });
      const planned = planPage(type, columns, page);
      fills = planned.fills;
      const shared: Stop | undefined = slots === uniques ? await sharedValue(db, type.id, held, columns, page, fills, room) : undefined;
      const stop: Stop | undefined = shared ?? planned.stop;
      if (stop) {
        const before: PageRow[] = page.slice(0, stop.at);
        fills = fills.filter((fill) => before.some((row) => row.id === fill.id));
        next = { ...past(before.length), after: before.at(-1)?.id ?? build.after, ...(room.day || stop.message === build.blocked ? { blocked: stop.message } : {}) };
        stands = true;
        if (stop.message !== build.blocked) result.blocked.push({ typeId: type.id, message: stop.message });
      } else if (planned.end < page.length || page.length === OBJECT_BUILD_PAGE) next = { ...past(planned.end), after: page[planned.end - 1]!.id };
      else next = slots !== uniques && uniques.length ? { ...past(page.length), slots: uniques, after: "" } : null;
    }
    const nextText: string | null = next && JSON.stringify(next);
    const at = and(eq(objectTypes.id, type.id), eq(objectTypes.revision, type.revision), eq(objectTypes.buildJson, text));
    room.pages -= 1;
    const batch: unknown[] = [
      ...holdRows(db, objectTypes, type.id),
      buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${objectTypes} WHERE ${at})`, MOVED),
      db.update(objectTypes).set({ buildJson: nextText }).where(at),
      ...(fills.length ? [fillStatement(db, type.id, columns, fills)] : []),
      ...(next && !stands ? [db.select({
        id: objectRecords.id, dataJson: objectRecords.dataJson, k1: objectRecords.k1, k2: objectRecords.k2, k3: objectRecords.k3,
        k4: objectRecords.k4, u1: objectRecords.u1, u2: objectRecords.u2, totalsJson: objectRecords.totalsJson,
      }).from(objectRecords).where(and(eq(objectRecords.typeId, type.id), gt(objectRecords.id, next.after))).orderBy(asc(objectRecords.id)).limit(OBJECT_BUILD_PAGE)] : []),
    ];
    let results: unknown[];
    try {
      results = await safeBatch(db, batch as never) as unknown[];
    } catch (error) {
      // A record written since the look took one of the values: look again.
      if (isDatabaseError(error, "unique")) continue;
      throw error;
    }
    result.records += fills.length;
    result.rowsWritten += fills.length * rowWrites(slots.length);
    room.writes -= fills.length * rowWrites(slots.length);
    if (!next && build.told) result.progress.push({ typeId: type.id, percent: 100 });
    if (!next || stands) return true;
    [text, build, page] = [nextText!, next, results.at(-1) as PageRow[]];
  }
  return false;
}

/** The columns each record of the page lacks, up to one the type cannot take, or to as much as a statement holds. */
function planPage(type: BuildingType, columns: readonly Column[], page: readonly PageRow[]): { fills: Fill[]; end: number; stop?: Stop } {
  const fills: Fill[] = [];
  let text = 0;
  for (const [at, row] of page.entries()) {
    let values: Record<string, string | null>;
    try {
      values = fillSlots(type, JSON.parse(row.dataJson) as Record<string, unknown>).columns;
    } catch (error) {
      if (error instanceof ObjectError) return { fills, end: at, stop: { at, message: `Record ${row.id}: ${error.message}` } };
      throw error;
    }
    if (!columns.some((column) => values[column] !== row[column])) continue;
    fills.push({ id: row.id, data: row.dataJson, ...Object.fromEntries(columns.map((column) => [column, values[column] ?? null])) });
    // The text is quoted once more inside the parameter: its quotes and backslashes count twice.
    text += encoder.encode(JSON.stringify([row.dataJson, ...columns.map((column) => values[column])])).byteLength;
    if (text > PAGE_TEXT_MAX) return { fills, end: at + 1 };
  }
  return { fills, end: page.length };
}

/** The first record to fill whose unique value another record holds, in the page or outside it. */
async function sharedValue(db: Database, typeId: string, held: ObjectSlots, columns: readonly Column[], page: readonly PageRow[], fills: readonly Fill[], room: Room): Promise<Stop | undefined> {
  const holders = new Map<string, string>();
  for (const column of columns as Array<"u1" | "u2">) {
    const values = fills.flatMap((fill) => fill[column] ?? []);
    if (!values.length) continue;
    room.pages -= 1;
    const taken = await db.select({ id: objectRecords.id, value: objectRecords[column] }).from(objectRecords)
      .where(and(eq(objectRecords.typeId, typeId), sql`${objectRecords[column]} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(values)}))`)).all();
    for (const { id, value } of taken) holders.set(`${column}:${value}`, id);
  }
  for (const fill of fills) for (const column of columns as Array<"u1" | "u2">) {
    const value = fill[column];
    if (!value) continue;
    const holder = holders.get(`${column}:${value}`);
    if (holder !== undefined && holder !== fill.id) {
      return { at: page.findIndex((row) => row.id === fill.id), message: `Records ${holder} and ${fill.id} share their ${held[column]!.split("+").join(" + ")}, which the type says no two do. Change one, and the store builds the rest.` };
    }
    holders.set(`${column}:${value}`, fill.id);
  }
  return undefined;
}

/**
 * One statement for a page, each record only while it holds what was read: a later write filled it itself. A
 * revision would not tell, since a record deleted and written anew starts at 1 again.
 */
function fillStatement(db: Database, typeId: string, columns: readonly Column[], fills: readonly Fill[]) {
  const value = (key: string) => sql.raw(`CAST(json_extract(fill.value, '$.${key}') AS TEXT) AS fill_${key.toLowerCase()}`);
  const from = (column: Column) => (columns.includes(column) ? sql.raw(`filled.fill_${column.toLowerCase()}`) : undefined);
  return db.update(objectRecords)
    .set({ k1: from("k1"), k2: from("k2"), k3: from("k3"), k4: from("k4"), u1: from("u1"), u2: from("u2"), totalsJson: from("totalsJson") })
    // The type rides in each row, so that the database looks each record up by its key, and never reads the type's records for each row.
    .from(sql`(SELECT ${sql.join([value("type"), value("id"), value("data"), ...columns.map((column) => value(column))], sql`, `)} FROM json_each(${JSON.stringify(fills.map((fill) => ({ type: typeId, ...fill })))}) AS fill) AS filled`)
    .where(sql`${objectRecords.typeId} = filled.fill_type AND ${objectRecords.id} = filled.fill_id AND ${objectRecords.dataJson} = filled.fill_data`);
}
