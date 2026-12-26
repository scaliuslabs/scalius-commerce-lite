import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { encodeIndexTuple, indexPrefixUpperBound } from "./index-encoding";
import { OBJECT_TITLE_FIELD_TYPES, type RelatedObjectRecord } from "@scalius/shared/plugins/objects";

export const RELATED_OBJECTS_LIMIT = 25;

/**
 * `objectTitleField()` in SQL: the display field, else the first single- or
 * multi-line text field. The type names are code constants, written inline so
 * the detail read it folds into binds no more parameters.
 */
const titleField = sql`COALESCE(related_type.display_field, (SELECT json_extract(title_field.value, '$.key')
  FROM json_each(related_type.fields_json) AS title_field
  WHERE json_extract(title_field.value, '$.type') IN (${sql.raw(OBJECT_TITLE_FIELD_TYPES.map((type) => `'${type}'`).join(", "))})
  ORDER BY title_field.id LIMIT 1))`;

/**
 * The field an index column leads with: `slots_json` names a column's index by its fields, joined by `+`. An index still
 * being built leads with nothing: its column may hold what an earlier one left.
 */
export function objectIndexFieldSql(type: { slotsJson: SQLWrapper; buildJson: SQLWrapper }, slot: number): SQL {
  return sql`(SELECT substr(CAST(object_slot.value AS TEXT), 1, CAST(instr(CAST(object_slot.value AS TEXT) || '+', '+') AS int) - 1) FROM json_each(${type.slotsJson}) AS object_slot
    WHERE object_slot.key = ${sql.raw(`'k${slot + 1}'`)} AND instr(COALESCE(${type.buildJson}, ''), ${sql.raw(`'"k${slot + 1}"'`)}) = 0)`;
}

/** Fold into the resource's existing read; unused types never read records. */
export function relatedObjectsJson(resource: "product" | "order" | "customer", id: string): SQL<string | null> {
  const encoded = encodeIndexTuple([id], [resource]);
  const upper = indexPrefixUpperBound(encoded);
  const slots = [1, 2, 3, 4].map((slot) => {
    const field = objectIndexFieldSql({ slotsJson: sql.raw("related_type.slots_json"), buildJson: sql.raw("related_type.build_json") }, slot - 1);
    const column = sql.raw(`related_record.k${slot}`);
    return sql`SELECT entry FROM (SELECT json_object(
        'typeId', related_type.id,
        'typeHandle', related_type.namespace || '.' || related_type.type,
        'typeName', related_type.name,
        'recordId', related_record.id,
        'displayName', COALESCE(NULLIF(TRIM(CAST(json_extract(related_record.data_json, '$.' || ${titleField}) AS TEXT)), ''), related_record.handle, related_record.id)
      ) AS entry
      FROM object_types AS related_type CROSS JOIN object_records AS related_record
      WHERE related_type.admin <> 'none' AND EXISTS (
        SELECT 1 FROM json_each(related_type.fields_json) AS related_field
        WHERE json_extract(related_field.value, '$.type') = ${`${resource}_reference`}
          AND json_extract(related_field.value, '$.key') = ${field}
      ) AND related_record.type_id = related_type.id
        AND ${column} >= ${encoded} AND ${column} < ${upper}
      LIMIT ${RELATED_OBJECTS_LIMIT}
    ) AS ${sql.raw(`related_slot_${slot}`)}`;
  });
  return sql<string | null>`(SELECT '[' || group_concat(related_rows.entry, ',') || ']' FROM (
    ${sql.join(slots, sql` UNION `)}
    LIMIT ${RELATED_OBJECTS_LIMIT}
  ) AS related_rows)`;
}

/** SQL builds this small projection; no app record data leaves the detail read. */
export function parseRelatedObjects(value: string | null | undefined): RelatedObjectRecord[] {
  return value ? JSON.parse(value) as RelatedObjectRecord[] : [];
}
