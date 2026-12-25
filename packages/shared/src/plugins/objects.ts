/** Typed records shared by apps, merchant content and the storefront. */
import { z } from "zod";
import {
  CUSTOM_FIELD_TYPES, customFieldWireValue, isCustomFieldEmptyInput, parseCustomFieldValue, parseCustomFieldValidations,
  type CustomFieldCodecContext, type CustomFieldType,
} from "../custom-fields";
import { PLUGIN_ID_PATTERN } from "./ids";
import { PLUGIN_FIELD_KEY_PATTERN, PLUGIN_FIELD_KEY_RULE, PLUGIN_OBJECT_TYPE_PATTERN, PLUGIN_OBJECT_TYPE_RULE } from "./manifest-patterns";
import { OBJECT_STATUSES, type ObjectStatus } from "./object-status";
import { trimCharacter, trimTrailingCharacter } from "../text-scan";

export const OBJECT_MERCHANT_NAMESPACE = "custom";
export const OBJECT_TYPE_ID_PREFIX = "oty_";
/** The manifest's identifier rule (manifest-patterns.ts): object types and field keys are snake_case. */
export const OBJECT_TYPE_PATTERN = PLUGIN_OBJECT_TYPE_PATTERN;
export const OBJECT_FIELD_KEY_PATTERN = PLUGIN_FIELD_KEY_PATTERN;
export const OBJECT_HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;
export const OBJECT_TYPES_MAX = 100;
export const OBJECT_FIELDS_MAX = 40;
export const OBJECT_SECTION_RECORDS_MAX = 24;
export const OBJECT_RECORD_MAX_BYTES = 64 * 1024;
/** One full record plus envelope; list pages share this bounded transport ceiling. */
export const OBJECT_OPERATION_RESPONSE_MAX_BYTES = 128 * 1024;
export { OBJECT_STATUSES, type ObjectStatus };
export const OBJECT_FIELD_TYPES = [...CUSTOM_FIELD_TYPES, "customer_reference", "order_reference"] as const;

export function objectTypeId(namespace: string, type: string): string { return `${OBJECT_TYPE_ID_PREFIX}${namespace}.${type}`; }
export function objectTypeHandle(namespace: string, type: string): string { return `${namespace}.${type}`; }
export function parseObjectTypeHandle(handle: string): { namespace: string; type: string } | null {
  const split = handle.lastIndexOf(".");
  const namespace = handle.slice(0, split);
  const type = handle.slice(split + 1);
  return split > 0 && OBJECT_TYPE_PATTERN.test(type) && (namespace === OBJECT_MERCHANT_NAMESPACE || PLUGIN_ID_PATTERN.test(namespace))
    ? { namespace, type } : null;
}

const validationsSchema = z.object({
  min: z.union([z.string(), z.number()]).nullable().optional(),
  max: z.union([z.string(), z.number()]).nullable().optional(),
  regex: z.string().max(200).nullable().optional(),
  choices: z.array(z.string()).max(128).nullable().optional(),
}).strict();

