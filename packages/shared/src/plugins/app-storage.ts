// What an app may keep (`ctx.objects`, `ctx.kv`): the sizes, ids, keys and
// index values its storage takes. The platform's stores and the test kit
// (`createPluginTestHarness`) check a write with these same functions, so a
// test never passes a write the platform refuses. Each side says how to
// refuse: an error of its own, with the code and words given here.
import { trimTrailingCharacter } from "../text-scan";
import type { AppErrorCode, ObjectErrorCode } from "./app-errors";
import { RANGES_NOT_YET } from "./not-yet";
import { OBJECT_RECORD_MAX_BYTES, type ObjectTypeDeclaration } from "./objects";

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

const PLUGIN_KV_KEY_MAX_LENGTH = 256;
const PLUGIN_KV_VALUE_MAX_BYTES = 64 * 1024;
/** Encrypted text is longer than what it holds, and must fit the same row. */
const PLUGIN_KV_SECRET_MAX_BYTES = 32 * 1024;
const PLUGIN_KV_MAX_TTL_SECONDS = 365 * 24 * 60 * 60;
/** Keys one `kv.list` answers. */
export const PLUGIN_KV_LIST_LIMIT = 1000;

export type IndexScalar = string | number | boolean | null;
type RefuseStorage<Code extends AppErrorCode> = (code: Code, message: string) => never;

const fieldsOf = (entry: string | readonly string[]): string[] => (typeof entry === "string" ? [entry] : [...entry]);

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

  /** A query matches values. A range, which `ctx`'s types already name, is refused in words and never read as a value. */
  function requireNoRange(where: Readonly<Record<string, unknown>>): void {
    for (const value of Object.values(where)) {
      if (typeof value === "object" && value !== null && ["gte", "gt", "lte", "lt"].some((bound) => bound in value)) refuse("object_unindexed_query", RANGES_NOT_YET);
    }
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
      const fields = fieldsOf(entry);
      columns[OBJECT_INDEX_COLUMNS[index]!] = encodeIndexTuple(fields.map((field) => indexedValue(declaration, field, data[field])), fields);
    });
    declaration.unique.forEach((entry, index) => {
      const fields = fieldsOf(entry);
      const values = fields.map((field) => indexedValue(declaration, field, data[field]));
      // A record missing any unique field is exempt, as SQL NULLs are distinct.
      columns[OBJECT_UNIQUE_COLUMNS[index]!] = values.some((value) => value === null) ? null : encodeIndexTuple(values, fields);
    });
    return columns;
  }

  return { requireRecordId, requireRecord, requireNoRange, indexScalar, indexedValue, encodeIndexTuple, recordIndexColumns };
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
