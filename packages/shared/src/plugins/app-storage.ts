// What an app may keep (`ctx.objects`, `ctx.kv`): the sizes, ids, keys and
// index values its storage takes. The platform's stores and the test kit
// (`createPluginTestHarness`) check a write with these same functions, so a
// test never passes a write the platform refuses. Each side says how to
// refuse: an error of its own, with the code and words given here.
import { trimTrailingCharacter } from "../text-scan";
import type { AppErrorCode, ObjectErrorCode } from "./app-errors";
import type { ResolvedListRead } from "./function-reads";
import { customFieldMoney, isCustomFieldMoney, type CustomFieldCodecContext } from "../custom-fields";
import { base64UrlToText, textToBase64Url } from "../base64url";
import { OBJECT_RECORD_MAX_BYTES, prepareObjectData, type ObjectField, type ObjectTypeDeclaration } from "./objects";

/** Operations in one atomic `objects.batch`. */
export const OBJECT_BATCH_MAX_OPS = 25;
const OBJECT_RECORD_ID_MAX_LENGTH = 128;
/** Longest UTF-8 string one indexed field may hold. */
const OBJECT_INDEX_STRING_MAX_BYTES = 256;
/** Longest encoded tuple (bytes; the hex column is twice this). */
const OBJECT_INDEX_TUPLE_MAX_BYTES = 1024;
/** The columns of `object_records` a type's declared indexes and unique sets fill, in declared order. */
export const OBJECT_INDEX_COLUMNS = ["k1", "k2", "k3", "k4"] as const;
export const OBJECT_UNIQUE_COLUMNS = ["u1", "u2"] as const;
/** Rows of kept totals one `ctx.objects.<type>.totals` call adds up, and groups it answers: past either it is refused, never cut. */
export const OBJECT_TOTALS_ROWS_MAX = 10_000;
export const OBJECT_TOTALS_GROUPS_MAX = 500;

const PLUGIN_KV_KEY_MAX_LENGTH = 256;
const PLUGIN_KV_VALUE_MAX_BYTES = 64 * 1024;
/** Encrypted text is longer than what it holds, and must fit the same row. */
const PLUGIN_KV_SECRET_MAX_BYTES = 32 * 1024;
const PLUGIN_KV_MAX_TTL_SECONDS = 365 * 24 * 60 * 60;
/** Keys one `kv.list` answers. */
export const PLUGIN_KV_LIST_LIMIT = 1000;

export type IndexScalar = string | number | boolean | null;
type RefuseStorage<Code extends AppErrorCode> = (code: Code, message: string) => never;
type ObjectColumn = (typeof OBJECT_INDEX_COLUMNS)[number] | (typeof OBJECT_UNIQUE_COLUMNS)[number];

/** Filters by field, as the caller gave them. */
export type ObjectWhere = Record<string, unknown>;

/** The encodings from `gte` up to, and without, `lt`. */
export interface IndexRange { gte: string; lt: string }

/** How a query finds its records: by id, or through one index column. */
export interface ObjectQueryPlan {
  /** Null: every record of the type, by id. The place the declaration gives the index; the store keeps its own (`index`). */
  column: ObjectColumn | null;
  /** The index by what it holds (`objectIndexId`), and whether it is a unique set. */
  index: string | null;
  unique: boolean;
  /** The one encoding that matches, or the range that does; both null: every record. */
  equals: string | null;
  range: IndexRange | null;
  /** Whether the column orders the page (else the record id). */
  ordered: boolean;
  /** What a cursor belongs to: the column, its values and the order. */
  fingerprint: string;
}

/** What one record adds to one total: under which key, and its amounts. */
export interface RecordTotal { t: string; k: string; by: IndexScalar[]; s1: number; s2: number; s3: number; s4: number }
/** One group of a kept total; amounts as text where a driver would round them. */
export interface StoredTotal { by: IndexScalar[]; n: string | number; s: Array<string | number> }
export interface ObjectTotalsPlan { id: string; by: string[]; sum: string[]; groupBy: string[] | null; range: IndexRange | null }
export interface ObjectTotalsRow { key: Record<string, unknown>; count: number; sums: Record<string, unknown> }

