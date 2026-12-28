// A person's e-mail and phone in records (`ctx.objects`): an app writes there
// what a buyer typed to it, and after an erasure nobody can tell it which
// record was theirs. So a field says that it holds a contact and what goes with
// its person (`contact` in objects.ts), and the store looks for the erased one's
// contacts there. The mark stands in the stored type, so the records of an app
// that was removed are found too. After the commit it looks once more at what
// was written since the read. A store without such a field reads no record.
import { safeBatch, type Database } from "@scalius/database/client";
import { eventOutbox, objectRecords, objectTypes } from "@scalius/database/schema";
import type { ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import { compactPhone } from "@scalius/shared/phone-input";
import { and, asc, eq, gt, gte, or, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { fillSlots, isStoredType, type ObjectSlots, type StoredObjectType } from "../objects";

const PAGE = 5_000;
/** The longest country code: what a number typed without it may lack. */
const COUNTRY_CODE_DIGITS = 3;

type ContactType = { id: string } & StoredObjectType & Pick<ObjectTypeDeclaration, "fields">;

/** The types with a contact field as one scalar, for a statement the erasure sends anyway (`contactTypesOf`). */
export function contactTypesSql(): SQL<string | null> {
  return sql<string | null>`(SELECT json_group_array(json_object('id', marked.id, 'fields', marked.fields_json, 'slots', marked.slots_json,
      'storefront', marked.storefront, 'events', marked.events, 'handles', marked.handle))
    FROM ${objectTypes} AS marked WHERE instr(marked.fields_json, '"contact":{') > 0)`;
}

export function contactTypesOf(scalar: string | null | undefined): ContactType[] {
  return (JSON.parse(scalar ?? "[]") as Array<{ id: string; fields: string; slots: string; storefront: number; events: number; handles: number }>)
    .map((type) => ({ id: type.id, fields: JSON.parse(type.fields), fieldsJson: type.fields, slotsJson: type.slots,
      storefront: Boolean(type.storefront), events: Boolean(type.events), handleEnabled: Boolean(type.handles) }));
}

/**
 * Whether a value is one of the contacts (lower-case e-mail, E.164), however it
 * was typed: "01711-111111", "০১৭১১ ১১১ ১১১" and "+880 1711 111111" are one phone.
 * A number without its country code is matched by its end, since a type of a
 * hundred thousand records cannot be parsed number by number.
 */
function namesContact(value: unknown, contacts: readonly string[]): boolean {
  if (typeof value !== "string") return false;
  if (value.includes("@")) return contacts.includes(value.trim().toLowerCase());
  const typed = compactPhone(value);
  if (!/^\+?\d{7,}$/.test(typed)) return false;
  if (typed.startsWith("+")) return contacts.includes(typed);
  const national = typed.replace(/^0+/, "");
  return national.length >= 7 && contacts.some((contact) => contact.startsWith("+") && contact.endsWith(national) && contact.length - 1 - national.length <= COUNTRY_CODE_DIGITS);
}

/** The records of a type whose `field` names one of the contacts. */
async function recordsOf(db: Database, typeId: string, field: string, contacts: readonly string[]): Promise<string[]> {
  const value = sql<string | null>`json_extract(${objectRecords.dataJson}, ${`$.${field}`})`;
  const found: string[] = [];
  for (let after = ""; ;) {
    const rows = await db.select({ id: objectRecords.id, value }).from(objectRecords)
      .where(and(eq(objectRecords.typeId, typeId), gt(objectRecords.id, after))).orderBy(asc(objectRecords.id)).limit(PAGE).all();
    found.push(...rows.filter((row) => namesContact(row.value, contacts)).map((row) => row.id));
    if (rows.length < PAGE) return found;
    after = rows.at(-1)!.id;
  }
}

/** For the erasure's batch: each record that names the person goes, or loses only the field, as its type says. */
export async function eraseRecordContacts(db: Database, types: readonly ContactType[], contacts: readonly string[]) {
  if (contacts.length === 0) return [];
  const statements: unknown[] = [];
  for (const type of types) {
    const gone = new Set<string>();
    const emptied = new Map<string, string[]>();
    for (const field of type.fields) {
      if (!field.contact) continue;
      for (const id of await recordsOf(db, type.id, field.key, contacts)) {
        if (field.contact.onErase === "delete") gone.add(id);
        else emptied.set(id, [...emptied.get(id) ?? [], field.key]);
      }
    }
    const of = (ids: string[]) => and(eq(objectRecords.typeId, type.id), inJsonArray(objectRecords.id, ids));
    // An app may have made the phone the record's id: what waits to be told of it goes too. `object.deleted` alone names it once more, so whoever keeps a copy can erase it.
    if (gone.size > 0) statements.push(
      db.delete(eventOutbox).where(and(eq(eventOutbox.resourceType, "object"), inJsonArray(eventOutbox.resourceId, [...gone]), sql`json_extract(${eventOutbox.data}, '$.objectType') = ${type.id}`)),
      db.delete(objectRecords).where(of([...gone])),
    );
    const cleared = [...emptied.keys()].filter((id) => !gone.has(id));
    if (cleared.length === 0) continue;
    for (const row of await db.select({ id: objectRecords.id, dataJson: objectRecords.dataJson, revision: objectRecords.revision }).from(objectRecords).where(of(cleared)).all()) {
      const data = Object.fromEntries(Object.entries(JSON.parse(row.dataJson) as Record<string, unknown>).filter(([key]) => !emptied.get(row.id)!.includes(key)));
      // Its values were indexed when the app wrote them. One a slot still being built cannot take stays outside it
      // (build.ts stands still there), and a unique set holds what it held, or nothing once a field of it is gone: no
      // index ever holds up an erasure.
      const { columns } = fillSlots(type, data, new Set());
      const slots = JSON.parse(type.slotsJson) as ObjectSlots;
      const lost = (index: string | undefined) => index !== undefined && emptied.get(row.id)!.some((field) => index.split("+").includes(field));
      // Only as it was read, and its type too: what the app wrote or changed since is found by the look after the commit
      // (eraseLateRecordContacts).
      statements.push(db.update(objectRecords).set({
        dataJson: JSON.stringify(data), revision: row.revision + 1, updatedAt: sql`unixepoch()`, k1: columns.k1, k2: columns.k2, k3: columns.k3, k4: columns.k4, totalsJson: columns.totalsJson,
        u1: lost(slots.u1) ? null : sql`${objectRecords.u1}`, u2: lost(slots.u2) ? null : sql`${objectRecords.u2}`,
      }).where(and(eq(objectRecords.typeId, type.id), eq(objectRecords.id, row.id), eq(objectRecords.revision, row.revision), isStoredType(type.id, type))));
    }
  }
  return statements;
}

/**
 * What an app wrote between the erasure's read and its commit. Nothing leads to it later, not even a
 * repeat: the contacts are gone from the customer and the orders. So the types written since `readAt` are
 * searched once more, and again if the app writes the same record meanwhile. So are those an update of the app changed
 * since. One statement when nothing was written.
 */
export async function eraseLateRecordContacts(db: Database, { types, contacts, readAt }: { types: readonly ContactType[]; contacts: readonly string[]; readAt: number }): Promise<void> {
  if (types.length === 0 || contacts.length === 0) return;
  for (let look = 0; look < 3; look += 1) {
    const written = await db.select({ id: objectTypes.id }).from(objectTypes)
      .where(and(inJsonArray(objectTypes.id, types.map((type) => type.id)), or(gte(objectTypes.updatedAt, readAt),
        sql`EXISTS (SELECT 1 FROM ${objectRecords} WHERE ${objectRecords.typeId} = ${objectTypes.id} AND ${objectRecords.updatedAt} >= ${readAt})`))).all();
    if (written.length === 0) return;
    const now = await db.select({ types: contactTypesSql() }).from(sql`(SELECT 1) AS now`).get();
    const statements = await eraseRecordContacts(db, contactTypesOf(now?.types).filter((type) => written.some((row) => row.id === type.id)), contacts);
    if (statements.length === 0) return;
    await safeBatch(db, statements as Parameters<typeof safeBatch>[1]);
  }
}
