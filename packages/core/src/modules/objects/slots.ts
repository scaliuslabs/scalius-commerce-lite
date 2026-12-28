// Where a type keeps its indexes and totals. `object_types.slots_json` names,
// for each index column of `object_records`, the index it holds by its fields
// (`{"k1":"account+day","u1":"ref","t":["day:amount"]}`), and the totals by
// what they add up. An index is known by its fields, never by its place: one
// that moves in the declaration keeps its column, one an update drops keeps it
// until another needs it, so an undone update finds it, and an index an update
// needs is built beside the ones that serve (types.ts).
//
// A write fills what the stored type names, whichever version of the app
// writes, and commits only while the type still says so. It starts from what
// this process last saw of the type; when that is old the guard refuses the
// batch, and the write reads the type and runs again.
import { databaseVersion, type Database } from "@scalius/database/client";
import { objectTypes } from "@scalius/database/schema";
import { OBJECT_INDEX_COLUMNS, OBJECT_UNIQUE_COLUMNS, objectIndexId, objectTotalId } from "@scalius/shared/plugins/app-storage";
import { objectRecordStatuses } from "@scalius/shared/plugins/object-status";
import type { ObjectField, ObjectStatus, ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import { eq, sql, type SQL } from "drizzle-orm";
import { storeCurrencyCodeSql } from "../settings";
import { ObjectError } from "./errors";
import { recordIndexColumns, recordTotals } from "./index-encoding";

/** What a type's records are found and added up by, as an app declares it. */
export type ObjectShape = Pick<ObjectTypeDeclaration, "indexes" | "unique" | "totals">;
export type IndexColumn = (typeof OBJECT_INDEX_COLUMNS)[number];
export type UniqueColumn = (typeof OBJECT_UNIQUE_COLUMNS)[number];
export type SlotColumn = IndexColumn | UniqueColumn;
/** `f`: fields an index built early for a release needs and the installed version does not have (`growSlots`). */
export type ObjectSlots = Partial<Record<SlotColumn, string>> & { t?: string[]; f?: FieldType[] };
type FieldType = Pick<ObjectField, "key" | "type">;
type Fields = Pick<ObjectTypeDeclaration, "fields">;
export const SLOT_COLUMNS: readonly SlotColumn[] = [...OBJECT_INDEX_COLUMNS, ...OBJECT_UNIQUE_COLUMNS];
/** A total's name among a build's slots, beside the columns'. */
export const totalSlot = (id: string) => `t:${id}`;
/** The records' own state (published, telling events, handles) among them: those added while the type changed it still say the old one. */
export const STATE_SLOT = "state";

const totalIds = (shape: Pick<ObjectShape, "totals">) => [...new Set(Object.values(shape.totals ?? {}).map(objectTotalId))];
/** Text with its keys in one order, so that equal slots are equal text. */
export const slotsText = (slots: ObjectSlots): string => JSON.stringify(Object.fromEntries([
  ...SLOT_COLUMNS.flatMap((column) => slots[column] === undefined ? [] : [[column, slots[column]]]), ...(slots.t?.length ? [["t", slots.t]] : []), ...(slots.f?.length ? [["f", slots.f]] : []),
]));
/** Whether the fields of an index or total are of one type before and after: a decimal is ordered as one only where its type is known. */
const keepsFields = (before: readonly FieldType[], after: readonly FieldType[]) => {
  const typeOf = (fields: readonly FieldType[], key: string) => fields.find((field) => field.key === key)?.type;
  return (id: string) => id.split(/[+:]/).every((key) => !key || (typeOf(after, key) !== undefined && typeOf(before, key) === typeOf(after, key)));
};
/** The slots of a type that never changed: each in the place its declaration gives it. */
export const declaredSlots = (shape: ObjectShape): ObjectSlots => ({
  ...Object.fromEntries([...shape.indexes.map((entry, at) => [OBJECT_INDEX_COLUMNS[at], objectIndexId(entry)]), ...shape.unique.map((entry, at) => [OBJECT_UNIQUE_COLUMNS[at], objectIndexId(entry)])]),
  t: totalIds(shape),
});

/**
 * The slots of a type that changes from the shape `from` to `to`. What `to` names keeps its column or takes a free one;
 * what only `from` names stays filled where no other needs the column, and what `keep` names goes last: with
 * `listIndexConflict` asked first, never. `added` lacks its records, `freed` unique columns no longer mean what they hold.
 */
export function moveSlots(slots: ObjectSlots, from: Fields & ObjectShape, to: Fields & ObjectShape, keep: ReadonlySet<string> = new Set()): { slots: ObjectSlots; added: string[]; freed: UniqueColumn[] } {
  const next: ObjectSlots = {};
  const added: string[] = [];
  const known: FieldType[] = [...from.fields, ...(slots.f ?? []).filter(({ key }) => !from.fields.some((field) => field.key === key))];
  const same = keepsFields(known, to.fields);
  // A field `to` drops is still in the records: an index to keep goes on by the type it had.
  const gone = known.filter(({ key }) => !to.fields.some((field) => field.key === key));
  const stays = (id: string) => same(id) || (keep.has(id) && keepsFields(known, [...to.fields, ...gone])(id));
  const place = <C extends SlotColumn>(columns: readonly C[], wanted: readonly string[], spare: ReadonlySet<string>) => {
    const missing = wanted.filter((id) => !columns.some((column) => slots[column] === id && same(id) && (next[column] = id)));
    for (const column of columns) if (next[column] === undefined && slots[column] !== undefined && spare.has(slots[column]!) && stays(slots[column]!)) next[column] = slots[column];
    for (const id of missing) {
      const free = columns.filter((each) => !wanted.includes(next[each]!));
      const column = free.find((each) => next[each] === undefined) ?? free.find((each) => !keep.has(next[each]!)) ?? free[0]!;
      next[column] = id;
      added.push(column);
    }
  };
  place(OBJECT_INDEX_COLUMNS, to.indexes.map(objectIndexId), new Set([...from.indexes.map(objectIndexId), ...keep]));
  place(OBJECT_UNIQUE_COLUMNS, to.unique.map(objectIndexId), new Set());
  const held = OBJECT_INDEX_COLUMNS.flatMap((column) => next[column]?.split("+") ?? []);
  const typed = gone.filter(({ key }) => held.includes(key)).map(({ key, type }) => ({ key, type }));
  if (typed.length) next.f = typed;
  const wanted = totalIds(to);
  // A type without totals keeps none: one a checkout writes may have none (manifest.ts).
  const totals = wanted.length ? [...new Set([...wanted, ...totalIds(from).filter((id) => slots.t?.includes(id) && same(id))])] : [];
  if (totals.length) next.t = totals;
  added.push(...totals.filter((id) => !slots.t?.includes(id) || !same(id)).map(totalSlot));
  return { slots: next, added, freed: OBJECT_UNIQUE_COLUMNS.filter((column) => slots[column] !== undefined && (slots[column] !== next[column] || added.includes(column))) };
}

/** What of a release's `needed` indexes no column holds as the release's fields have it. */
export const missingIndexes = (state: StoredObjectType & Pick<ObjectTypeState, "buildJson">, release: Fields, needed: readonly string[]): string[] => {
  const same = keepsFields([...JSON.parse(state.fieldsJson) as ObjectField[], ...(JSON.parse(state.slotsJson) as ObjectSlots).f ?? []], release.fields);
  return needed.filter((id) => !same(id) || !slotsOfIndex(state, id).length);
};

/** The slots with those of a release's `needed` indexes that are `missing` beside those the type declares now, or null where no column is left. */
export function growSlots(slots: ObjectSlots, declared: Fields & Pick<ObjectShape, "indexes">, release: Fields, needed: readonly string[], missing: readonly string[]): { slots: ObjectSlots; added: string[] } | null {
  const same = keepsFields([...declared.fields, ...slots.f ?? []], release.fields);
  const next = { ...slots };
  const added: string[] = [];
  const own = new Set(declared.indexes.map(objectIndexId));
  const kept = new Set([...own, ...needed]);
  for (const id of missing) {
    const held = OBJECT_INDEX_COLUMNS.find((column) => next[column] === id);
    if (held && same(id)) continue;
    // One the running version reads keeps its column; the two versions cannot mean one field differently.
    const column = held ? (own.has(id) ? undefined : held) : OBJECT_INDEX_COLUMNS.find((each) => next[each] === undefined) ?? OBJECT_INDEX_COLUMNS.find((each) => !kept.has(next[each]!));
    if (!column) return null;
    next[column] = id;
    added.push(column);
  }
  const brought = release.fields.filter(({ key }) => !declared.fields.some((field) => field.key === key) && needed.some((id) => id.split("+").includes(key)));
  return { slots: { ...next, f: brought.map(({ key, type }) => ({ key, type })) }, added };
}

/**
 * What a change of the type still fills (build.ts): `slots` names columns and totals (`totalSlot`),
 * `done` of `total` the records walked past, `blocked` what the walk stands still at, `told` the day the app's log last said so.
 */
/** `seen`: when the walk first saw what is missing (seconds; `walkMayBegin`, build.ts), and `settled` once it may go. */
export interface ObjectBuild { slots: string[]; after: string; done?: number; total?: number; blocked?: string; told?: string; seen?: number; settled?: true }
export const parseBuild = (text: string | null): ObjectBuild | null => (text ? JSON.parse(text) as ObjectBuild : null);
/** How much is built, whole percent: never 100 while something is missing. */
export const buildPercent = ({ done = 0, total = 0 }: ObjectBuild): number => (total > 0 ? Math.min(99, Math.floor((done * 100) / total)) : 0);

/** What a type gives each of its records: publication, events and handles. */
export const objectTypeFlags = { storefront: objectTypes.storefront, events: objectTypes.events, handleEnabled: objectTypes.handleEnabled };
/** The type's row as reads and writes need it; the store's currency beside it for a total, whose sums may have no record to tell. */
export const objectTypeState = (db: Database, typeId: string, currency = false) => db.select({
  id: objectTypes.id, fieldsJson: objectTypes.fieldsJson, slotsJson: objectTypes.slotsJson, buildJson: objectTypes.buildJson,
  indexesJson: objectTypes.indexesJson, uniqueJson: objectTypes.uniqueJson, totalsJson: objectTypes.totalsJson, ...objectTypeFlags,
  currencyCode: currency ? storeCurrencyCodeSql() : sql<string | null>`NULL`,
}).from(objectTypes).where(eq(objectTypes.id, typeId));
export type ObjectTypeState = Awaited<ReturnType<typeof objectTypeState>>[number];

export function indexBuilding(state: Pick<ObjectTypeState, "buildJson">, about = "This index or total is new."): ObjectError {
  const build = parseBuild(state.buildJson);
  const percent = build ? buildPercent(build) : 0;
  return new ObjectError("object_index_building", `${about} The store is still building it over the records there were: ${percent}% is done. ${build?.blocked ?? "Try again later."}`, { percent });
}

/** The columns an index can be read through now: a unique set, asked by all its fields, through either kind (`slotSql`). */
export const slotsOfIndex = ({ slotsJson, buildJson }: Pick<ObjectTypeState, "slotsJson" | "buildJson">, id: string, unique = false): SlotColumn[] => {
  const slots = JSON.parse(slotsJson) as ObjectSlots;
  const building = parseBuild(buildJson)?.slots ?? [];
  return (unique ? SLOT_COLUMNS : OBJECT_INDEX_COLUMNS).filter((column) => slots[column] === id && !building.includes(column));
};

/**
 * The column that holds an index for every record now, asked in the statement that reads through it; null while it is
 * built, or without the type. A unique set leaves out records that lack a value, so only an exact lookup of one takes its column.
 */
export const slotSql = (typeId: string, index: string, unique: boolean): SQL => sql`(SELECT held_slot.key FROM object_types AS held_type CROSS JOIN json_each(held_type.slots_json) AS held_slot
  WHERE held_type.id = ${typeId} AND CAST(held_slot.value AS TEXT) = ${index} ${unique ? sql`` : sql`AND substr(held_slot.key, 1, 1) = 'k'`}
    AND instr(COALESCE(held_type.build_json, ''), '"' || held_slot.key || '"') = 0 ORDER BY held_slot.key DESC LIMIT 1)`;

// ── What a record fills ──────────────────────────────────────────────────

/** A type as a write found it. */
export interface StoredObjectType extends ObjectTypeFlags { fieldsJson: string; slotsJson: string; buildJson?: string | null }
export interface ObjectTypeFlags { storefront: boolean; events: boolean; handleEnabled: boolean }
/**
 * A record's state under the stored type, whichever version of the app writes: a status the type does not take (the
 * version before it went on the storefront knows only `active`) is the type's first.
 */
export function stateUnder({ storefront, events }: ObjectTypeFlags, status?: ObjectStatus): { status: ObjectStatus; pub: boolean; ev: boolean } {
  const statuses = objectRecordStatuses(storefront);
  const taken = status !== undefined && statuses.includes(status) ? status : statuses[0]!;
  return { status: taken, pub: taken === "published", ev: events };
}
type Columns = Record<SlotColumn | "totalsJson", string | null>;

const totalOf = (id: string) => {
  const [by = "", sum = ""] = id.split(":");
  return { by: by.split("+"), ...(sum ? { sum: sum.split("+") } : {}) };
};

/**
 * What a record's data fills under the stored type. A value one of the `own` indexes (the writer's, the installed
 * version's) cannot take is refused; one a release not yet installed asked for leaves that slot `unfilled`, and never
 * stands in the running version's way.
 */
export function fillSlots(type: StoredObjectType, data: Record<string, unknown>, own?: ReadonlySet<string>): { columns: Columns; unfilled: string[] } {
  const slots = JSON.parse(type.slotsJson) as ObjectSlots;
  const fields = [...JSON.parse(type.fieldsJson), ...slots.f ?? []] as ObjectField[];
  const columns: Columns = { k1: null, k2: null, k3: null, k4: null, u1: null, u2: null, totalsJson: null };
  const unfilled: string[] = [];
  const fill = (slot: string, id: string, work: () => void) => {
    try { work(); } catch (error) {
      if (!(error instanceof ObjectError) || !own || own.has(id)) throw error;
      unfilled.push(slot);
    }
  };
  for (const column of SLOT_COLUMNS) {
    const id = slots[column];
    if (id === undefined) continue;
    const entry = [id.split("+")];
    fill(column, id, () => {
      columns[column] = column.startsWith("k") ? recordIndexColumns({ fields, indexes: entry, unique: [] }, data).k1! : recordIndexColumns({ fields, indexes: [], unique: entry }, data).u1!;
    });
  }
  const totals = (slots.t ?? []).flatMap((id) => {
    let added: ReturnType<typeof recordTotals> = null;
    fill(totalSlot(id), id, () => { added = recordTotals({ fields, totals: { total: totalOf(id) } }, data); });
    return added ?? [];
  });
  if (slots.t?.length) columns.totalsJson = JSON.stringify(totals);
  return { columns, unfilled };
}
/** What a version of the app itself declares, and so must fill. */
export const ownSlots = (shape: ObjectShape): Set<string> => new Set([...shape.indexes, ...shape.unique].map(objectIndexId).concat(totalIds(shape)));
/** What the version that is installed declares: a late run of the one before is refused what would leave a hole in it. */
export const installedSlots = (state: ObjectTypeState): Set<string> => ownSlots({ indexes: JSON.parse(state.indexesJson), unique: JSON.parse(state.uniqueJson), ...(state.totalsJson ? { totals: JSON.parse(state.totalsJson) } : {}) });

/**
 * What this process last saw of a type, under the Worker version as every cache is: a first guess that saves a read.
 * The write's guard proves it or refuses it, and a value it cannot take is asked of the type as it stands.
 */
const seen = new Map<string, StoredObjectType>();
const SEEN_MAX = 500;
const seenKey = (db: Database, typeId: string): string | null => {
  const version = databaseVersion(db);
  return version && `${version} ${typeId}`;
};
export function sawObjectType<T extends StoredObjectType>(db: Database, typeId: string, type: T): T {
  const key = seenKey(db, typeId);
  if (!key) return type;
  if (seen.size >= SEEN_MAX) seen.clear();
  seen.set(key, { fieldsJson: type.fieldsJson, slotsJson: type.slotsJson, storefront: type.storefront, events: type.events, handleEnabled: type.handleEnabled });
  return type;
}
type DeclaredType = Pick<ObjectTypeDeclaration, "fields" | "storefront" | "events" | "handle"> & ObjectShape;
export const declaredObjectType = (declaration: DeclaredType): StoredObjectType => ({
  fieldsJson: JSON.stringify(declaration.fields), slotsJson: slotsText(declaredSlots(declaration)), storefront: declaration.storefront, events: declaration.events, handleEnabled: declaration.handle,
});
export const guessObjectType = (db: Database, typeId: string, declaration: DeclaredType): StoredObjectType =>
  seen.get(seenKey(db, typeId) ?? "") ?? declaredObjectType(declaration);

const flag = (value: boolean) => sql.raw(value ? "1" : "0");
/** Whether the stored type is still what the write filled its columns and its state for; with `buildJson`, also what it still builds. */
export const isStoredType = (typeId: string, { fieldsJson, slotsJson, buildJson, storefront, events, handleEnabled }: StoredObjectType): SQL =>
  sql`EXISTS (SELECT 1 FROM ${objectTypes} WHERE ${objectTypes.id} = ${typeId} AND ${objectTypes.slotsJson} = ${slotsJson} AND ${objectTypes.fieldsJson} = ${fieldsJson}
    AND ${objectTypes.storefront} = ${flag(storefront)} AND ${objectTypes.events} = ${flag(events)} AND ${objectTypes.handleEnabled} = ${flag(handleEnabled)}${buildJson === undefined ? sql`` : sql` AND COALESCE(${objectTypes.buildJson}, '') = ${buildJson ?? ""}`})`;

/** A record left a slot unfilled: the slot is built again, from the first record on, and stands still where a value does not fit. */
export const reopenSlots = (db: Database, typeId: string, buildJson: string | null, unfilled: readonly string[]) => {
  const build = parseBuild(buildJson);
  return db.update(objectTypes).set({ buildJson: JSON.stringify({ ...build, slots: [...new Set([...build?.slots ?? [], ...unfilled])], after: "", done: 0 } satisfies ObjectBuild) }).where(eq(objectTypes.id, typeId));
};