export const objectFieldSchema = z.object({
  key: z.string().regex(OBJECT_FIELD_KEY_PATTERN, PLUGIN_FIELD_KEY_RULE),
  name: z.string().trim().min(1).max(80),
  type: z.enum(OBJECT_FIELD_TYPES),
  to: z.string().refine((value) => parseObjectTypeHandle(value) !== null, "Use a qualified object type.").optional(),
  required: z.boolean().default(false),
  description: z.string().trim().max(300).optional(),
  validations: validationsSchema.default({}),
  /**
   * The field holds a person's e-mail address or phone number. When the store
   * erases that person, `delete` removes the record and `clear` empties the
   * field: `clear` is for a record whose other fields say nothing about them.
   */
  contact: z.object({ onErase: z.enum(["delete", "clear"]) }).strict().optional(),
}).strict().superRefine((field, context) => {
  const reference = field.type === "object_reference" || field.type === "list.object_reference";
  if (reference !== Boolean(field.to)) context.addIssue({ code: "custom", path: ["to"], message: reference ? "Choose the referenced object type." : "Only object references declare a target type." });
  if (field.contact && field.type !== "single_line_text") context.addIssue({ code: "custom", path: ["contact"], message: "A contact is a single_line_text field." });
  if (field.contact?.onErase === "clear" && field.required) context.addIssue({ code: "custom", path: ["contact", "onErase"], message: "A required field cannot be emptied: use onErase: \"delete\", or leave required out." });
});
export type ObjectField = z.output<typeof objectFieldSchema>;
const fieldKey = z.string().regex(OBJECT_FIELD_KEY_PATTERN, PLUGIN_FIELD_KEY_RULE);
/**
 * One field (`"order_id"`) or up to four in order (`["order_id"]`,
 * `["customer_id", "created_at"]`); a one-field list reads as the field.
 */
const indexSchema = z.union([
  fieldKey,
  z.array(fieldKey).min(1).max(4).refine((keys) => new Set(keys).size === keys.length, "An index names each field once.")
    .transform((keys) => (keys.length === 1 ? keys[0]! : keys)),
]);
/** Totals one type declares, the fields one groups by and the fields it adds up. */
export const OBJECT_TOTALS_MAX = 4;
const OBJECT_TOTAL_FIELDS_MAX = 4;
const totalFields = (what: string) => z.array(fieldKey, { error: (issue) => issue.code === "invalid_type" ? `List the fields ${what}: ["…"].` : undefined })
  .min(1, "Name a field.").max(OBJECT_TOTAL_FIELDS_MAX, `At most ${OBJECT_TOTAL_FIELDS_MAX} fields.`)
  .refine((keys) => new Set(keys).size === keys.length, "Name each field once.");
/**
 * A total the store keeps with the records, in the same write: how many there
 * are and what their `sum` fields add up to, for each combination of values
 * of the `by` fields. Read with `ctx.objects.<type>.totals(name)`, filtered
 * like a query on an index of the same fields: put the field you give a
 * value for first, the one you give a range for next.
 */
const totalSchema = z.object({ by: totalFields("to group by"), sum: totalFields("to add up").optional() }).strict();

