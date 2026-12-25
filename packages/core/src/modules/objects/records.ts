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
import { buildBatchGuard, isBatchGuardError, safeBatch } from "@scalius/database/client";
import { objectRecords, objectTypes } from "@scalius/database/schema";
import { and, asc, desc, eq, gt, gte, lt, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { AppObjectCommit } from "@scalius/shared/checkout-app-facts";
import { ObjectError } from "./errors";
import { objectTypeId, prepareObjectData, objectDataWire, OBJECT_HANDLE_PATTERN, type ObjectTypeDeclaration, type ObjectStatus, type ObjectField } from "@scalius/shared/plugins/objects";
import { objectRecordStatuses } from "@scalius/shared/plugins/object-status";
import type { CustomFieldCodecContext } from "@scalius/shared/custom-fields";
import { readStoreCurrency } from "../markets";
import { storeCurrencyCodeSql, storeCurrencyFromCode, storeDecimalPlacesFromCode } from "../settings";
import { indexFields, OBJECT_BATCH_MAX_OPS, objectTotalId, type ObjectQueryPlan, type ObjectWhere } from "@scalius/shared/plugins/app-storage";
import { decodeCursor, encodeCursor, planQuery, recordIndexColumns, recordTotals, requireRecord, requireRecordId, storedWhere } from "./index-encoding";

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

/** What a type's records are found and added up by. */
export type ObjectShape = Pick<ObjectTypeDeclaration, "indexes" | "unique" | "totals">;
/** The shape as `object_types` keeps it. */
export const shapeColumns = (shape: ObjectShape) => ({
  indexesJson: JSON.stringify(shape.indexes), uniqueJson: JSON.stringify(shape.unique),
  totalsJson: Object.keys(shape.totals ?? {}).length ? JSON.stringify(shape.totals) : null,
});
export const storedShape = (row: { indexesJson: string; uniqueJson: string; totalsJson: string | null }): ObjectShape => ({
  indexes: JSON.parse(row.indexesJson), unique: JSON.parse(row.uniqueJson), ...(row.totalsJson ? { totals: JSON.parse(row.totalsJson) } : {}),
});
/** Whether the stored type still has this shape. */
export const hasShape = (typeId: string, { indexesJson, uniqueJson, totalsJson }: ReturnType<typeof shapeColumns>): SQL =>
  sql`EXISTS (SELECT 1 FROM ${objectTypes} WHERE ${objectTypes.id} = ${typeId} AND ${objectTypes.indexesJson} = ${indexesJson}
    AND ${objectTypes.uniqueJson} = ${uniqueJson} AND COALESCE(${objectTypes.totalsJson}, '') = ${totalsJson ?? ""})`;

/** The columns a record's data fills under its type: its indexes, its unique sets and what it adds to each total. */
export function recordColumns(declaration: Pick<ObjectTypeDeclaration, "fields"> & ObjectShape, data: Record<string, unknown>): Record<string, string | null> {
  const totals = recordTotals(declaration, data);
  return { ...recordIndexColumns(declaration, data), totalsJson: totals && JSON.stringify(totals) };
}

/**
 * What a change of the type still fills (build.ts): `slots` names index columns and totals (`t:<what it adds up>`),
 * `done` of `total` the records walked past, `blocked` what the walk stands still at, `told` the day the app's log last said so.
 */
export interface ObjectBuild { slots: string[]; after: string; done?: number; total?: number; blocked?: string; told?: string }
/** How much is built, whole percent: never 100 while something is missing. */
export const buildPercent = ({ done = 0, total = 0 }: ObjectBuild): number => (total > 0 ? Math.min(99, Math.floor((done * 100) / total)) : 0);
export const parseBuild = (text: string | null): ObjectBuild | null => (text ? JSON.parse(text) as ObjectBuild : null);
export const totalSlot = (id: string) => `t:${id}`;
/** The type's row as a read needs it; the store's currency beside it for a total, whose sums may have no record to tell. */
export const objectTypeState = (db: Database, typeId: string, currency = false) => db.select({
  id: objectTypes.id, indexesJson: objectTypes.indexesJson, uniqueJson: objectTypes.uniqueJson, totalsJson: objectTypes.totalsJson, buildJson: objectTypes.buildJson,
  currencyCode: currency ? storeCurrencyCodeSql() : sql<string | null>`NULL`,
}).from(objectTypes).where(eq(objectTypes.id, typeId));
export type ObjectTypeState = Awaited<ReturnType<typeof objectTypeState>>[number];

/** Whether the stored type has the index column or total (`totalSlot`) the reader's declaration means, filled for every record. No type, no records. */
export function isBuilt(state: Omit<ObjectTypeState, "currencyCode"> | undefined, declaration: ObjectShape, slot: string): boolean {
  if (!state) return true;
  if (parseBuild(state.buildJson)?.slots.includes(slot)) return false;
  const stored = storedShape(state);
  if (slot.startsWith("t:")) return Object.values(stored.totals ?? {}).some((total) => totalSlot(objectTotalId(total)) === slot);
  const [kind, at] = [slot.startsWith("k") ? "indexes" as const : "unique" as const, Number(slot.slice(1)) - 1];
  return JSON.stringify(stored[kind][at]) === JSON.stringify(declaration[kind][at]);
}
export function requireBuilt(state: ObjectTypeState | undefined, declaration: ObjectShape, slot: string): void {
  if (isBuilt(state, declaration, slot)) return;
  const build = parseBuild(state!.buildJson);
  const percent = build ? buildPercent(build) : 0;
  throw new ObjectError("object_index_building", `This index or total is new, and the store is still building it over the records there were: ${percent}% is done. ${build?.blocked ?? "Try again later."}`, { percent });
}

/** Reads through one index column or total, with the type's word that it is built in the same call. */
export async function readThrough<T>(db: Database, typeId: string, declaration: ObjectShape, slot: string, statement: PromiseLike<T[]>): Promise<{ rows: T[]; state: ObjectTypeState | undefined }> {
  const [states, rows] = await safeBatch(db, [objectTypeState(db, typeId, slot.startsWith("t:")), statement as unknown as BatchItem<"sqlite">]);
  const [state] = states as ObjectTypeState[];
  requireBuilt(state, declaration, slot);
  return { rows: rows as T[], state };
}
/** The rows of a planned query; without an index column the type has nothing to say. */
const readPlanned = async <T>(db: Database, typeId: string, declaration: ObjectShape, plan: ObjectQueryPlan, statement: PromiseLike<T[]>): Promise<T[]> =>
  plan.column ? (await readThrough(db, typeId, declaration, plan.column, statement)).rows : statement;

function uniqueViolation(error: unknown, declaration: Pick<ObjectTypeDeclaration, "unique">): ObjectError | null {
  for (let current: unknown = error, hops = 0; current && hops < 5; hops += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const match = /object_records[._](u[12])/i.exec(message);
    if (/object_records[._]handle|object_records\.type_id, object_records\.handle/i.test(message)) return new ObjectError("object_unique_violation", "Another record has this handle.");
    if (match) {
      const slot = match[1]!.toLowerCase() === "u1" ? 0 : 1;
      const fields = indexFields(declaration.unique[slot] ?? []);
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
  guards: unknown[];
  writes: unknown[];
  /** Index in `writes` of each operation's write (null: none). */
  writeIndex: Array<number | null>;
}

function planRecordWrites(
  db: Database,
  namespace: string,
  objects: (name: string) => ObjectTypeDeclaration,
  operations: readonly ObjectOperation[],
  context: CustomFieldCodecContext,
  shapes: ReadonlyMap<string, ObjectShape>,
): PlannedWrite {
  const seen = new Set<string>();
  const planned: PlannedWrite = { guards: [], writes: [], writeIndex: [] };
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
    // A write advances the record's revision and (cdep trigger, 0110) the
    // object's storefront key.
    planned.writes.push(db.insert(objectRecords).values({
      typeId: objectTypeId(namespace, operation.object),
      id: recordId,
      dataJson: json,
      status,
      handle: operation.handle ?? null,
      pub: declaration.storefront && status === "published",
      ev: declaration.events,
      position: operation.position ?? 0,
      revision: 1,
      ...recordColumns({ fields: declaration.fields, ...(shapes.get(operation.object) ?? declaration) }, data),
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
    planned.guards.push(buildBatchGuard(db, and(...written.map((name) => hasShape(objectTypeId(namespace, name), shapeColumns(shapes.get(name) ?? objects(name)))))!, SHAPE_MARKER));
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
      return { ...operation, status: row?.status ?? "draft", expectedRevision: operation.expectedRevision === undefined ? row?.revision ?? null : operation.expectedRevision };
    });
  }
  const needsCurrency = operations.some((operation) => operation.op === "put" && objects(operation.object).fields.some((field) => field.type === "money" || field.type === "list.money"));
  const context = needsCurrency ? await readStoreCurrency(db).then((value) => ({ currencyCode: value.code, decimalPlaces: value.decimalPlaces })) : { currencyCode: "USD", decimalPlaces: 2 };
  // The declaration's own until the stored type turns out to have another: it was updated under this run.
  const shapes = new Map<string, ObjectShape>();
  let planned: PlannedWrite;
  let results: unknown[] | undefined;
  for (let attempt = 1; ; attempt += 1) try {
    planned = planRecordWrites(db, namespace, objects, operations, context, shapes);
    results = await safeBatch(db, [...planned.guards, ...planned.writes] as never) as unknown[];
    break;
  } catch (error) {
    if (isBatchGuardError(error, SHAPE_MARKER) && attempt < SHAPE_ATTEMPTS) {
      for (const name of new Set(operations.map((operation) => operation.object))) {
        const [state] = await objectTypeState(db, objectTypeId(namespace, name));
        if (!state) throw new ObjectError("object_undeclared_type", `The store has no object type "${name}" of this app.`);
        shapes.set(name, storedShape(state));
      }
      continue;
    }
    if (isBatchGuardError(error, SHAPE_MARKER)) throw new ObjectError("object_conflict", "The object type was being updated: retry.");
    const index = conflictIndex(error, operations.length);
    if (index !== null) throw conflictError(index, operations);
    const unique = operations.map((operation) => operation.op === "put" ? objects(operation.object) : null)
      .map((declaration) => declaration ? uniqueViolation(error, declaration) : null)
      .find((violation) => violation !== null);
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
    await writeObjectRecords(db, namespace, () => ({ fields: [], indexes: [], unique: [], storefront: false, events: false } as unknown as ObjectTypeDeclaration), [
      { op: "delete", object, id: recordId, expectedRevision },
    ]);
    return expectedRevision !== null;
  }
  const deleted = await db.delete(objectRecords)
    .where(and(owned(namespace, object), eq(objectRecords.id, recordId)))
    .returning({ id: objectRecords.id });
  return deleted.length > 0;
}

/** The type's storefront visibility moves every record at once (OBJECT_RECORD_MACHINE's storefront_on / storefront_off), in the write that changes the type. */
export const restateRecords = (db: Database, typeId: string, type: Pick<ObjectTypeDeclaration, "storefront" | "events" | "handle">) => db.update(objectRecords).set({
  status: type.storefront ? sql`CASE WHEN ${objectRecords.status} = 'active' THEN 'draft' ELSE ${objectRecords.status} END` : "active",
  pub: type.storefront ? sql`CASE WHEN ${objectRecords.status} = 'published' THEN 1 ELSE 0 END` : false, ev: type.events,
  ...(!type.handle ? { handle: null } : {}),
}).where(eq(objectRecords.typeId, typeId));

// ── Commits with an order ────────────────────────────────────────────────

/**
 * An app's write of a record its function read, checked and indexed now so
 * the order commit only has to write it (a checkout.discounts or cart.validate `commit`).
 * Throws the storage refusal for a record that is too large or not indexable.
 */
export function prepareAppObjectCommit(input: {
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
  return {
    pluginId: input.pluginId,
    point: input.point,
    object: input.object,
    public: input.declaration.storefront,
    events: input.declaration.events,
    id: input.id === null ? null : requireRecordId(input.id),
    expectedRevision: input.expectedRevision,
    dataJson: json,
    columns: recordColumns(input.declaration, data),
    shape: shapeColumns(input.declaration),
  };
}

const APP_OBJECT_COMMIT_CONFLICT = "app_object_commit_conflict";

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
    // An app updated since the function ran is the same conflict: its next run fills what the type now has.
    guards.push(buildBatchGuard(db, sql`${unmoved} AND ${hasShape(objectTypeId(commit.pluginId, commit.object), commit.shape)}`, APP_OBJECT_COMMIT_CONFLICT));
    const columns = commit.columns;
    writes.push(db.insert(objectRecords).values({
      typeId: objectTypeId(commit.pluginId, commit.object),
      id,
      dataJson: commit.dataJson,
      status: commit.public ? "draft" : "active",
      ev: commit.events,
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
    }).onConflictDoUpdate({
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

/** An app record commit lost its race (its record changed) or broke the object's unique index. */
export function isAppObjectCommitConflict(error: unknown): boolean {
  if (isBatchGuardError(error, APP_OBJECT_COMMIT_CONFLICT)) return true;
  // A unique index of the object (`u1`, `u2`) another record took meanwhile.
  for (let current: unknown = error, hops = 0; current && hops < 5; hops += 1) {
    const message = current instanceof Error ? current.message : String(current);
    if (/object_records[._]u[12]/i.test(message)) return true;
    current = current instanceof Error ? (current as Error & { cause?: unknown }).cause : undefined;
  }
  return false;
}

// ── Queries ──────────────────────────────────────────────────────────────

/** The records a plan finds; undefined: all of the type's. */
export function planCondition(plan: ObjectQueryPlan): SQL | undefined {
  const column = plan.column && objectRecords[plan.column];
  return !column ? undefined : plan.equals !== null ? eq(column, plan.equals) : and(gte(column, plan.range!.gte), lt(column, plan.range!.lt));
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
  const sortColumn = plan.ordered ? objectRecords[plan.column!] : null;
  let condition = planCondition(plan);
  if (input.cursor) {
    const { id, sort } = decodeCursor(plan, input.orderBy?.direction, input.cursor);
    // The cursor takes the place of the bound it is past, as one pair, so a page deep in a range reads its own rows only.
    const later = sql.raw(descending ? "<" : ">");
    condition = !sortColumn ? and(condition, descending ? lt(objectRecords.id, id) : gt(objectRecords.id, id))
      : and(sql`(${sortColumn}, ${objectRecords.id}) ${later} (${sort}, ${id})`, descending ? gte(sortColumn, plan.range!.gte) : lt(sortColumn, plan.range!.lt));
  }
  const direction = descending ? desc : asc;
  const statement = db.select({
    id: objectRecords.id,
    dataJson: objectRecords.dataJson,
    // Named apart from `id`: a batch on D1 answers one value for a name.
    sort: (sortColumn ? sql<string | null>`${sortColumn}` : sql<string | null>`NULL`).as("sort"),
    currencyCode: storeCurrencyCodeSql(),
    revision: objectRecords.revision, handle: objectRecords.handle, status: objectRecords.status,
  }).from(objectRecords)
    .where(and(owned(namespace, object), condition, input.status ? eq(objectRecords.status, input.status) : undefined))
    .orderBy(...(sortColumn ? [direction(sortColumn), direction(objectRecords.id)] : [direction(objectRecords.id)]))
    .limit(limit + 1);
  const rows = await readPlanned(db, objectTypeId(namespace, object), declaration, plan, statement);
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
  const rows = await readPlanned(db, objectTypeId(namespace, object), declaration, plan, db.select({ id: objectRecords.id }).from(objectRecords)
    .where(and(owned(namespace, object), planCondition(plan))).limit(1));
  return rows.length > 0;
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
  const [row] = await readPlanned(db, objectTypeId(namespace, object), declaration, plan, db.select({ count: sql<number>`count(*)` }).from(objectRecords)
    .where(and(owned(namespace, object), planCondition(plan), status ? eq(objectRecords.status, status) : undefined)));
  return Number(row?.count ?? 0);
}
