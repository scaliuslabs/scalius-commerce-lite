// Typed app and merchant Objects (`ctx.objects.<type>`): JSON records in
// `object_records`, queried only through the object's declared indexes so
// every read is an index range (no table scans, predictable cost on every
// provider). A declared index fills one generic column with the encoded tuple
// of its fields; a declared unique index fills one `u` column backed by a
// partial unique index.
//
// Every record carries a `revision` that each write advances. A write may be
// conditional on it (`expectedRevision`: the revision read, or null for "must
// not exist"), and several writes across objects commit all-or-nothing in
// one provider batch whose guards check every condition first
// (`writeObjectRecords`). The SDK builds `update` and `increment` as
// read-check-write loops over this compare-and-set, in the plugin's own
// runtime, so both loaders behave the same.
//
// A write fills the columns the stored type names (its indexes, unique sets
// and totals), and commits only while the type still names them: a run of the
// version before an update never leaves a record out of an index or a total.
// A read holds only through an index the type has and has built (build.ts).

import type { Database } from "@scalius/database/client";
import { batchGuardedInteger, buildBatchGuard, holdRow, holdRows, isBatchGuardError, isDatabaseError, safeBatch } from "@scalius/database/client";
import { objectRecords, objectTypes } from "@scalius/database/schema";
import { and, asc, desc, eq, gt, isNotNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { AppObjectCommit } from "@scalius/shared/checkout-app-facts";
import { ObjectError } from "./errors";
import { objectTypeId, prepareObjectData, objectDataWire, OBJECT_HANDLE_PATTERN, type ObjectTypeDeclaration, type ObjectStatus, type ObjectField } from "@scalius/shared/plugins/objects";
import { objectRecordStatuses } from "@scalius/shared/plugins/object-status";
import type { CustomFieldCodecContext } from "@scalius/shared/custom-fields";
import { readStoreCurrency } from "../markets";
import { storeCurrencyCodeSql, storeCurrencyFromCode, storeDecimalPlacesFromCode } from "../settings";
import { OBJECT_BATCH_MAX_OPS, OBJECT_INDEX_COLUMNS, type ObjectQueryPlan, type ObjectWhere } from "@scalius/shared/plugins/app-storage";
import { decodeCursor, encodeCursor, planQuery, requireRecord, requireRecordId, storedWhere } from "./index-encoding";
import {
  declaredObjectType, fillSlots, guessObjectType, indexBuilding, installedSlots, isStoredType, objectTypeState, ownSlots, parseBuild, reopenSlots, sawObjectType, SLOT_COLUMNS, slotSql, totalSlot,
  stateUnder, type ObjectSlots, type ObjectTypeFlags, type ObjectTypeState, type SlotColumn, type StoredObjectType,
} from "./slots";

/** Filters by field, as the caller gave them (`storedWhere`). */
export type { ObjectWhere };

export interface ObjectQueryInput {
  where?: ObjectWhere;
  orderBy?: { field: string; direction?: "asc" | "desc" };
  limit?: number;
  cursor?: string | null;
  status?: ObjectStatus;
}

export interface ObjectQueryResult {
  records: Array<{ id: string; data: Record<string, unknown>; revision: number; handle: string | null; status: ObjectStatus }>;
  nextCursor: string | null;
}

export const OBJECT_DEFAULT_LIMIT = 50;
export const OBJECT_MAX_LIMIT = 100;

/** Reads a type's totals row beside its kept sums: built, or refused. */
export async function readTotal<T>(db: Database, typeId: string, id: string, statement: PromiseLike<T[]>): Promise<{ rows: T[]; state: ObjectTypeState | undefined }> {
  const [states, rows] = await safeBatch(db, [objectTypeState(db, typeId, true), statement as unknown as BatchItem<"sqlite">]);
  const [state] = states as ObjectTypeState[];
  if (state && (!(JSON.parse(state.slotsJson) as ObjectSlots).t?.includes(id) || parseBuild(state.buildJson)?.slots.includes(totalSlot(id)))) throw indexBuilding(state);
  return { rows: rows as T[], state };
}

/** Other writes were in the way until the adapter gave up (adapter retries: `retryTursoConflicts`): nothing was written. */
const crowded = () => new ObjectError("object_conflict", "Other writes of these records were in the way, and nothing was written: try again.");

function uniqueViolation(error: unknown, type: StoredObjectType): ObjectError | null {
  for (let current: unknown = error, hops = 0; current && hops < 5; hops += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const match = /object_records[._](u[12])/i.exec(message);
    if (/object_records[._]handle|object_records\.type_id, object_records\.handle/i.test(message)) return new ObjectError("object_unique_violation", "Another record has this handle.");
    if (match) {
      const fields = (JSON.parse(type.slotsJson) as ObjectSlots)[match[1]!.toLowerCase() as "u1" | "u2"]?.split("+") ?? [];
      return new ObjectError("object_unique_violation", `Another record already has this ${fields.join(" + ")}.`, { fields });
    }
    current = current instanceof Error ? (current as Error & { cause?: unknown }).cause : undefined;
  }
  return null;
}

const owned = (namespace: string, object: string) =>
  eq(objectRecords.typeId, objectTypeId(namespace, object));

/** A record with the revision a conditional write names. */
export interface ObjectRecordVersion {
  handle: string | null;
  status: ObjectStatus;
  data: Record<string, unknown>;
  revision: number;
}

const currencyContext = (code: unknown): CustomFieldCodecContext => ({ currencyCode: storeCurrencyFromCode(code), decimalPlaces: storeDecimalPlacesFromCode(code) });

async function readVersion(db: Database, typeId: string, condition: SQL): Promise<(ObjectRecordVersion & { id: string }) | null> {
  const row = await db.select({ id: objectRecords.id, dataJson: objectRecords.dataJson, revision: objectRecords.revision,
    handle: objectRecords.handle, status: objectRecords.status, fieldsJson: objectTypes.fieldsJson, currencyCode: storeCurrencyCodeSql(),
  }).from(objectRecords).innerJoin(objectTypes, eq(objectTypes.id, objectRecords.typeId))
    .where(and(eq(objectRecords.typeId, typeId), condition)).get();
  if (!row) return null;
  const fields = JSON.parse(row.fieldsJson) as ObjectField[];
  const data = objectDataWire({ fields }, JSON.parse(row.dataJson) as Record<string, unknown>, currencyContext(row.currencyCode));
  await resolveObjectReferences(db, fields, [data]);
  return { id: row.id, data, revision: row.revision, handle: row.handle, status: row.status };
}

export async function getObjectVersionByTypeId(db: Database, typeId: string, id: string): Promise<ObjectRecordVersion | null> {
  const row = await readVersion(db, typeId, eq(objectRecords.id, requireRecordId(id)));
  if (!row) return null;
  const { id: _id, ...version } = row;
  return version;
}

export async function getObjectRecordVersion(db: Database, namespace: string, object: string, id: string): Promise<ObjectRecordVersion | null> {
  return getObjectVersionByTypeId(db, objectTypeId(namespace, object), id);
}

export async function getObjectRecordByHandle(db: Database, namespace: string, object: string, handle: string): Promise<(ObjectRecordVersion & { id: string }) | null> {
  return readVersion(db, objectTypeId(namespace, object), eq(objectRecords.handle, handle));
}

/** Weak references retain their ids at rest and become null when a target is gone. */
export async function resolveObjectReferences(db: Database, fields: readonly ObjectField[], records: Record<string, unknown>[]): Promise<void> {
  const targets: Record<string, string> = { product_reference: "products", variant_reference: "product_variants", collection_reference: "collections", media_reference: "media", customer_reference: "customers", order_reference: "orders" };
  for (const field of fields) {
    const kind = field.type.replace(/^list\./, "");
    if (!kind.endsWith("_reference")) continue;
    const ids = [...new Set(records.flatMap((record) => {
      const value = record[field.key];
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" ? [value] : [];
    }))];
    if (!ids.length) continue;
    const table = kind === "object_reference" ? "object_records" : targets[kind];
    if (!table) continue;
    const typeId = field.to ? `oty_${field.to}` : null;
    const rows = await db.all<{ id: string }>(sql`SELECT id FROM ${sql.raw(table)} WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)})) ${kind === "object_reference" ? sql`AND type_id = ${typeId}` : sql`AND +deleted_at IS NULL`}`);
    const present = new Set(rows.map((row) => row.id));
    for (const record of records) {
      const value = record[field.key];
      if (Array.isArray(value)) record[field.key] = value.map((id) => typeof id === "string" && present.has(id) ? id : null);
      else if (typeof value === "string" && !present.has(value)) record[field.key] = null;
    }
  }
}

export async function getObjectRecord(
  db: Database,
  namespace: string,
  object: string,
  id: string,
): Promise<Record<string, unknown> | null> {
  return (await getObjectRecordVersion(db, namespace, object, id))?.data ?? null;
}

/**
 * The revision a write requires: a number (the record is still at it), null
 * (the record does not exist), or undefined (no condition).
 */
export type ObjectExpectedRevision = number | null | undefined;

/** One write of an atomic batch. `check` writes nothing: it only adds its condition. */
export type ObjectOperation =
  | { op: "put"; object: string; id: string; record: unknown; expectedRevision?: number | null; handle?: string | null; status?: ObjectStatus; position?: number }
  | { op: "delete"; object: string; id: string; expectedRevision?: number | null }
  | { op: "check"; object: string; id: string; expectedRevision: number | null };

/** An update of the type is one write; more than two while one batch is planned is none we wait for. */
const SHAPE_ATTEMPTS = 3;
const CONFLICT_MARKER = "object_conflict";
const SHAPE_MARKER = "object_type_changed";

function requireExpectedRevision(value: unknown, required: boolean): ObjectExpectedRevision {
  if (value === undefined && !required) return undefined;
  if (value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)) return value;
  throw new ObjectError("object_invalid_batch", "expectedRevision is a revision you read (a whole number from 1), or null for a record that must not exist.");
}