export const indexFields = (entry: string | readonly string[]): string[] => (typeof entry === "string" ? [entry] : [...entry]);

/** An index or unique set is known by its fields, not by its place: one that only moved in a declaration is the same. */
export const objectIndexId = (entry: string | readonly string[]): string => indexFields(entry).join("+");
/**
 * A total is known by what it adds up, not by its name or place: an update
 * that keeps the definition keeps its rows, and a changed one shares none.
 */
export const objectTotalId = (total: { by: readonly string[]; sum?: readonly string[] | undefined }): string => `${total.by.join("+")}:${(total.sum ?? []).join("+")}`;

/**
 * The exclusive upper bound of every encoding that starts with `prefixHex`:
 * hex digits all sort below `g` in every collation.
 */
export function indexPrefixUpperBound(prefixHex: string): string {
  return `${prefixHex}g`;
}

const BOUNDS = ["gte", "gt", "lte", "lt"] as const;
type Range = Partial<Record<(typeof BOUNDS)[number], unknown>>;
const isRange = (value: unknown): value is Range => typeof value === "object" && value !== null && BOUNDS.some((bound) => bound in value);

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

interface ObjectCursor { f: string; s: string | null; i: string }

// Order-preserving tuple encoding for the storage indexes.
//
// Each component is tagged (null < false < true < number < string) and
// self-delimiting: numbers are 8 bytes of IEEE 754 with the sign handled so
// byte order equals numeric order, strings are UTF-8 with 0x00 escaped as
// 0x00 0xFF and terminated by 0x00 0x01. The tuple is stored as lowercase hex,
// so comparisons, prefix ranges and ORDER BY agree byte-for-byte on D1,
// TursoDB and PostgreSQL whatever the column collation: every character is one
// of [0-9a-f], which sort identically in all of them.

const TAG_NULL = 0x01;
const TAG_FALSE = 0x02;
const TAG_TRUE = 0x03;
const TAG_NUMBER = 0x04;
const TAG_STRING = 0x05;

const encoder = new TextEncoder();

function pushNumber(value: number, out: number[]): void {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Object.is(value, -0) ? 0 : value);
  const bytes = new Uint8Array(view.buffer);
  if (bytes[0]! & 0x80) {
    for (let index = 0; index < 8; index += 1) bytes[index] = ~bytes[index]! & 0xff;
  } else {
    bytes[0] = bytes[0]! ^ 0x80;
  }
  out.push(...bytes);
}