const declarationShape = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional(),
  fields: z.array(objectFieldSchema).min(1).max(OBJECT_FIELDS_MAX),
  display: fieldKey.optional(),
  /** Query paths (`ctx.objects.<type>.query`): values for an index's leading fields, then a range or the order on its next one. */
  indexes: z.array(indexSchema).max(4).default([]),
  /** Unique field sets; each one also answers an exact lookup on all its fields, with no index slot of its own. */
  unique: z.array(indexSchema).max(2).default([]),
  handle: z.boolean().default(false),
  storefront: z.boolean().default(false),
  admin: z.enum(["none", "read", "edit"]).optional(),
  events: z.boolean().default(false),
};
function checkDeclaration(value: { fields: ObjectField[]; display?: string; indexes: (string | string[])[]; unique: (string | string[])[] }, context: z.RefinementCtx) {
  const fields = new Map(value.fields.map((field) => [field.key, field]));
  if (fields.size !== value.fields.length) context.addIssue({ code: "custom", path: ["fields"], message: "Each field key appears once." });
  if (value.display && !fields.has(value.display)) context.addIssue({ code: "custom", path: ["display"], message: "Choose a declared display field." });
  for (const kind of ["indexes", "unique"] as const) {
    const seen = new Set<string>();
    value[kind].forEach((index, position) => {
      const keys = typeof index === "string" ? [index] : index;
      const identity = keys.join("\0");
      if (seen.has(identity)) context.addIssue({ code: "custom", path: [kind, position], message: "Declare an index once." });
      seen.add(identity);
      for (const key of keys) {
        const field = fields.get(key);
        if (!field || field.type === "json" || field.type.startsWith("list.")) context.addIssue({ code: "custom", path: [kind, position], message: `${key} must name a scalar or reference field.` });
      }
    });
  }
}
/** Totals are kept under the values of their `by` fields, so those are single values, and never a person's contact. */
function checkTotals(value: { fields: ObjectField[]; totals?: Record<string, { by: string[]; sum?: string[] }> | undefined }, context: z.RefinementCtx) {
  for (const [name, total] of Object.entries(value.totals ?? {})) {
    for (const kind of ["by", "sum"] as const) {
      total[kind]?.forEach((key, position) => {
        const field = value.fields.find((entry) => entry.key === key);
        const message = !field ? `"${key}" is not a field of this type. Its fields: ${value.fields.map((entry) => entry.key).join(", ")}.`
          : kind === "sum" ? (field.type === "integer" || field.type === "money" ? null : `"${key}" is a ${field.type} field: a total adds up integer and money fields.`)
            : field.contact ? `"${key}" is a person's contact, which a total would keep after that person is erased: group by an id instead.`
              : field.type === "json" || field.type.startsWith("list.") ? `"${key}" is a ${field.type} field: group by a field that holds one value.` : null;
        if (message) context.addIssue({ code: "custom", path: ["totals", name, kind, position], message });
      });
    }
  }
}
/** An app's object type. Totals are an app's: a type the merchant makes has none. */
export const objectTypeDeclarationSchema = z.object({
  ...declarationShape,
  totals: z.record(fieldKey, totalSchema).refine((totals) => Object.keys(totals).length <= OBJECT_TOTALS_MAX, `At most ${OBJECT_TOTALS_MAX} totals.`).optional(),
}).strict().superRefine(checkDeclaration).superRefine(checkTotals);
export const objectTypeInputSchema = z.object({ type: z.string().regex(OBJECT_TYPE_PATTERN, PLUGIN_OBJECT_TYPE_RULE), ...declarationShape }).strict().superRefine(checkDeclaration);
export type ObjectTypeDeclaration = z.output<typeof objectTypeDeclarationSchema>;
export type ObjectTypeInput = z.input<typeof objectTypeInputSchema>;