/** The statements of one atomic write and how to read its result back. */
interface PlannedWrite {
  /** What the operations only check, held (`recordHolds`). */
  holds: BatchItem<"sqlite">[];
  guards: unknown[];
  writes: unknown[];
  /** Index in `writes` of each operation's write (null: none). */
  writeIndex: Array<number | null>;
  /** By type: slots of another version of the app a record cannot fill. */
  unfilled: Map<string, string[]>;
}

/**
 * What a batch checks and does not write, held until it commits: "a goes to 0 if b is unchanged" beside "b goes to 0 if
 * a is unchanged" would else both pass. A record that must not exist cannot be held: such a check holds its type, and so
 * does each write of a batch that checks something. A batch that only writes, each record at the revision it saw, holds
 * nothing: two of them meet on the record itself.
 */
function recordHolds(db: Database, namespace: string, operations: readonly ObjectOperation[]): BatchItem<"sqlite">[] {
  if (!operations.some((operation) => operation?.op === "check")) return [];
  const types = operations.filter((operation) => operation.op !== "check" || operation.expectedRevision === null).map((operation) => objectTypeId(namespace, operation.object));
  const checked = operations.filter((operation) => operation.op === "check" && operation.expectedRevision !== null)
    .map((operation) => ({ typeId: objectTypeId(namespace, operation.object), id: requireRecordId(operation.id) }))
    .sort((left, right) => (`${left.typeId}\u0000${left.id}` < `${right.typeId}\u0000${right.id}` ? -1 : 1));
  return [...holdRows(db, objectTypes, types), ...checked.map(({ typeId, id }) => holdRow(db, objectRecords, sql`${objectRecords.typeId} = ${typeId} AND ${objectRecords.id} = ${id}`))];
}