function toHex(bytes: readonly number[]): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** The checks of a record write (`ctx.objects`), and the index columns it fills. */
export function objectStorageRules(refuse: RefuseStorage<ObjectErrorCode>) {
  function pushString(value: string, field: string, out: number[]): void {
    const bytes = encoder.encode(value);
    if (bytes.length > OBJECT_INDEX_STRING_MAX_BYTES) {
      refuse(
        "object_invalid_index_value",
        `Indexed field "${field}" holds more than ${OBJECT_INDEX_STRING_MAX_BYTES} bytes.`,
      );
    }
    for (const byte of bytes) {
      if (byte === 0x00) out.push(0x00, 0xff);
      else out.push(byte);
    }
    out.push(0x00, 0x01);
  }

  /** The scalar an indexed field holds; objects and arrays are refused. */
  function indexScalar(value: unknown, field: string): IndexScalar {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        refuse("object_invalid_index_value", `Indexed field "${field}" must be a finite number.`);
      }
      return value;
    }
    refuse(
      "object_invalid_index_value",
      `Indexed field "${field}" must be a string, number, boolean or null.`,
    );
  }

  function pushComponent(value: IndexScalar, field: string, out: number[]): void {
    if (value === null) out.push(TAG_NULL);
    else if (value === false) out.push(TAG_FALSE);
    else if (value === true) out.push(TAG_TRUE);
    else if (typeof value === "number") {
      out.push(TAG_NUMBER);
      pushNumber(value, out);
    } else {
      out.push(TAG_STRING);
      pushString(value, field, out);
    }
  }

  /** Lowercase hex of the encoded tuple; `fields` name the components for error messages. */
  function encodeIndexTuple(values: readonly IndexScalar[], fields: readonly string[]): string {
    const bytes: number[] = [];
    values.forEach((value, index) => pushComponent(value, fields[index] ?? `#${index}`, bytes));
    if (bytes.length > OBJECT_INDEX_TUPLE_MAX_BYTES) {
      refuse(
        "object_invalid_index_value",
        `The indexed values of ${fields.join(", ")} are longer than ${OBJECT_INDEX_TUPLE_MAX_BYTES} bytes together.`,
      );
    }
    return toHex(bytes);
  }

  function requireRecordId(id: unknown): string {
    if (typeof id !== "string" || id.length < 1 || id.length > OBJECT_RECORD_ID_MAX_LENGTH || /\p{Cc}/u.test(id)) {
      refuse("object_invalid_id", `Record ids are 1 to ${OBJECT_RECORD_ID_MAX_LENGTH} printable characters.`);
    }
    return id;
  }

  function requireRecord(record: unknown): { data: Record<string, unknown>; json: string } {
    if (typeof record !== "object" || record === null || Array.isArray(record)) {
      refuse("object_invalid", "A record is a plain JSON object.");
    }
    let json: string;
    try {
      json = JSON.stringify(record);
    } catch {
      refuse("object_invalid", "A record must be JSON-serializable.");
    }
    if (new TextEncoder().encode(json).byteLength > OBJECT_RECORD_MAX_BYTES) {
      refuse("object_record_too_large", `A record is at most ${OBJECT_RECORD_MAX_BYTES} bytes of JSON.`);
    }
    return { data: JSON.parse(json) as Record<string, unknown>, json };
  }

  /** Decimal text sorts exactly, including fractions too precise for a JS number. */
  function indexedValue(declaration: Pick<ObjectTypeDeclaration, "fields">, field: string, value: unknown): IndexScalar {
    const type = declaration.fields.find((entry) => entry.key === field)?.type;
    if (type !== "decimal" || value === undefined || value === null) return indexScalar(value, field);
    const text = String(value);
    if (!/^-?\d+(?:\.\d+)?$/.test(text)) refuse("object_invalid_index_value", `${field} must be a decimal.`);
    const negative = text.startsWith("-");
    const [whole = "0", fraction = ""] = text.replace(/^-/, "").split(".");
    const combined = whole + fraction;
    const leading = combined.match(/^0*/)?.[0].length ?? 0;
    const digits = trimTrailingCharacter(combined.slice(leading), "0");
    if (!digits) return "1";
    const exponent = 10000 + whole.length - leading;
    const ordered = negative ? [...digits].map((digit) => String(9 - Number(digit))).join("") : digits;
    return `${negative ? "0" : "2"}${String(negative ? 20000 - exponent : exponent).padStart(5, "0")}${ordered}${negative ? ":" : "!"}`;
  }

  /** The generic index and unique columns of one record under a declaration. */
  function recordIndexColumns(declaration: Pick<ObjectTypeDeclaration, "fields" | "indexes" | "unique">, data: Record<string, unknown>) {
    const columns: Record<string, string | null> = { k1: null, k2: null, k3: null, k4: null, u1: null, u2: null };
    declaration.indexes.forEach((entry, index) => {
      const fields = indexFields(entry);
      columns[OBJECT_INDEX_COLUMNS[index]!] = encodeIndexTuple(fields.map((field) => indexedValue(declaration, field, data[field])), fields);
    });
    declaration.unique.forEach((entry, index) => {
      const fields = indexFields(entry);
      const values = fields.map((field) => indexedValue(declaration, field, data[field]));
      // A record missing any unique field is exempt, as SQL NULLs are distinct.
      columns[OBJECT_UNIQUE_COLUMNS[index]!] = values.some((value) => value === null) ? null : encodeIndexTuple(values, fields);
    });
    return columns;
  }

  /** What a record adds to each total its type declares, or null; two names for one definition are one total. */
  function recordTotals(declaration: Pick<ObjectTypeDeclaration, "fields" | "totals">, data: Record<string, unknown>): RecordTotal[] | null {
    const totals = Object.values(declaration.totals ?? {});
    if (!totals.length) return null;
    return [...new Map(totals.map((total) => {
      const amount = (at: number) => {
        const field = total.sum?.[at] ?? "";
        const value = data[field] ?? 0;
        // A run of the version before an update may still write what the field held then.
        if (!Number.isSafeInteger(value)) refuse("object_invalid", `${field} is added up, so it holds a whole number.`);
        return value as number;
      };
      const id = objectTotalId(total);
      return [id, {
        t: id, k: encodeIndexTuple(total.by.map((field) => indexedValue(declaration, field, data[field])), total.by),
        by: total.by.map((field) => (data[field] ?? null) as IndexScalar), s1: amount(0), s2: amount(1), s3: amount(2), s4: amount(3),
      }];
    })).values()];
  }

  /** A bound or a money value as the index stores it: read by the field's own codec, so a day that does not exist is refused. */
  function storedValue(field: ObjectField, value: unknown, context: CustomFieldCodecContext, what: string): IndexScalar {
    // A bare whole number (a query-string filter) is minor units of the store currency.
    const input = field.type === "money" && !isCustomFieldMoney(value) && /^-?\d{1,16}$/.test(String(value)) ? customFieldMoney(Number(value), context) : value;
    const { min } = field.validations;
    const checked = prepareObjectData({ fields: [{ ...field, required: false, validations: field.type === "money" && Number(min ?? 0) < 0 ? { min } : {} }] }, { [field.key]: input }, context);
    if (!checked.ok) return refuse("object_invalid", `${what}: ${checked.issues[0]!.message}`);
    if (checked.data[field.key] === undefined) return refuse("object_invalid", `${what}: give a value.`);
    return checked.data[field.key] as IndexScalar;
  }

  /**
   * `where` as the index compares it. Money is `{ amountMinor, currency }` or
   * its minor units; every bound of a range is read as a value of its field.
   */
  function storedWhere(declaration: Pick<ObjectTypeDeclaration, "fields">, where: unknown, context: CustomFieldCodecContext): ObjectWhere {
    if (typeof where !== "object" || where === null || Array.isArray(where)) refuse("object_unindexed_query", "where is an object of field values.");
    return Object.fromEntries(Object.entries(where as ObjectWhere).map(([key, value]) => {
      const field = declaration.fields.find((entry) => entry.key === key);
      if (!field) return [key, value];
      if (!isRange(value)) return [key, field.type === "money" && value !== null && value !== undefined ? storedValue(field, value, context, key) : value];
      const stray = Object.keys(value).find((bound) => !BOUNDS.includes(bound as never));
      if (stray !== undefined) refuse("object_unindexed_query", `${key}: a range takes gte, gt, lte and lt, not ${stray}.`);
      if (field.type === "boolean") refuse("object_unindexed_query", `${key} is true or false: give the value, not a range.`);
      const bounds = Object.entries(value).filter(([, bound]) => bound !== undefined);
      if (!bounds.length) refuse("object_invalid", `${key}: a range needs a gte, gt, lte or lt.`);
      return [key, Object.fromEntries(bounds.map(([bound, at]) => [bound, storedValue(field, at, context, `${key}.${bound}`)]))];
    }));
  }

  /**
   * The encodings a stored `where` matches in a tuple of `fields`: values for
   * its first fields, then at most one range, on the next. Null when it does not fit.
   */
  function tupleRange(declaration: Pick<ObjectTypeDeclaration, "fields">, fields: readonly string[], where: ObjectWhere): (IndexRange & { prefix: string; fixed: number; ranged: boolean }) | null {
    const keys = Object.keys(where);
    const ranges = keys.filter((key) => isRange(where[key]));
    const fixed = fields.slice(0, keys.length - ranges.length);
    if (keys.length > fields.length || ranges.length > 1 || fixed.some((field) => !keys.includes(field) || ranges.includes(field))) return null;
    const values = fixed.map((field) => indexedValue(declaration, field, where[field]));
    const prefix = encodeIndexTuple(values, fixed);
    const at = { prefix, fixed: fixed.length, ranged: ranges.length > 0 };
    if (!at.ranged) return { ...at, gte: prefix, lt: indexPrefixUpperBound(prefix) };
    const next = fields[fixed.length]!;
    if (next !== ranges[0]) return null;
    const bound = (value: unknown) => encodeIndexTuple([...values, indexedValue(declaration, next, value)], [...fixed, next]);
    const { gte, gt, lte, lt } = where[next] as Range;
    // Past null, the first tag: a record without a value is in no range.
    const lower = [`${prefix}02`, ...gte === undefined ? [] : [bound(gte)], ...gt === undefined ? [] : [indexPrefixUpperBound(bound(gt))]];
    const upper = [indexPrefixUpperBound(prefix), ...lt === undefined ? [] : [bound(lt)], ...lte === undefined ? [] : [indexPrefixUpperBound(bound(lte))]];
    return { ...at, gte: lower.sort().at(-1)!, lt: upper.sort()[0]! };
  }

  /**
   * The declared index a query uses: values for an index's leading fields,
   * then at most one range or the order, on its next field. A unique set also
   * answers an exact lookup on all of its fields (its `u` column, no index
   * slot of its own). Anything else is refused, never scanned. `where` is stored (`storedWhere`).
   */
  function planQuery(declaration: Pick<ObjectTypeDeclaration, "fields" | "indexes" | "unique">, where: ObjectWhere = {}, orderBy?: { field: string }): ObjectQueryPlan {
    const order = orderBy?.field === "id" ? undefined : orderBy?.field;
    const plan = (column: ObjectColumn | null, index: string | null, found: Pick<ObjectQueryPlan, "equals" | "range">, ordered = false): ObjectQueryPlan => ({
      column, index, unique: column?.startsWith("u") ?? false, ...found, ordered, fingerprint: `${index ?? "id"}:${fnv1a(found.equals ?? `${found.range?.gte}-${found.range?.lt}`)}:${orderBy?.field ?? ""}`,
    });
    if (Object.keys(where).length === 0 && order === undefined) return plan(null, null, { equals: null, range: null });
    for (const [slot, entry] of declaration.indexes.entries()) {
      const fields = indexFields(entry);
      const at = tupleRange(declaration, fields, where);
      if (!at || (at.ranged && orderBy?.field === "id")) continue;
      const exact = at.fixed === fields.length;
      if (order !== undefined && (exact ? !fields.includes(order) : fields[at.fixed] !== order)) continue;
      return plan(OBJECT_INDEX_COLUMNS[slot]!, objectIndexId(entry), exact ? { equals: at.prefix, range: null } : { equals: null, range: { gte: at.gte, lt: at.lt } }, !exact && (at.ranged || order !== undefined));
    }
    // A unique set leaves out records missing any of its fields, so it answers
    // only an exact lookup with every value given.
    for (const [slot, entry] of declaration.unique.entries()) {
      const fields = indexFields(entry);
      const at = tupleRange(declaration, fields, where);
      if (!at || at.fixed !== fields.length || fields.some((field) => where[field] === null || where[field] === undefined) || (order !== undefined && !fields.includes(order))) continue;
      return plan(OBJECT_UNIQUE_COLUMNS[slot]!, objectIndexId(entry), { equals: at.prefix, range: null });
    }
    const declared = [
      ...declaration.indexes.map((entry) => indexFields(entry).join("+")),
      ...declaration.unique.map((entry) => `unique ${indexFields(entry).join("+")}`),
    ].join(", ") || "none";
    return refuse("object_unindexed_query", `Query by values of the leading fields of a declared index, then at most one range, on its next field, which also orders the page (declared indexes: ${declared}).`);
  }

  /** A checkout function's list read (`reads` with `list`) as a query: from the run's clock on when it says so. */
  function planList(declaration: Pick<ObjectTypeDeclaration, "fields" | "indexes" | "unique">, { where, orderBy, direction, from }: ResolvedListRead, now: string): ObjectQueryPlan {
    const type = declaration.fields.find((field) => field.key === orderBy)?.type;
    const clock = from === "now" && orderBy && !(orderBy in where) ? { [orderBy]: { [direction === "desc" ? "lte" : "gte"]: type === "integer" ? Date.parse(now) : now } } : {};
    return planQuery(declaration, { ...where, ...clock }, orderBy ? { field: orderBy } : undefined);
  }

  /** Which kept rows a `totals` call adds up. `where` is stored (`storedWhere`). */
  function planTotals(declaration: Pick<ObjectTypeDeclaration, "fields" | "totals">, name: unknown, where: ObjectWhere = {}, groupBy?: unknown): ObjectTotalsPlan {
    const declared = declaration.totals ?? {};
    if (typeof name !== "string" || !Object.hasOwn(declared, name)) {
      return refuse("object_undeclared_total", `The type declares no total "${String(name)}" (declared: ${Object.keys(declared).join(", ") || "none"}).`);
    }
    const total = declared[name]!;
    const range = tupleRange(declaration, total.by, where);
    if (!range) {
      return refuse("object_unindexed_query", `The total ${name} is kept by ${total.by.join(", ")}, in that order: where takes values for the first of them, then at most one range, on the next. To read a span of days by account, declare by: ["day", "account"].`);
    }
    if (groupBy !== undefined && (!Array.isArray(groupBy) || groupBy.length < 1 || new Set(groupBy).size !== groupBy.length || groupBy.some((field) => !total.by.includes(field)))) {
      return refuse("object_unindexed_query", `groupBy lists fields the total ${name} is kept by, each once: ${total.by.join(", ")}.`);
    }
    return { id: objectTotalId(total), by: total.by, sum: total.sum ?? [], groupBy: groupBy as string[] | undefined ?? null, range: Object.keys(where).length ? { gte: range.gte, lt: range.lt } : null };
  }

  /** The rows added up to the groups asked for, exactly: too many, or a sum no number holds, is refused. */
  function addTotals(declaration: Pick<ObjectTypeDeclaration, "fields">, plan: ObjectTotalsPlan, rows: readonly StoredTotal[], context: Pick<CustomFieldCodecContext, "currencyCode">): ObjectTotalsRow[] {
    const tooWide = (what: string) => refuse("object_totals_too_wide", `${what}: narrow where, or declare a total by fewer fields.`);
    if (rows.length > OBJECT_TOTALS_ROWS_MAX) tooWide(`The total adds up more than ${OBJECT_TOTALS_ROWS_MAX} rows`);
    const group = plan.groupBy ?? [];
    const groups = new Map<string, { by: IndexScalar[]; n: number; sums: bigint[] }>();
    if (!plan.groupBy) groups.set("", { by: [], n: 0, sums: plan.sum.map(() => 0n) });
    for (const row of rows) {
      const by = group.map((field) => row.by[plan.by.indexOf(field)] ?? null);
      const key = encodeIndexTuple(by.map((value, index) => indexedValue(declaration, group[index]!, value)), group);
      let found = groups.get(key);
      if (!found) {
        if (groups.size >= OBJECT_TOTALS_GROUPS_MAX) tooWide(`The total has more than ${OBJECT_TOTALS_GROUPS_MAX} groups`);
        groups.set(key, found = { by, n: 0, sums: plan.sum.map(() => 0n) });
      }
      found.n += Number(row.n);
      found.sums = found.sums.map((sum, index) => sum + BigInt(row.s[index] ?? 0));
    }
    const money = (field: string) => declaration.fields.find((entry) => entry.key === field)?.type === "money";
    const wire = (field: string, value: IndexScalar) => (money(field) && value !== null ? customFieldMoney(Number(value), context) : value);
    return [...groups].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, { by, n, sums }]) => ({
      key: Object.fromEntries(group.map((field, index) => [field, wire(field, by[index]!)])),
      count: n,
      sums: Object.fromEntries(plan.sum.map((field, index) => {
        const sum = Number(sums[index]);
        if (!Number.isSafeInteger(sum)) refuse("object_totals_too_wide", `The sum of ${field} is past ${Number.MAX_SAFE_INTEGER}, the largest whole number kept exact: narrow where.`);
        return [field, wire(field, sum)];
      })),
    }));
  }

  const cursorOf = (plan: ObjectQueryPlan, direction: unknown) => `${plan.fingerprint}:${direction === "desc" ? "desc" : "asc"}`;
  /** Where the next page goes on: after a record, in its query's order. */
  const encodeCursor = (plan: ObjectQueryPlan, direction: unknown, last: { id: string; sort: string | null }): string =>
    textToBase64Url(JSON.stringify({ f: cursorOf(plan, direction), s: plan.ordered ? last.sort ?? "" : null, i: last.id } satisfies ObjectCursor));
  function decodeCursor(plan: ObjectQueryPlan, direction: unknown, value: string): { id: string; sort: string } {
    try {
      const { f, s, i } = JSON.parse(base64UrlToText(value)) as Partial<ObjectCursor>;
      if (f === cursorOf(plan, direction) && typeof i === "string" && (s === null || typeof s === "string")) return { id: i, sort: s ?? "" };
    } catch {
      // Fall through to the refusal.
    }
    return refuse("object_invalid_cursor", "The cursor does not belong to this query.");
  }

  return { requireRecordId, requireRecord, indexScalar, indexedValue, encodeIndexTuple, recordIndexColumns, recordTotals, storedWhere, planQuery, planList, planTotals, addTotals, encodeCursor, decodeCursor };
}

