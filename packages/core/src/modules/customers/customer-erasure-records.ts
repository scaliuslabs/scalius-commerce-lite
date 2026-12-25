// A person's e-mail and phone in records (`ctx.objects`): an app writes there
// what a buyer typed to it, and after an erasure nobody can tell it which
// record was theirs. So a field says that it holds a contact and what goes with
// its person (`contact` in objects.ts), and the store looks for the erased one's
// contacts there. The mark stands in the stored type, so the records of an app
// that was removed are found too. A store without such a field reads no record.
import { buildBatchGuard, type Database } from "@scalius/database/client";
import { objectRecords, objectTypes } from "@scalius/database/schema";
import { objectStorageRules } from "@scalius/shared/plugins/app-storage";
import type { ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import { compactPhone } from "@scalius/shared/phone-input";
import { and, asc, eq, gt, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";

// The values were indexed when the app wrote them: a record with one less cannot be refused.
const { recordIndexColumns } = objectStorageRules((_code, message) => { throw new Error(message); });
const PAGE = 5_000;
/** The longest country code: what a number typed without it may lack. */
const COUNTRY_CODE_DIGITS = 3;

type ContactType = { id: string } & Pick<ObjectTypeDeclaration, "fields" | "indexes" | "unique">;

/** The types with a contact field as one scalar, for a statement the erasure sends anyway (`contactTypesOf`). */
export function contactTypesSql(): SQL<string | null> {
  return sql<string | null>`(SELECT json_group_array(json_object('id', marked.id, 'fields', marked.fields_json, 'indexes', marked.indexes_json, 'unique', marked.unique_json))
    FROM ${objectTypes} AS marked WHERE instr(marked.fields_json, '"contact":{') > 0)`;
}

export function contactTypesOf(scalar: string | null | undefined): ContactType[] {
  return (JSON.parse(scalar ?? "[]") as Array<{ id: string; fields: string; indexes: string; unique: string }>)
    .map((type) => ({ id: type.id, fields: JSON.parse(type.fields), indexes: JSON.parse(type.indexes), unique: JSON.parse(type.unique) }));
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
    if (gone.size > 0) statements.push(db.delete(objectRecords).where(of([...gone])));
    const cleared = [...emptied.keys()].filter((id) => !gone.has(id));
    if (cleared.length === 0) continue;
    for (const row of await db.select({ id: objectRecords.id, dataJson: objectRecords.dataJson, revision: objectRecords.revision }).from(objectRecords).where(of(cleared)).all()) {
      const data = Object.fromEntries(Object.entries(JSON.parse(row.dataJson) as Record<string, unknown>).filter(([key]) => !emptied.get(row.id)!.includes(key)));
      const record = and(eq(objectRecords.typeId, type.id), eq(objectRecords.id, row.id));
      statements.push(
        // The app wrote it since the read: the erasure changes nothing and is done again.
        buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${objectRecords} WHERE ${record} AND ${objectRecords.revision} = ${row.revision})`, "CUSTOMER_ERASURE_RECORD_CHANGED"),
        db.update(objectRecords).set({ dataJson: JSON.stringify(data), revision: sql`${objectRecords.revision} + 1`, updatedAt: sql`unixepoch()`, ...recordIndexColumns(type, data) }).where(record),
      );
    }
  }
  return statements;
}