function planRecordWrites(
  db: Database,
  namespace: string,
  objects: (name: string) => ObjectTypeDeclaration,
  operations: readonly ObjectOperation[],
  context: CustomFieldCodecContext,
  stored: (name: string) => StoredObjectType,
  installed: ReadonlyMap<string, ReadonlySet<string>>,
): PlannedWrite {
  const seen = new Set<string>();
  const planned: PlannedWrite = { holds: recordHolds(db, namespace, operations), guards: [], writes: [], writeIndex: [], unfilled: new Map() };
  operations.forEach((operation, index) => {
    if (typeof operation !== "object" || operation === null || !["put", "delete", "check"].includes(operation.op)) {
      throw new ObjectError("object_invalid_batch", "Each operation is { op: \"put\" | \"delete\" | \"check\", object, id, … }.");
    }
    const declaration = objects(operation.object);
    const recordId = requireRecordId(operation.id);
    const key = `${operation.object}\u0000${recordId}`;
    if (seen.has(key)) throw new ObjectError("object_invalid_batch", "A batch writes each record once.");
    seen.add(key);
    const expected = requireExpectedRevision(operation.expectedRevision, operation.op === "check");
    const target = and(owned(namespace, operation.object), eq(objectRecords.id, recordId));
    if (expected !== undefined) {
      const matching = sql`SELECT 1 FROM ${objectRecords} WHERE ${target}`;
      planned.guards.push(buildBatchGuard(
        db,
        expected === null ? sql`NOT EXISTS (${matching})` : sql`EXISTS (${matching} AND ${objectRecords.revision} = ${expected})`,
        `${CONFLICT_MARKER}_${index}`,
      ));
    }
    if (operation.op === "check") {
      planned.writeIndex.push(null);
      return;
    }
    planned.writeIndex.push(planned.writes.length);
    if (operation.op === "delete") {
      planned.writes.push(db.delete(objectRecords).where(target));
      return;
    }
    const raw = requireRecord(operation.record);
    // A record takes the statuses its type does (OBJECT_RECORD_MACHINE); a new one starts at the first.
    const statuses = objectRecordStatuses(declaration.storefront);
    const status = operation.status ?? statuses[0]!;
    const checked = prepareObjectData(declaration, raw.data, context, status);
    if (!checked.ok) throw new ObjectError("object_invalid", "Check the object fields.", checked.issues);
    const { data, json } = requireRecord(checked.data);
    if (!statuses.includes(status)) throw new ObjectError("object_invalid", "Only storefront objects have draft or published status.");
    if (operation.handle !== undefined && (!declaration.handle || (operation.handle !== null && !OBJECT_HANDLE_PATTERN.test(operation.handle)))) throw new ObjectError("object_invalid", "This object does not accept that handle.");
    // Its state is the stored type's to give, as its columns are: a run of another version writes what the type is now.
    const type = stored(operation.object);
    const { columns, unfilled } = fillSlots(type, data, new Set([...ownSlots(declaration), ...installed.get(operation.object) ?? []]));
    if (unfilled.length) planned.unfilled.set(operation.object, [...planned.unfilled.get(operation.object) ?? [], ...unfilled]);
    // A write advances the record's revision and (cdep trigger, 0110) the
    // object's storefront key.
    planned.writes.push(db.insert(objectRecords).values({
      typeId: objectTypeId(namespace, operation.object),
      id: recordId,
      dataJson: json,
      handle: type.handleEnabled ? operation.handle ?? null : null,
      ...stateUnder(type, operation.status),
      position: operation.position ?? 0,
      revision: 1,
      ...columns,
      createdAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    }).onConflictDoUpdate({
      target: [objectRecords.typeId, objectRecords.id],
      set: {
        dataJson: sql`excluded.data_json`,
        ...(operation.status !== undefined ? { status: sql`excluded.status`, pub: sql`excluded.pub` } : {}),
        ...(operation.handle !== undefined ? { handle: sql`excluded.handle` } : {}),
        ...(operation.position !== undefined ? { position: sql`excluded.position` } : {}),
        ev: sql`excluded.ev`,
        revision: sql`${objectRecords.revision} + 1`,
        k1: sql`excluded.k1`,
        k2: sql`excluded.k2`,
        k3: sql`excluded.k3`,
        k4: sql`excluded.k4`,
        u1: sql`excluded.u1`,
        u2: sql`excluded.u2`,
        totalsJson: sql`excluded.totals_json`,
        updatedAt: sql`excluded.updated_at`,
      },
    }).returning({ revision: objectRecords.revision }));
  });
  const written = [...new Set(operations.flatMap((operation) => operation.op === "put" ? [operation.object] : []))];
  if (written.length) {
    const typeIds = written.map((name) => objectTypeId(namespace, name));
    // Read together with the revisions: what a slot left unfilled reopens is built on what the type builds now.
    planned.guards.push(buildBatchGuard(db, and(...written.map((name, at) => isStoredType(typeIds[at]!, { ...stored(name), ...(planned.unfilled.has(name) ? {} : { buildJson: undefined }) })))!, SHAPE_MARKER));
    planned.writes.push(...[...planned.unfilled].map(([name, slots]) => reopenSlots(db, objectTypeId(namespace, name), stored(name).buildJson ?? null, slots)));
  }
  return planned;
}

