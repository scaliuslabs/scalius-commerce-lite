import { objectTypes, objectRecords, type ObjectTypeRow } from "@scalius/database/schema";
import { buildBatchGuard, holdRows, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { registeredSnapshotWrites } from "@scalius/database/provider";
import { and, asc, count, eq, isNotNull, sql } from "drizzle-orm";
import {
  OBJECT_MERCHANT_NAMESPACE, OBJECT_TYPES_MAX, objectTypeId, objectTypeHandle, objectTypeInputSchema,
  parseObjectTypeHandle, objectTypeDeclarationSchema, objectFieldContext,
  type ObjectTypeDeclaration, type ObjectTypeInput, type ObjectTypeView, type ObjectField,
} from "@scalius/shared/plugins/objects";
import { OBJECT_INDEX_COLUMNS, objectIndexId } from "@scalius/shared/plugins/app-storage";
import { isListRead } from "@scalius/shared/plugins/function-reads";
import type { PluginManifest } from "@scalius/shared/plugins/manifest";
import { parseCustomFieldValidations, type CustomFieldType } from "@scalius/shared/custom-fields";
import { isCustomFieldNamespace } from "@scalius/shared/custom-fields";
import { AppError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { readStoreCurrency } from "../markets";
import { assertBuildable, buildJsonSql, buildObjectTypes } from "./build";
import { ObjectError } from "./errors";
import { planList } from "./index-encoding";
import { restateRecords } from "./records";
import { declaredSlots, growSlots, indexBuilding, missingIndexes, moveSlots, sawObjectType, slotsText, STATE_SLOT, type ObjectSlots } from "./slots";

export type { ObjectTypeView } from "@scalius/shared/plugins/objects";
export type ObjectWriter = { kind: "merchant" } | { kind: "plugin"; pluginId: string };
export const MERCHANT_OBJECT_WRITER: ObjectWriter = Object.freeze({ kind: "merchant" });
export class ObjectRevisionConflictError extends AppError {
  constructor(id: string, expectedRevision: number) {
    super(409, "object_revision_conflict", "This changed while you were editing. Reload it and try again.", { id, expectedRevision });
  }
}
export class ObjectNamespaceError extends AppError {
  constructor(namespace: string) {
    super(403, "object_namespace_forbidden", namespace === OBJECT_MERCHANT_NAMESPACE
      ? "This object type belongs to the merchant." : `This object type belongs to the app ${namespace}; its manifest changes it.`, { namespace });
  }
}
/** Pages a change builds itself before the maintenance drain takes over. */
const PAGES_AT_ONCE = 5;
const iso = (seconds: number) => new Date(Number(seconds) * 1000).toISOString();
const RECORD_COUNT = sql<number>`(SELECT count(*) FROM object_records AS counted WHERE counted.type_id = "object_types"."id")`;
function namespaceOf(writer: ObjectWriter): string {
  const namespace = writer.kind === "merchant" ? OBJECT_MERCHANT_NAMESPACE : writer.pluginId;
  if (!isCustomFieldNamespace(namespace)) throw new ValidationError("Invalid object namespace.");
  return namespace;
}
function assertOwns(writer: ObjectWriter, namespace: string) {
  if (namespaceOf(writer) !== namespace) throw new ObjectNamespaceError(namespace);
}
function resolvedId(value: string): string {
  const handle = parseObjectTypeHandle(value);
  return handle ? objectTypeId(handle.namespace, handle.type) : value;
}
export function presentObjectType(row: ObjectTypeRow, recordCount: number): ObjectTypeView {
  const declaration = objectTypeDeclarationSchema.parse({
    name: row.name, description: row.description ?? undefined, fields: JSON.parse(row.fieldsJson),
    indexes: JSON.parse(row.indexesJson), unique: JSON.parse(row.uniqueJson), display: row.displayField ?? undefined,
    storefront: Boolean(row.storefront), admin: row.admin, handle: Boolean(row.handleEnabled), events: Boolean(row.events),
    ...(row.totalsJson ? { totals: JSON.parse(row.totalsJson) } : {}),
  });
  return { id: row.id, handle: objectTypeHandle(row.namespace, row.type), namespace: row.namespace, type: row.type,
    name: row.name, description: row.description, fields: declaration.fields, indexes: declaration.indexes,
    unique: declaration.unique, display: declaration.display ?? null, storefront: declaration.storefront,
    admin: row.admin, handleEnabled: declaration.handle, events: declaration.events,
    ...(declaration.totals ? { totals: declaration.totals } : {}),
    owner: row.namespace === OBJECT_MERCHANT_NAMESPACE ? "merchant" : "app", recordCount,
    revision: Number(row.revision), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) };
}
/** A type's declaration; an app's may keep totals, which its manifest's own check already read. */
type TypeInput = ObjectTypeInput & Pick<ObjectTypeDeclaration, "totals">;
async function parseType(db: Database, { totals, ...input }: TypeInput) {
  const parsed = objectTypeInputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Check the object type.", {
    issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String), code: "invalid", message: issue.message })),
  });
  const currency = parsed.data.fields.some((field) => field.type === "money" || field.type === "list.money") ? await readStoreCurrency(db) : null;
  const context = currency ? { decimalPlaces: currency.decimalPlaces, currencyCode: currency.code } : { decimalPlaces: 2, currencyCode: "USD" };
  for (const field of parsed.data.fields) {
    const type = field.type === "list.object_reference" ? "list.product_reference"
      : ["customer_reference", "order_reference", "object_reference"].includes(field.type) ? "product_reference" : field.type;
    const validation = parseCustomFieldValidations(type as CustomFieldType, field.validations, objectFieldContext(field, context));
    if (!validation.ok) throw new ValidationError(`${field.name}: ${validation.issue.message}`);
  }
  return { ...parsed.data, ...(totals ? { totals } : {}) };
}
function values(spec: ObjectTypeDeclaration, namespace: string) {
  return { name: spec.name, description: spec.description ?? null, fieldsJson: JSON.stringify(spec.fields),
    indexesJson: JSON.stringify(spec.indexes), uniqueJson: JSON.stringify(spec.unique),
    totalsJson: Object.keys(spec.totals ?? {}).length ? JSON.stringify(spec.totals) : null, displayField: spec.display ?? null,
    storefront: spec.storefront, admin: spec.admin ?? (namespace === OBJECT_MERCHANT_NAMESPACE ? "edit" as const : "none" as const),
    events: spec.events, handleEnabled: spec.handle };
}
export async function listObjectTypes(db: Database): Promise<ObjectTypeView[]> {
  const rows = await db.select({ row: objectTypes, recordCount: RECORD_COUNT }).from(objectTypes)
    .orderBy(asc(objectTypes.name), asc(objectTypes.id)).all();
  return rows.map(({ row, recordCount }) => presentObjectType(row, Number(recordCount ?? 0)));
}
/** `counted: false` for a caller that needs no `recordCount` (it is 0 then): counting reads every record's key. */
export async function getObjectType(db: Database, idOrQualifiedHandle: string, { counted = true } = {}): Promise<ObjectTypeView | null> {
  const found = await db.select({ row: objectTypes, recordCount: counted ? RECORD_COUNT : sql<number>`0` }).from(objectTypes)
    .where(eq(objectTypes.id, resolvedId(idOrQualifiedHandle))).get();
  return found ? presentObjectType(found.row, Number(found.recordCount ?? 0)) : null;
}
async function requireType(db: Database, id: string): Promise<ObjectTypeView> {
  const value = await getObjectType(db, id);
  if (!value) throw new NotFoundError("Object type not found");
  return value;
}
export async function createObjectType(db: Database, input: TypeInput, writer: ObjectWriter = MERCHANT_OBJECT_WRITER): Promise<ObjectTypeView> {
  const namespace = namespaceOf(writer);
  const spec = await parseType(db, input);
  const total = await db.select({ n: count() }).from(objectTypes).get();
  if (Number(total?.n ?? 0) >= OBJECT_TYPES_MAX) throw new AppError(409, "object_limit", `A store holds at most ${OBJECT_TYPES_MAX} object types.`);
  const id = objectTypeId(namespace, spec.type);
  const inserted = await db.insert(objectTypes).values({ id, namespace, type: spec.type, ...values(spec, namespace), slotsJson: slotsText(declaredSlots(spec)) })
    .onConflictDoNothing().returning();
  if (!inserted.length) throw new AppError(409, "object_type_taken", `Object type ${objectTypeHandle(namespace, spec.type)} already exists.`);
  return presentObjectType(inserted[0]!, 0);
}
async function assertFieldTypesKept(db: Database, current: ObjectTypeView, fields: readonly ObjectField[]): Promise<void> {
  if (!current.recordCount) return;
  const changed = fields.filter((field) => {
    const previous = current.fields.find((entry) => entry.key === field.key);
    return previous && (previous.type !== field.type || previous.to !== field.to);
  });
  for (const field of changed) {
    const used = await db.select({ id: objectRecords.id }).from(objectRecords).where(and(eq(objectRecords.typeId, current.id),
      sql`json_extract(${objectRecords.dataJson}, ${`$.${field.key}`}) IS NOT NULL`)).limit(1).get();
    if (used) throw new ValidationError(`Records hold values for ${field.name}: add a new field instead of changing its type.`);
  }
}
/** The statements that change a type, for the caller's one batch; checked first against the records there are. */
async function planTypeUpdate(db: Database, current: ObjectTypeView, spec: ObjectTypeDeclaration, keep?: ReadonlySet<string>) {
  await assertFieldTypesKept(db, current, spec.fields);
  const stored = (await db.select({ slotsJson: objectTypes.slotsJson, buildJson: objectTypes.buildJson }).from(objectTypes).where(eq(objectTypes.id, current.id)).get())!;
  const held = JSON.parse(stored.slotsJson) as ObjectSlots;
  const { slots, added, freed } = moveSlots(held, current, spec, keep);
  if (added.length && current.recordCount) await assertBuildable(db, current.id, spec.fields, slots, added);
  // A unique column that means another set, or none, is emptied now: what it held must not meet other values.
  const holding = (column: typeof objectRecords.u1 | typeof objectRecords.u2) => and(eq(objectRecords.typeId, current.id), isNotNull(column));
  const restated = current.storefront !== spec.storefront || current.events !== spec.events || current.handleEnabled !== spec.handle;
  return [
    // With the slots as read: another update, or an index grown for one, moves them.
    ...holdRows(db, objectTypes, current.id),
    buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${objectTypes} WHERE ${objectTypes.id} = ${current.id} AND ${objectTypes.revision} = ${current.revision})`, TYPE_REVISION_MARKER),
    ...(freed.includes("u1") ? [db.update(objectRecords).set({ u1: null }).where(holding(objectRecords.u1))] : []),
    ...(freed.includes("u2") ? [db.update(objectRecords).set({ u2: null }).where(holding(objectRecords.u2))] : []),
    ...(restated ? [restateRecords(db, current.id, { storefront: spec.storefront, events: spec.events, handleEnabled: spec.handle })] : []),
    db.update(objectTypes).set({
      ...values(spec, current.namespace), slotsJson: slotsText(slots),
      // A record added beside this write says what the type was: the walk states those again, once such writes are over.
      buildJson: buildJsonSql(db, current.id, stored.buildJson, held, slots, restated && registeredSnapshotWrites(db) ? [...added, STATE_SLOT] : added, current.recordCount),
      revision: sql`${objectTypes.revision} + 1`, updatedAt: sql`unixepoch()`,
    }).where(eq(objectTypes.id, current.id)),
  ];
}
const TYPE_REVISION_MARKER = "object_type_revision_conflict";
/** A planned change of types met another one. */
export const isObjectTypeMoved = (error: unknown): boolean => isBatchGuardError(error, TYPE_REVISION_MARKER);
/** The first pages of what types lack; what this leaves undone, or fails at, the maintenance drain goes on with. */
async function buildAtOnce(db: Database, typeId: string): Promise<void> {
  await buildObjectTypes(db, { pages: PAGES_AT_ONCE, writes: Infinity, waits: true }, typeId).catch((error: unknown) => {
    console.warn(`[objects] ${typeId} is built later (${error instanceof Error ? error.name : "error"})`);
  });
}
export async function updateObjectType(
  db: Database, id: string, input: { expectedRevision: number } & Omit<TypeInput, "type">,
  writer: ObjectWriter = MERCHANT_OBJECT_WRITER,
): Promise<ObjectTypeView> {
  const current = await requireType(db, id);
  assertOwns(writer, current.namespace);
  const { expectedRevision, ...rest } = input;
  if (current.revision !== expectedRevision) throw new ObjectRevisionConflictError(current.id, expectedRevision);
  const spec = await parseType(db, { ...rest, type: current.type });
  try {
    await safeBatch(db, await planTypeUpdate(db, current, spec) as never);
  } catch (error) {
    if (isObjectTypeMoved(error)) throw new ObjectRevisionConflictError(current.id, expectedRevision);
    throw error;
  }
  await buildAtOnce(db, current.id);
  return requireType(db, current.id);
}
export async function deleteObjectType(db: Database, id: string, expectedRevision: number, writer: ObjectWriter = MERCHANT_OBJECT_WRITER): Promise<void> {
  const current = await getObjectType(db, id);
  if (!current) return;
  assertOwns(writer, current.namespace);
  const deleted = await db.delete(objectTypes).where(and(eq(objectTypes.id, current.id), eq(objectTypes.revision, expectedRevision))).returning({ id: objectTypes.id });
  if (!deleted.length) throw new ObjectRevisionConflictError(current.id, expectedRevision);
}

export interface AppObjectTypesPlan {
  /** Why the types cannot become what the app declares; nothing is planned then. */
  problems: string[];
  /** For the batch that installs the release, so that its manifest never stands beside another's types. */
  statements: unknown[];
  /** After the batch: the first pages of what is new. */
  build(): Promise<void>;
}
/** What an app's types need to become what a release declares: new ones, changed ones, and those it no longer has. `running`: the version there is, whose lists may be read again. */
export async function planAppObjectTypes(db: Database, pluginId: string, declared: Record<string, ObjectTypeDeclaration>, running: ListReads | null = null): Promise<AppObjectTypesPlan> {
  const kept = running && listIndexes(running);
  const problems: string[] = [];
  const statements: unknown[] = [];
  const changed: string[] = [];
  const namespace = namespaceOf({ kind: "plugin", pluginId });
  const rows = await db.select().from(objectTypes).where(eq(objectTypes.namespace, namespace)).all();
  const existing = new Map(rows.map((row) => [row.type, row]));
  const fresh = Object.keys(declared).filter((type) => !existing.has(type)).length;
  if (fresh) {
    const total = await db.select({ n: count() }).from(objectTypes).get();
    if (Number(total?.n ?? 0) + fresh > OBJECT_TYPES_MAX) return { problems: [`A store holds at most ${OBJECT_TYPES_MAX} object types.`], statements, build: async () => undefined };
  }
  for (const [type, declaration] of Object.entries(declared)) {
    try {
      const spec = await parseType(db, { ...declaration, type });
      const row = existing.get(type);
      if (!row) statements.push(db.insert(objectTypes).values({ id: objectTypeId(namespace, type), namespace, type, ...values(spec, namespace), slotsJson: slotsText(declaredSlots(spec)) }));
      else if (Object.entries(values(spec, pluginId)).some(([key, value]) => row[key as keyof ObjectTypeRow] !== value)) {
        statements.push(...await planTypeUpdate(db, await requireType(db, row.id), spec, kept?.get(type)));
        changed.push(row.id);
      }
    } catch (error) { problems.push(`${objectTypeHandle(pluginId, type)}: ${error instanceof Error ? error.message.slice(0, 200) : "could not be saved"}`); }
  }
  // Removed declarations are listed by the app update's consent screen.
  for (const [type, row] of existing) if (!(type in declared)) statements.push(db.delete(objectTypes).where(eq(objectTypes.id, row.id)));
  return problems.length ? { problems, statements: [], build: async () => undefined } : { problems, statements, build: async () => { for (const id of changed) await buildAtOnce(db, id); } };
}
export async function syncAppObjectTypes(db: Database, pluginId: string, declared: Record<string, ObjectTypeDeclaration>): Promise<string[]> {
  const plan = await planAppObjectTypes(db, pluginId, declared);
  if (plan.problems.length || !plan.statements.length) return plan.problems;
  await safeBatch(db, plan.statements as never);
  await plan.build();
  return [];
}

type ListReads = Pick<PluginManifest, "objects" | "functions" | "storefront">;
/**
 * The indexes the lists a release's checkout functions and buyer pages declare are read through, by type: always plain
 * ones, since a manifest that lists through a unique set alone is refused (`listReadIssues`).
 */
function listIndexes(manifest: ListReads): Map<string, Set<string>> {
  const needed = new Map<string, Set<string>>();
  for (const read of [...manifest.functions, ...manifest.storefront.extensions].flatMap(({ reads }) => reads)) {
    if (!isListRead(read)) continue;
    const declaration = manifest.objects[read.object];
    if (!declaration) continue;
    // Only which index: any value of a field names the same one.
    const where = Object.fromEntries(Object.keys(read.list.where ?? {}).map((field) => [field, "0"]));
    const { index } = planList(declaration, { ...read.list, where }, "1970-01-01T00:00:00Z");
    if (index) needed.set(read.object, (needed.get(read.object) ?? new Set()).add(index));
  }
  return needed;
}
/**
 * An index a release would take from the running version's lists, in words; null: none. Undone, such a release would
 * leave checkout waiting until the store has built the index again, so it is refused.
 */
export function listIndexConflict(running: PluginManifest, release: PluginManifest): string | null {
  for (const [type, reads] of listIndexes(running)) {
    const [from, to] = [running.objects[type]!, release.objects[type]];
    if (!to) continue;
    const typeOf = ({ fields }: ObjectTypeDeclaration, key: string) => fields.find((field) => field.key === key)?.type;
    const retyped = [...reads].filter((id) => id.split("+").some((key) => typeOf(to, key) !== undefined && typeOf(to, key) !== typeOf(from, key)));
    const declared = new Set(to.indexes.map(objectIndexId));
    const beside = [...reads].filter((id) => !declared.has(id));
    const lost = retyped.length ? retyped : declared.size + beside.length > OBJECT_INDEX_COLUMNS.length ? beside : [];
    if (lost.length) {
      const names = lost.map((id) => id.replaceAll("+", " + ")).join(", ");
      return `${running.name} lists its ${type} by ${names} at checkout, and ${release.version} leaves no place for that index while the two versions change over. The version you have goes on. Its developer can release a version between them that stops listing by it, or declares one index less.`;
    }
  }
  return null;
}
/**
 * Before a release goes live: its checkout functions read their lists through indexes the store has built. One that is
 * missing is built beside those the running version reads, a small type's at once; while a large one's lasts this
 * refuses, saying how much is done, and the version there is goes on. So an update never stops a checkout.
 */
export async function prepareAppListIndexes(db: Database, pluginId: string, manifest: PluginManifest, until = "The version you have goes on until it is built; start the new one then."): Promise<void> {
  for (const [type, needed] of listIndexes(manifest)) {
    const id = objectTypeId(pluginId, type);
    const ready = async () => {
      const row = await db.select().from(objectTypes).where(eq(objectTypes.id, id)).get();
      return { row, missing: row ? missingIndexes(row, manifest.objects[type]!, [...needed]) : [] };
    };
    const { row, missing } = await ready();
    if (!row || !missing.length) continue;
    const held = JSON.parse(row.slotsJson) as ObjectSlots;
    const grown = growSlots(held, { fields: JSON.parse(row.fieldsJson), indexes: JSON.parse(row.indexesJson) }, manifest.objects[type]!, [...needed], missing);
    if (!grown) throw new ObjectError("object_index_building", `${type} has four indexes in use, and this release's checkout functions need another (${missing.join(", ").replaceAll("+", " + ")}) before it starts. Release a version first that needs one less.`);
    if (grown.added.length) {
      await assertBuildable(db, id, manifest.objects[type]!.fields, grown.slots, grown.added);
      const records = await db.select({ n: count() }).from(objectRecords).where(eq(objectRecords.typeId, id)).get();
      await db.update(objectTypes).set({ slotsJson: slotsText(grown.slots), buildJson: buildJsonSql(db, id, row.buildJson, held, grown.slots, grown.added, Number(records?.n ?? 0)), revision: sql`${objectTypes.revision} + 1`, updatedAt: sql`unixepoch()` })
        .where(and(eq(objectTypes.id, id), eq(objectTypes.revision, Number(row.revision))));
    }
    await buildAtOnce(db, id);
    const now = await ready();
    if (now.row) sawObjectType(db, id, now.row);
    if (now.row && now.missing.length) throw indexBuilding(now.row, `${manifest.name} ${manifest.version} reads its ${type} at checkout through a new index. ${until}`);
  }
}