/** The checks of the key/value store (`ctx.kv`). */
export function kvStorageRules(refuse: RefuseStorage<Extract<AppErrorCode, `kv_${string}`>>) {
  return {
    requireKvKey(key: unknown): string {
      if (typeof key !== "string" || key.length < 1 || key.length > PLUGIN_KV_KEY_MAX_LENGTH || /\p{Cc}/u.test(key)) {
        refuse("kv_invalid_key", `KV keys are 1 to ${PLUGIN_KV_KEY_MAX_LENGTH} printable characters.`);
      }
      return key;
    },
    requireKvPrefix(prefix: unknown): string {
      if (typeof prefix !== "string" || prefix.length > PLUGIN_KV_KEY_MAX_LENGTH) {
        refuse("kv_invalid_key", `The prefix is at most ${PLUGIN_KV_KEY_MAX_LENGTH} characters.`);
      }
      return prefix;
    },
    /** `compareAndSet`'s condition: a revision read, or null for an absent entry. */
    requireKvRevision(revision: unknown): number | null {
      if (revision !== null && !(typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 1)) {
        refuse("kv_invalid_revision", "expectedRevision is a revision you read (a whole number from 1), or null for an absent entry.");
      }
      return revision;
    },
    /** The JSON a value is kept as. */
    requireKvValue(value: unknown, secret = false): string {
      let json: string | undefined;
      try {
        json = JSON.stringify(value);
      } catch {
        json = undefined;
      }
      if (json === undefined) refuse("kv_value_too_large", "KV values must be JSON-serializable.");
      const most = secret ? PLUGIN_KV_SECRET_MAX_BYTES : PLUGIN_KV_VALUE_MAX_BYTES;
      if (new TextEncoder().encode(json).byteLength > most) {
        refuse("kv_value_too_large", `${secret ? "Secret KV" : "KV"} values are at most ${most} bytes of JSON.`);
      }
      return json;
    },
    /** Seconds the entry lives; null for one that stays. */
    requireKvTtl(ttlSeconds: unknown): number | null {
      if (ttlSeconds === undefined) return null;
      if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > PLUGIN_KV_MAX_TTL_SECONDS) {
        refuse("kv_invalid_ttl", `ttlSeconds is a whole number from 1 to ${PLUGIN_KV_MAX_TTL_SECONDS}.`);
      }
      return ttlSeconds;
    },
  };
}