/**
 * The operation whose condition failed: each operation's guard raises its own
 * whole marker (`object_conflict_<index>`), so a guard error is matched against
 * the batch's markers one by one; null when the error is no guard's.
 */
function conflictIndex(error: unknown, operations: number): number | null {
  for (let index = 0; index < operations; index += 1) {
    if (isBatchGuardError(error, `${CONFLICT_MARKER}_${index}`)) return index;
  }
  return null;
}

function conflictError(index: number, operations: readonly ObjectOperation[]): ObjectError {
  const operation = operations[index];
  const what = operation ? `${operation.object}/${operation.id}` : "a record";
  return new ObjectError(
    "object_conflict",
    `${what} changed since it was read (or exists when it must not): read it again and retry.`,
    { index },
  );
}

/**
 * Writes the operations all-or-nothing in one provider batch: every
 * condition is checked first, and one that fails aborts the whole batch with
 * `object_conflict` (details.index names the operation). Returns each
 * operation's new revision (null for a delete or a check).
 */
export async function writeObjectRecords(
  db: Database,
  namespace: string,
  objects: (name: string) => ObjectTypeDeclaration,
  operations: readonly ObjectOperation[],
): Promise<Array<number | null>> {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > OBJECT_BATCH_MAX_OPS) {
    throw new ObjectError("object_invalid_batch", `A batch has 1 to ${OBJECT_BATCH_MAX_OPS} operations.`);
  }
  if (operations.some((operation) => !operation || typeof operation !== "object" || !["put", "delete", "check"].includes(operation.op))) throw new ObjectError("object_invalid_batch", "Each operation must name its action, object and id.");
  const implicitStatus = operations.filter((operation) => operation.op === "put" && operation.status === undefined && objects(operation.object).storefront);
  if (implicitStatus.length) {
    const keys = implicitStatus.map((operation) => ({ typeId: objectTypeId(namespace, operation.object), id: requireRecordId(operation.id) }));
    const current = await db.select({ typeId: objectRecords.typeId, id: objectRecords.id, revision: objectRecords.revision, status: objectRecords.status }).from(sql`json_each(${JSON.stringify(keys)}) AS wanted`).crossJoin(objectRecords)
      .where(sql`${objectRecords.typeId} = json_extract(wanted.value, '$.typeId') AND ${objectRecords.id} = json_extract(wanted.value, '$.id')`).all();
    operations = operations.map((operation) => {
      if (operation.op !== "put" || operation.status !== undefined || !objects(operation.object).storefront) return operation;
      const row = current.find((entry) => entry.typeId === objectTypeId(namespace, operation.object) && entry.id === operation.id);
      return { ...operation, status: stateUnder(declaredObjectType(objects(operation.object)), row?.status).status, expectedRevision: operation.expectedRevision === undefined ? row?.revision ?? null : operation.expectedRevision };
    });
  }
  const needsCurrency = operations.some((operation) => operation.op === "put" && objects(operation.object).fields.some((field) => field.type === "money" || field.type === "list.money"));
  const context = needsCurrency ? await readStoreCurrency(db).then((value) => ({ currencyCode: value.code, decimalPlaces: value.decimalPlaces })) : { currencyCode: "USD", decimalPlaces: 2 };
  const types = new Map<string, StoredObjectType>();
  const installed = new Map<string, ReadonlySet<string>>();
  const stored = (name: string) => {
    const known = types.get(name) ?? guessObjectType(db, objectTypeId(namespace, name), objects(name));
    types.set(name, known);
    return known;
  };
  const readTypes = async (names: Iterable<string>) => {
    for (const name of names) {
      const typeId = objectTypeId(namespace, name);
      const [state] = await objectTypeState(db, typeId);
      if (!state) throw new ObjectError("object_undeclared_type", `The store has no object type "${name}" of this app.`);
      types.set(name, sawObjectType(db, typeId, state));
      installed.set(name, installedSlots(state));
    }
  };
  const put = new Set(operations.flatMap((operation) => operation.op === "put" ? [operation.object] : []));
  let planned: PlannedWrite;
  let results: unknown[] | undefined;
  for (let attempt = 1; ; attempt += 1) try {
    planned = planRecordWrites(db, namespace, objects, operations, context, stored, installed);
    // A slot is reopened on what the type builds now, which only a read of it tells.
    const unread = [...planned.unfilled.keys()].filter((name) => stored(name).buildJson === undefined);
    if (unread.length) {
      await readTypes(unread);
      planned = planRecordWrites(db, namespace, objects, operations, context, stored, installed);
    }
    results = (await safeBatch(db, [...planned.holds, ...planned.guards, ...planned.writes] as never) as unknown[]).slice(planned.holds.length);
    break;
  } catch (error) {
    // Refused by a guess of the type, not by the type: what it is now decides.
    const guessed = error instanceof ObjectError ? [...put].filter((name) => !installed.has(name)) : [];
    if (guessed.length) {
      await readTypes(guessed);
      continue;
    }
    if (isBatchGuardError(error, SHAPE_MARKER) && attempt < SHAPE_ATTEMPTS) {
      await readTypes(put);
      continue;
    }
    if (isBatchGuardError(error, SHAPE_MARKER)) throw new ObjectError("object_conflict", "The object type was being updated: try again.");
    if (isDatabaseError(error, "write_conflict")) throw crowded();
    const index = conflictIndex(error, operations.length);
    if (index !== null) throw conflictError(index, operations);
    const unique = [...put].map((name) => uniqueViolation(error, stored(name))).find((violation) => violation !== null);
    throw unique ?? error;
  }
  const written = results.slice(planned.guards.length);
  return planned.writeIndex.map((writeIndex) => {
    if (writeIndex === null) return null;
    const rows = written[writeIndex];
    const revision = Array.isArray(rows) ? (rows[0] as { revision?: unknown } | undefined)?.revision : undefined;
    return typeof revision === "number" ? revision : null;
  });
}