export interface ObjectTypeView {
  id: string;
  handle: string;
  namespace: string;
  type: string;
  name: string;
  description: string | null;
  fields: ObjectField[];
  indexes: Array<string | string[]>;
  unique: Array<string | string[]>;
  display: string | null;
  storefront: boolean;
  admin: "none" | "read" | "edit";
  events: boolean;
  handleEnabled: boolean;
  /** What the store adds up with every write of an app's type; absent: nothing. */
  totals?: ObjectTypeDeclaration["totals"];
  owner: "merchant" | "app";
  recordCount: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface ObjectRecordView {
  id: string;
  typeId: string;
  handle: string | null;
  displayName: string;
  status: ObjectStatus;
  data: Record<string, unknown>;
  position: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Existing codec semantics, with weak references sharing its reference validation. */
function codecType(field: ObjectField): CustomFieldType {
  if (field.type === "list.object_reference") return "list.product_reference";
  if (["customer_reference", "order_reference", "object_reference"].includes(field.type)) return "product_reference";
  return field.type as CustomFieldType;
}
/**
 * How a record's money is read. Below zero is a field's own choice: its `min` says so. No price step holds it: whole taka
 * is what a buyer can pay, which checkout keeps for every amount it takes, and a record holds costs, fees and entries too.
 */
export const objectFieldContext = (field: Pick<ObjectField, "type" | "validations">, { currencyCode, decimalPlaces }: CustomFieldCodecContext): CustomFieldCodecContext =>
  ({ currencyCode, decimalPlaces, signedMoney: field.type.endsWith("money") && Number(field.validations.min ?? 0) < 0 });
export interface ObjectDataIssue { key: string; message: string }
export function prepareObjectData(
  declaration: Pick<ObjectTypeDeclaration, "fields">,
  input: Record<string, unknown>,
  context: CustomFieldCodecContext,
  status: ObjectStatus = "active",
): { ok: true; data: Record<string, unknown> } | { ok: false; issues: ObjectDataIssue[] } {
  const fields = new Map(declaration.fields.map((field) => [field.key, field]));
  const issues: ObjectDataIssue[] = [];
  const data: Record<string, unknown> = {};
  for (const key of Object.keys(input)) if (!fields.has(key)) issues.push({ key, message: "Unknown object field." });
  for (const field of declaration.fields) {
    const type = codecType(field);
    const inputValue = input[field.key] ?? null;
    if (isCustomFieldEmptyInput(inputValue)) {
      if (field.required && status !== "draft") issues.push({ key: field.key, message: "This field is required." });
      continue;
    }
    const codec = objectFieldContext(field, context);
    const validations = parseCustomFieldValidations(type, field.validations, codec);
    if (!validations.ok) { issues.push({ key: field.key, message: validations.issue.message }); continue; }
    const value = parseCustomFieldValue({ type, validations: validations.value }, inputValue, codec);
    if (!value.ok) { issues.push({ key: field.key, message: value.issue.message }); continue; }
    if (value.value === null) {
      if (field.required && status !== "draft") issues.push({ key: field.key, message: "This field is required." });
      continue;
    }
    data[field.key] = type === "money" ? Number(value.value)
      : type === "list.money" ? (JSON.parse(value.value) as string[]).map(Number)
      : customFieldWireValue(type, value.value, context);
  }
  return issues.length ? { ok: false, issues } : { ok: true, data };
}

/**
 * Stored record data as every boundary carries it (the HTTP API, the
 * storefront contract, `ctx.objects`, function reads): money is
 * `{ amountMinor, currency }`, the stored minor units with the store
 * currency beside them.
 */
export function objectDataWire(declaration: Pick<ObjectTypeDeclaration, "fields">, stored: Record<string, unknown>, context: CustomFieldCodecContext): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const field of declaration.fields) {
    const value = stored[field.key];
    if (value === undefined) continue;
    data[field.key] = field.type === "money" ? customFieldWireValue("money", String(value), context)
      : field.type === "list.money" ? customFieldWireValue("list.money", JSON.stringify((value as unknown[]).map(String)), context) : value;
  }
  return data;
}

/** Field types that name a record when its type chooses no display field (the dashboard's "First text field"). */
export const OBJECT_TITLE_FIELD_TYPES: readonly string[] = ["single_line_text", "multi_line_text"];

/**
 * The field whose value names a type's records: its display field, else its
 * first single- or multi-line text field, else none. The one rule for the
 * dashboard's list, heading and references, related-record cards (whose SQL
 * mirrors it in `objects/related.ts`) and storefront entries.
 */
export function objectTitleField(type: { fields: readonly { key: string; type: string }[]; display?: string | null }): string | null {
  if (type.display) return type.fields.some((field) => field.key === type.display) ? type.display : null;
  return type.fields.find((field) => OBJECT_TITLE_FIELD_TYPES.includes(field.type))?.key ?? null;
}

/** A record's name: its title field's text, else its handle, else its id (at most 200 characters). */
export function objectRecordTitle(
  type: { fields: readonly { key: string; type: string }[]; display?: string | null },
  record: { id: string; handle: string | null; data: Record<string, unknown> },
): string {
  const key = objectTitleField(type);
  const value = key ? record.data[key] : undefined;
  const text = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
  return (text || record.handle || record.id).slice(0, 200);
}

export function objectHandleFrom(value: string): string {
  return trimTrailingCharacter(trimCharacter(value.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-"), "-").slice(0, 100), "-") || "record";
}

/** The bounded projection carried by product, order and customer admin detail reads. */
export interface RelatedObjectRecord {
  typeId: string;
  typeHandle: string;
  typeName: string;
  recordId: string;
  displayName: string;
}