export async function putObjectRecord(
  db: Database,
  namespace: string,
  object: string,
  declaration: ObjectTypeDeclaration,
  id: string,
  record: unknown,
  expectedRevision?: number | null,
): Promise<{ revision: number }> {
  const [revision] = await writeObjectRecords(db, namespace, () => declaration, [
    { op: "put", object, id, record, ...(expectedRevision !== undefined ? { expectedRevision } : {}) },
  ]);
  return { revision: revision ?? 1 };
}

export async function deleteObjectRecord(
  db: Database,
  namespace: string,
  object: string,
  id: string,
  expectedRevision?: number | null,
): Promise<boolean> {
  const recordId = requireRecordId(id);
  if (expectedRevision !== undefined) {
    // The guard proves the record existed at that revision, so the delete removed it.
    await writeObjectRecords(db, namespace, () => ({ fields: [], indexes: [], unique: [], storefront: false, events: false, handle: false } as unknown as ObjectTypeDeclaration), [
      { op: "delete", object, id: recordId, expectedRevision },
    ]);
    return expectedRevision !== null;
  }
  const deleted = await db.delete(objectRecords)
    .where(and(owned(namespace, object), eq(objectRecords.id, recordId)))
    .returning({ id: objectRecords.id })
    .catch((error: unknown) => { throw isDatabaseError(error, "write_conflict") ? crowded() : error; });
  return deleted.length > 0;
}

/**
 * The type's storefront visibility moves every record at once (OBJECT_RECORD_MACHINE's storefront_on / storefront_off), in
 * the write that changes the type, and once more for those added beside it (build.ts). One that is right is not written.
 */
export const restateRecords = (db: Database, typeId: string, type: ObjectTypeFlags) => db.update(objectRecords).set({
  status: type.storefront ? sql`CASE WHEN ${objectRecords.status} = 'active' THEN 'draft' ELSE ${objectRecords.status} END` : "active",
  pub: type.storefront ? sql`CASE WHEN ${objectRecords.status} = 'published' THEN 1 ELSE 0 END` : false, ev: type.events,
  ...(!type.handleEnabled ? { handle: null } : {}),
}).where(and(eq(objectRecords.typeId, typeId), or(
  ne(objectRecords.ev, type.events),
  type.storefront ? eq(objectRecords.status, "active") : ne(objectRecords.status, "active"),
  type.handleEnabled ? undefined : isNotNull(objectRecords.handle),
)));

// ── Commits with an order ────────────────────────────────────────────────

/**
 * An app's write of a record its function read, checked and indexed now so
 * the order commit only has to write it (a checkout.discounts or cart.validate `commit`).
 * Throws the storage refusal for a record that is too large or not indexable.
 */
export function prepareAppObjectCommit(db: Database, input: {
  pluginId: string;
  point: AppObjectCommit["point"];
  object: string;
  declaration: ObjectTypeDeclaration;
  /** Null: the order's own id. */
  id: string | null;
  expectedRevision: number | null;
  record: unknown;
  context?: CustomFieldCodecContext;
}): AppObjectCommit {
  if (!input.context && input.declaration.fields.some((field) => field.type === "money" || field.type === "list.money")) throw new ObjectError("object_invalid", "Money fields require the checkout currency context.");
  const raw = requireRecord(input.record);
  const checked = prepareObjectData(input.declaration, raw.data, input.context ?? { currencyCode: "USD", decimalPlaces: 2 });
  if (!checked.ok) throw new ObjectError("object_invalid", "Check the object fields.", checked.issues);
  const { data, json } = requireRecord(checked.data);
  const own = ownSlots(input.declaration);
  const fill = (type: StoredObjectType) => fillCommit(type, json, own);
  let filled: ReturnType<typeof fill>;
  try {
    filled = fill(guessObjectType(db, objectTypeId(input.pluginId, input.object), input.declaration));
  } catch (error) {
    if (!(error instanceof ObjectError)) throw error;
    // Refused by a guess of the type: the app's own declaration decides now, and the order's batch asks what it is (`refreshAppObjectCommits`).
    filled = fill(declaredObjectType(input.declaration));
  }
  return {
    pluginId: input.pluginId,
    point: input.point,
    object: input.object,
    id: input.id === null ? null : requireRecordId(input.id),
    expectedRevision: input.expectedRevision,
    dataJson: json,
    own: [...own],
    ...filled,
  };
}

const APP_OBJECT_COMMIT_CONFLICT = "app_object_commit_conflict";
const APP_OBJECT_TYPE_CHANGED = "app_object_type_changed";
const fillCommit = (type: StoredObjectType, dataJson: string, own: ReadonlySet<string>) => ({ type, ...fillSlots(type, JSON.parse(dataJson) as Record<string, unknown>, own) });

/**
 * Whether a failed order commit may run again: the types of its app records changed since the commits were prepared (an
 * update of the app), or were not as this process last saw them, and the commits now fill what they are. An app's update
 * costs no order.
 */
export async function refreshAppObjectCommits(db: Database, commits: readonly AppObjectCommit[], error: unknown): Promise<boolean> {
  if (!isBatchGuardError(error, APP_OBJECT_TYPE_CHANGED)) return false;
  for (const commit of commits) {
    const typeId = objectTypeId(commit.pluginId, commit.object);
    const [state] = await objectTypeState(db, typeId);
    if (!state) return false;
    Object.assign(commit, fillCommit(sawObjectType(db, typeId, state), commit.dataJson, new Set(commit.own)));
  }
  return true;
}

/**
 * The statements of app record commits for a caller's own atomic batch
 * (the order commit): guards first (each record still at the revision its
 * function saw), then the writes, a record of the order itself under
 * `orderId`. A failed guard aborts the whole batch;
 * `isAppObjectCommitConflict` recognizes it.
 */
export function appObjectCommitStatements(db: Database, commits: readonly AppObjectCommit[], orderId: string): { guards: unknown[]; writes: unknown[] } {
  const guards: unknown[] = [];
  const writes: unknown[] = [];
  for (const commit of commits) {
    const id = commit.id ?? orderId;
    const target = and(owned(commit.pluginId, commit.object), eq(objectRecords.id, id));
    const matching = sql`SELECT 1 FROM ${objectRecords} WHERE ${target}`;
    const unmoved = commit.expectedRevision === null
      ? sql`NOT EXISTS (${matching})`
      : sql`EXISTS (${matching} AND ${objectRecords.revision} = ${commit.expectedRevision})`;
    const typeId = objectTypeId(commit.pluginId, commit.object);
    const unchanged = commit.unfilled.length ? commit.type : { ...commit.type, buildJson: undefined };
    // A slot of another version it cannot fill is reopened on what the type builds now: unread, the type is read first (`refreshAppObjectCommits`).
    const known = commit.unfilled.length && commit.type.buildJson === undefined ? sql`1 = 0` : isStoredType(typeId, unchanged);
    // The orders of a buyer's points, or of one slot, meet on the record: the second waits, and is asked at the revision the first left.
    if (commit.expectedRevision !== null) guards.push(holdRow(db, objectRecords, target!));
    guards.push(db.select({ batchGuard: batchGuardedInteger(unmoved, batchGuardedInteger(known, sql`1`, APP_OBJECT_TYPE_CHANGED), APP_OBJECT_COMMIT_CONFLICT) }).from(sql`(SELECT 1) AS batch_guard_source`));
    if (commit.unfilled.length) writes.push(reopenSlots(db, typeId, commit.type.buildJson ?? null, commit.unfilled));
    const columns = commit.columns;
    const insert = db.insert(objectRecords).values({
      typeId: objectTypeId(commit.pluginId, commit.object),
      id,
      dataJson: commit.dataJson,
      ...stateUnder(commit.type),
      revision: 1,
      k1: columns.k1 ?? null,
      k2: columns.k2 ?? null,
      k3: columns.k3 ?? null,
      k4: columns.k4 ?? null,
      u1: columns.u1 ?? null,
      u2: columns.u2 ?? null,
      totalsJson: columns.totalsJson ?? null,
      createdAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    });
    // A record that must be new is only inserted: one another order made meanwhile refuses this one.
    writes.push(commit.expectedRevision === null ? insert : insert.onConflictDoUpdate({
      target: [objectRecords.typeId, objectRecords.id],
      set: {
        dataJson: sql`excluded.data_json`,
        revision: sql`${objectRecords.revision} + 1`,
        ev: sql`excluded.ev`,
        k1: sql`excluded.k1`,
        k2: sql`excluded.k2`,
        k3: sql`excluded.k3`,
        k4: sql`excluded.k4`,
        u1: sql`excluded.u1`,
        u2: sql`excluded.u2`,
        totalsJson: sql`excluded.totals_json`,
        updatedAt: sql`excluded.updated_at`,
      },
    }));
  }
  return { guards, writes };
}

/** An app record commit lost its race (its record changed, its type is gone) or broke the object's unique index. */
export function isAppObjectCommitConflict(error: unknown): boolean {
  if (isBatchGuardError(error, APP_OBJECT_COMMIT_CONFLICT) || isBatchGuardError(error, APP_OBJECT_TYPE_CHANGED)) return true;
  // A unique index of the object (`u1`, `u2`) another record took meanwhile.
  for (let current: unknown = error, hops = 0; current && hops < 5; hops += 1) {
    const message = current instanceof Error ? current.message : String(current);
    if (/object_records[._]u[12]/i.test(message)) return true;
    current = current instanceof Error ? (current as Error & { cause?: unknown }).cause : undefined;
  }
  return false;
}

// ── Queries ──────────────────────────────────────────────────────────────

/** One record as a read through an index gives it; `slot` null where no column holds the index for every record. */
export interface IndexedRow {
  slot: SlotColumn | null; id: string | null; dataJson: string; sort: string | null; revision: number; handle: string | null; status: ObjectStatus; currencyCode: string | null;
}
export interface IndexedRead { status?: ObjectStatus | undefined; descending?: boolean; cursor?: { id: string; sort: string } | undefined; limit: number }

/** What a plan says of the column it goes through. */
export function planCondition(plan: ObjectQueryPlan, column: SQL | SQLiteColumn, read: Pick<IndexedRead, "cursor" | "descending"> = {}): SQL {
  if (plan.equals !== null) return sql`${column} = ${plan.equals}`;
  // The cursor takes the place of the bound it is past, as one pair, so a page deep in a range reads its own rows only.
  return !read.cursor || !plan.ordered ? sql`${column} >= ${plan.range!.gte} AND ${column} < ${plan.range!.lt}`
    : read.descending ? sql`(${column}, found.id) < (${read.cursor.sort}, ${read.cursor.id}) AND ${column} >= ${plan.range!.gte}`
      : sql`(${column}, found.id) > (${read.cursor.sort}, ${read.cursor.id}) AND ${column} < ${plan.range!.lt}`;
}
/** The columns an index may stand in: a unique set also in its own, for an exact lookup. */
const columnsOf = (plan: ObjectQueryPlan): readonly SlotColumn[] => (plan.unique ? SLOT_COLUMNS : OBJECT_INDEX_COLUMNS);

/**
 * A plan's records in one statement, whichever column holds its index: a part for each, of which the database runs the
 * one the type names (`slotSql`). At least one row says that slot; one without an `id` is no record.
 */
export function indexedRecords(db: Database, typeId: string, plan: ObjectQueryPlan, read: IndexedRead) {
  const slot = slotSql(typeId, plan.index!, plan.unique);
  const direction = sql.raw(read.descending ? "DESC" : "ASC");
  const parts = columnsOf(plan).map((name) => {
    const column = sql.raw(`found.${name}`);
    return sql`SELECT * FROM (SELECT ${sql.raw(`'${name}'`)} AS slot, found.id AS id, found.data_json AS "dataJson", ${plan.ordered ? column : sql`NULL`} AS sort, found.revision AS revision, found.handle AS handle, found.status AS status, ${storeCurrencyCodeSql()} AS "currencyCode"
      FROM object_records AS found WHERE found.type_id = ${typeId} AND ${sql.raw(`'${name}'`)} = ${slot} AND ${planCondition(plan, column, read)}
        ${read.cursor && !plan.ordered ? sql`AND found.id ${sql.raw(read.descending ? "<" : ">")} ${read.cursor.id}` : sql``} ${read.status ? sql`AND found.status = ${read.status}` : sql``}
      ORDER BY ${plan.ordered ? sql`${column} ${direction}, ` : sql``}found.id ${direction} LIMIT ${read.limit}) AS ${sql.raw(`by_${name}`)}`;
  });
  // The slot's own row first, then the one part that runs, in its order: nothing is gathered or sorted again. D1 takes at most five parts in one union.
  const union = (each: SQL[]) => sql.join(each, sql` UNION ALL `);
  const answered = union([
    sql`SELECT ${slot} AS slot, NULL AS id, NULL AS "dataJson", NULL AS sort, NULL AS revision, NULL AS handle, NULL AS status, NULL AS "currencyCode"`,
    ...parts.slice(0, 3), ...(parts.length <= 4 ? parts.slice(3) : [sql`SELECT * FROM (${union(parts.slice(3))}) AS uniques`]),
  ]);
  const value = <T>(name: keyof IndexedRow) => sql<T>`${sql.raw(`indexed."${name}"`)}`.as(name);
  return db.select({
    slot: value<IndexedRow["slot"]>("slot"), id: value<string | null>("id"), dataJson: value<string>("dataJson"), sort: value<string | null>("sort"), revision: value<number>("revision"),
    handle: value<string | null>("handle"), status: value<ObjectStatus>("status"), currencyCode: value<string | null>("currencyCode"),
  }).from(sql`(${answered}) AS indexed`);
}

/** The records a plan finds through its index, or a refusal while it is built. */
async function recordsThrough(db: Database, typeId: string, plan: ObjectQueryPlan, read: IndexedRead): Promise<Array<IndexedRow & { id: string }>> {
  const rows = await indexedRecords(db, typeId, plan, read);
  if (!rows[0]?.slot) await requireIndex(db, typeId);
  return rows.filter((row): row is IndexedRow & { id: string } => row.id !== null);
}

/** No column held the index: it is being built, unless the store has no such type, and so no record. */
async function requireIndex(db: Database, typeId: string): Promise<void> {
  const [state] = await objectTypeState(db, typeId);
  if (state) throw indexBuilding(state);
}

/** `where` as the index compares it. Only a filter on money reads the store's currency. */
export async function readWhere(db: Database, declaration: Pick<ObjectTypeDeclaration, "fields">, where: ObjectWhere | undefined): Promise<ObjectWhere> {
  const money = where && declaration.fields.some((field) => field.type === "money" && where[field.key] !== undefined && where[field.key] !== null);
  const currency = money ? await readStoreCurrency(db) : { code: "USD", decimalPlaces: 2 };
  return storedWhere(declaration, where ?? {}, { currencyCode: currency.code, decimalPlaces: currency.decimalPlaces });
}

/** Continue after a byte-bounded admin page without skipping its remaining rows. */
export async function objectCursorAfter(db: Database, declaration: ObjectTypeDeclaration, input: ObjectQueryInput,
  row: { id: string; k1: string | null; k2: string | null; k3: string | null; k4: string | null }): Promise<string> {
  const plan = planQuery(declaration, await readWhere(db, declaration, input.where), input.orderBy);
  return encodeCursor(plan, input.orderBy?.direction, { id: row.id, sort: plan.ordered ? row[plan.column as "k1"] : null });
}

export async function queryObjectRecords(
  db: Database,
  namespace: string,
  object: string,
  declaration: ObjectTypeDeclaration,
  input: ObjectQueryInput = {},
): Promise<ObjectQueryResult> {
  const plan = planQuery(declaration, await readWhere(db, declaration, input.where), input.orderBy);
  const limit = Math.min(Math.max(1, Math.floor(input.limit ?? OBJECT_DEFAULT_LIMIT)), OBJECT_MAX_LIMIT);
  if (!Number.isFinite(limit)) throw new ObjectError("object_invalid_cursor", "The limit must be a number.");
  const descending = input.orderBy?.direction === "desc";
  const cursor = input.cursor ? decodeCursor(plan, input.orderBy?.direction, input.cursor) : undefined;
  const typeId = objectTypeId(namespace, object);
  let rows: Array<Omit<IndexedRow, "slot" | "id"> & { id: string }>;
  if (plan.index === null) {
    const direction = descending ? desc : asc;
    rows = await db.select({
      id: objectRecords.id, dataJson: objectRecords.dataJson, sort: sql<null>`NULL`.as("sort"), currencyCode: storeCurrencyCodeSql(),
      revision: objectRecords.revision, handle: objectRecords.handle, status: objectRecords.status,
    }).from(objectRecords)
      .where(and(owned(namespace, object), cursor && (descending ? lt(objectRecords.id, cursor.id) : gt(objectRecords.id, cursor.id)), input.status ? eq(objectRecords.status, input.status) : undefined))
      .orderBy(direction(objectRecords.id)).limit(limit + 1).all();
  } else {
    rows = await recordsThrough(db, typeId, plan, { status: input.status, descending, cursor, limit: limit + 1 });
  }
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const records = page.map((row) => ({ id: row.id, revision: row.revision, handle: row.handle, status: row.status, data: objectDataWire(declaration, JSON.parse(row.dataJson) as Record<string, unknown>, currencyContext(row.currencyCode)) }));
  await resolveObjectReferences(db, declaration.fields, records.map((record) => record.data));
  return {
    records,
    nextCursor: rows.length > limit && last
      ? encodeCursor(plan, input.orderBy?.direction, last)
      : null,
  };
}

/** Whether any record matches `where`, through a declared index or unique set (one indexed row read). */
export async function objectRecordExists(
  db: Database,
  namespace: string,
  object: string,
  declaration: ObjectTypeDeclaration,
  where: ObjectWhere,
): Promise<boolean> {
  const plan = planQuery(declaration, await readWhere(db, declaration, where));
  const typeId = objectTypeId(namespace, object);
  if (plan.index === null) return (await db.select({ id: objectRecords.id }).from(objectRecords).where(eq(objectRecords.typeId, typeId)).limit(1).get()) !== undefined;
  return (await recordsThrough(db, typeId, plan, { limit: 1 })).length > 0;
}

export async function countObjectRecords(
  db: Database,
  namespace: string,
  object: string,
  declaration: ObjectTypeDeclaration,
  where: ObjectWhere = {},
  status?: ObjectStatus,
): Promise<number> {
  const plan = planQuery(declaration, await readWhere(db, declaration, where));
  const typeId = objectTypeId(namespace, object);
  if (plan.index === null) {
    const row = await db.select({ count: sql<number>`count(*)` }).from(objectRecords).where(and(eq(objectRecords.typeId, typeId), status ? eq(objectRecords.status, status) : undefined)).get();
    return Number(row?.count ?? 0);
  }
  const counts = columnsOf(plan).map((name) => sql`WHEN ${sql.raw(`'${name}'`)} THEN (SELECT count(*) FROM object_records AS found
    WHERE found.type_id = ${typeId} AND ${planCondition(plan, sql.raw(`found.${name}`))} ${status ? sql`AND found.status = ${status}` : sql``})`);
  const [row] = await db.all<{ count: number | null }>(sql`SELECT CASE held.slot ${sql.join(counts, sql` `)} END AS "count" FROM (SELECT ${slotSql(typeId, plan.index, plan.unique)} AS slot) AS held`);
  if (row?.count === null || row?.count === undefined) await requireIndex(db, typeId);
  return Number(row?.count ?? 0);
}
