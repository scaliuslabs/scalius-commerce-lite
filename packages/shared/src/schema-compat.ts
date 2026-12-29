/**
 * Breaking-change check between two versions of a sealed schema: the stable
 * app API's operations (`apps/api/src/openapi/stable-operations.test.ts`),
 * the webhook representations, and the plugin ABI (`plugins/abi-compat.ts`,
 * through `openApiDialect`, which reads zod's JSON Schema 2020-12).
 *
 * A request schema may only accept more: a new required field or parameter,
 * a removed field, a narrower type, enum, bound or pattern, or a lost
 * `nullable` breaks. A response schema may only promise more: a removed or
 * no-longer-required field, a changed type or a new `nullable` breaks.
 * New optional request fields, new response fields, new response enum
 * values and new variants of a response that was a union are additive (clients
 * must tolerate unknown values, as with Shopify's Admin API). An answer of one
 * shape that gains another breaks whoever reads the one: a list that may now
 * be a word has no items.
 *
 * The check covers the keywords Scalius routes emit (type, nullable, enum,
 * properties, required, additionalProperties, propertyNames, items,
 * oneOf/anyOf/allOf, string/number/array bounds, pattern, format). Anything
 * else that changes is still caught by the exact snapshot, which an additive
 * change updates.
 */

import { resolveComponentSchemaRef, type ComponentSchemas } from "./openapi-schema-refs";

export type SchemaDirection = "request" | "response";

type Schema = Record<string, unknown>;

function isRecord(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface Side {
  schema: unknown;
  components: ComponentSchemas;
}

/** A schema with its component reference resolved and a lone `allOf` (OpenAPI 3.0's nullable reference) merged. */
function normalize(side: Side, depth = 0): Schema {
  const resolved = resolveComponentSchemaRef(side.schema, side.components);
  if (!isRecord(resolved)) return {};
  const allOf = resolved.allOf;
  if (!Array.isArray(allOf) || depth > 8) return resolved;
  const { allOf: _allOf, ...rest } = resolved;
  const merged: Schema = {};
  const properties: Schema = {};
  const required = new Set<string>();
  for (const member of allOf) {
    const part = normalize({ schema: member, components: side.components }, depth + 1);
    Object.assign(merged, part);
    if (isRecord(part.properties)) Object.assign(properties, part.properties);
    if (Array.isArray(part.required)) part.required.forEach((name) => required.add(String(name)));
  }
  if (Object.keys(properties).length > 0) merged.properties = properties;
  if (required.size > 0) merged.required = [...required];
  return { ...merged, ...rest };
}

const BOUND_KEYS = {
  upper: ["maxLength", "maxItems", "maximum", "maxProperties"],
  lower: ["minLength", "minItems", "minimum", "minProperties"],
} as const;

function enumValues(schema: Schema): string[] | null {
  return Array.isArray(schema.enum) ? schema.enum.map((value) => JSON.stringify(value)) : null;
}

function variants(schema: Schema): unknown[] | null {
  if (Array.isArray(schema.oneOf)) return schema.oneOf;
  if (Array.isArray(schema.anyOf)) return schema.anyOf;
  return null;
}

/** A union variant's discriminator: its single-value enum properties (`section: "base"`). */
function signature(side: Side): string {
  const schema = normalize(side);
  if (!isRecord(schema.properties)) return "";
  return Object.entries(schema.properties)
    .map(([name, property]) => {
      const resolved = normalize({ schema: property, components: side.components });
      return Array.isArray(resolved.enum) && resolved.enum.length === 1 ? `${name}=${JSON.stringify(resolved.enum[0])}` : null;
    })
    .filter((entry): entry is string => entry !== null)
    .sort()
    .join("&");
}

/**
 * Each old variant's counterpart: by its discriminator when every old variant has a distinct one,
 * else (`keyed` false) by its place, which the caller may replace with any variant that takes it whole.
 */
function matchVariants(before: Side[], after: Side[]): { keyed: boolean; pairs: Array<[number, number | null]> } {
  const beforeKeys = before.map(signature);
  const afterKeys = after.map(signature);
  const keyed = beforeKeys.every((key) => key !== "") && new Set(beforeKeys).size === beforeKeys.length;
  return {
    keyed,
    pairs: before.map((_, index) => {
      if (!keyed) return [index, index < after.length ? index : null];
      const match = afterKeys.indexOf(beforeKeys[index]!);
      return [index, match >= 0 ? match : null];
    }),
  };
}

/** Whether every value of type `narrow` is a value of type `wide` (an integer is a number). */
function typeWithin(narrow: string, wide: readonly string[]): boolean {
  return wide.includes(narrow) || (narrow === "integer" && wide.includes("number"));
}

function typeCompatible(before: unknown, after: unknown, direction: SchemaDirection): boolean {
  if (before === undefined) return true;
  if (after === undefined) return direction === "request";
  const was = (Array.isArray(before) ? before : [before]).map(String);
  const now = (Array.isArray(after) ? after : [after]).map(String);
  // A request may accept more types; a response may promise fewer.
  return direction === "request"
    ? was.every((type) => typeWithin(type, now))
    : now.every((type) => typeWithin(type, was));
}

/**
 * Whether `after` takes everything `before` did, with no line: an unkeyed variant's counterpart. Remembered per
 * pair of schema objects, so unkeyed unions nested in unkeyed unions are tried once per pair, never again.
 */
const tried = new WeakMap<object, WeakMap<object, Map<SchemaDirection, boolean>>>();
function takesWhole(before: Side, after: Side, direction: SchemaDirection, seen: Set<string>): boolean {
  const keyed = isRecord(before.schema) && isRecord(after.schema);
  const known = keyed ? tried.get(before.schema as object)?.get(after.schema as object)?.get(direction) : undefined;
  if (known !== undefined) return known;
  const trial: string[] = [];
  compare(before, after, direction, "", trial, new Set(seen));
  const whole = trial.length === 0;
  if (keyed) {
    const row = tried.get(before.schema as object) ?? new WeakMap<object, Map<SchemaDirection, boolean>>();
    tried.set(before.schema as object, row);
    const cell = row.get(after.schema as object) ?? new Map<SchemaDirection, boolean>();
    row.set(after.schema as object, cell.set(direction, whole));
  }
  return whole;
}

function compare(before: Side, after: Side, direction: SchemaDirection, path: string, out: string[], seen: Set<string>): void {
  // A recursive component (a tree) would nest forever: each pair of
  // references is compared once, at the first place it appears.
  if (path.split(/[.[{]/).length > 24) return;
  const refs = [before.schema, after.schema].map((schema) => (isRecord(schema) && typeof schema.$ref === "string" ? schema.$ref : null));
  if (refs[0] !== null && refs[1] !== null) {
    const pair = `${direction} ${refs[0]} ${refs[1]}`;
    if (seen.has(pair)) return;
    seen.add(pair);
  }
  const b = normalize(before);
  const a = normalize(after);
  const at = path || "(root)";

  if (direction === "request" && b.nullable === true && a.nullable !== true) out.push(`${at}: null is no longer accepted.`);
  if (direction === "response" && b.nullable !== true && a.nullable === true) out.push(`${at}: the response may now be null.`);

  const bVariants = variants(b);
  const aVariants = variants(a);
  if (bVariants || aVariants) {
    const bSides = (bVariants ?? [b]).map((schema) => ({ schema, components: before.components }));
    const aSides = (aVariants ?? [a]).map((schema) => ({ schema, components: after.components }));
    if (direction === "response" && !bVariants) {
      aSides.forEach((side, index) => {
        if (!takesWhole(bSides[0]!, side, direction, seen)) out.push(`${at}: the answer had one shape and may now have another (variant ${index}).`);
      });
      return;
    }
    const { keyed, pairs } = matchVariants(bSides, aSides);
    for (const [bIndex, placed] of pairs) {
      let aIndex = placed;
      // Unkeyed variants have no order that means anything (a variant added in the middle shifts the rest):
      // an old variant is kept by any new one that takes it whole, and judged against its place otherwise.
      if (!keyed) {
        const whole = (index: number) => takesWhole(bSides[bIndex]!, aSides[index]!, direction, seen);
        if (aIndex === null || !whole(aIndex)) {
          const other = aSides.findIndex((_, index) => index !== aIndex && whole(index));
          if (other >= 0) aIndex = other;
        }
      }
      if (aIndex === null) {
        if (direction === "request") out.push(`${at}: a request variant is no longer accepted.`);
        else continue; // a response that stops producing a variant breaks no client
      } else {
        compare(bSides[bIndex]!, aSides[aIndex]!, direction, `${path}[variant ${bIndex}]`, out, seen);
      }
    }
    return;
  }

  if (!typeCompatible(b.type, a.type, direction)) out.push(`${at}: type changed from ${String(b.type)} to ${String(a.type)}.`);
  // A request that took any value (no type, no enum) and now names a type accepts less; so does one whose
  // array items were open and are now typed.
  if (direction === "request" && b.type === undefined && a.type !== undefined && !Array.isArray(b.enum)) out.push(`${at}: any value was accepted, now only ${String(a.type)}.`);
  if (direction === "request" && b.items === undefined && a.items !== undefined && (b.type === undefined || b.type === "array")) out.push(`${at}[]: the items were open and are now typed.`);

  const bEnum = enumValues(b);
  const aEnum = enumValues(a);
  if (direction === "request" && aEnum) {
    const removed = bEnum ? bEnum.filter((value) => !aEnum.includes(value)) : ["(any value)"];
    if (removed.length > 0) out.push(`${at}: no longer accepts ${removed.join(", ")}.`);
  }

  if (direction === "request") {
    for (const bound of BOUND_KEYS.upper) {
      const was = b[bound];
      const now = a[bound];
      if (typeof now === "number" && (typeof was !== "number" || now < was)) out.push(`${at}: ${bound} tightened to ${now}.`);
    }
    for (const bound of BOUND_KEYS.lower) {
      const was = b[bound];
      const now = a[bound];
      if (typeof now === "number" && (typeof was !== "number" || now > was)) out.push(`${at}: ${bound} tightened to ${now}.`);
    }
    // A bound that leaves the schema may have moved into a refinement the schema cannot show (a zod
    // `.refine`): it reads as a loosening, so it is a line a reviewer answers.
    for (const bound of [...BOUND_KEYS.upper, ...BOUND_KEYS.lower, "pattern", "format", "multipleOf"]) {
      if (b[bound] !== undefined && a[bound] === undefined) out.push(`${at}: ${bound} ${JSON.stringify(b[bound])} left the schema (a refinement may hold it now).`);
    }
    for (const exclusive of ["exclusiveMinimum", "exclusiveMaximum"] as const) {
      if (a[exclusive] === true && b[exclusive] !== true) out.push(`${at}: ${exclusive} added.`);
    }
    // Any changed pattern is a line: whether it widens is not proven here.
    if (a.pattern !== undefined && a.pattern !== b.pattern) out.push(`${at}: pattern changed.`);
    if (a.format !== undefined && a.format !== b.format) out.push(`${at}: format changed to ${String(a.format)}.`);
    if (a.additionalProperties === false && b.additionalProperties !== false && b.type === "object") {
      out.push(`${at}: additional properties are no longer accepted.`);
    }
    // A record whose values were open (absent, `true` or `{}`) and are now typed accepts less.
    const open = (value: unknown) => value === undefined || value === true || (isRecord(value) && Object.keys(value).length === 0);
    if (open(b.additionalProperties) && isRecord(a.additionalProperties) && !open(a.additionalProperties) && (b.type === "object" || a.type === "object")) {
      out.push(`${at}{*}: the values are now typed.`);
    }
    // What an omitted field becomes, and the other keywords a value is held to.
    if (JSON.stringify(a.default) !== JSON.stringify(b.default) && (b.default !== undefined || a.default !== undefined)) {
      out.push(`${at}: the default changed from ${JSON.stringify(b.default) ?? "none"} to ${JSON.stringify(a.default) ?? "none"}.`);
    }
    if (a.multipleOf !== undefined && a.multipleOf !== b.multipleOf) out.push(`${at}: multipleOf tightened to ${String(a.multipleOf)}.`);
    if (a.not !== undefined && JSON.stringify(a.not) !== JSON.stringify(b.not)) out.push(`${at}: a not was added or changed.`);
  } else {
    // A response no longer promises its format, or the pattern its values matched (any change: a
    // widening is not proven).
    if (b.format !== undefined && a.format !== b.format) out.push(`${at}: the format ${String(b.format)} is no longer promised.`);
    if (b.pattern !== undefined && a.pattern !== b.pattern) out.push(`${at}: the pattern ${String(b.pattern)} is no longer promised.`);
  }
  if (Array.isArray(b.prefixItems) || Array.isArray(a.prefixItems)) {
    const was = Array.isArray(b.prefixItems) ? b.prefixItems : [];
    const now = Array.isArray(a.prefixItems) ? a.prefixItems : [];
    if (now.length !== was.length) out.push(`${at}: the tuple's length changed from ${was.length} to ${now.length}.`);
    was.forEach((item, index) => {
      if (index < now.length) compare({ schema: item, components: before.components }, { schema: now[index], components: after.components }, direction, `${path}[${index}]`, out, seen);
    });
  }

  const bProps = isRecord(b.properties) ? b.properties : {};
  const aProps = isRecord(a.properties) ? a.properties : {};
  const bRequired = new Set(Array.isArray(b.required) ? b.required.map(String) : []);
  const aRequired = new Set(Array.isArray(a.required) ? a.required.map(String) : []);
  for (const name of Object.keys(bProps)) {
    const child = path ? `${path}.${name}` : name;
    if (!(name in aProps)) {
      out.push(direction === "request" ? `${child}: the field is no longer accepted.` : `${child}: the field was removed.`);
      continue;
    }
    if (direction === "response" && bRequired.has(name) && !aRequired.has(name)) out.push(`${child}: the field is no longer always present.`);
    compare({ schema: bProps[name], components: before.components }, { schema: aProps[name], components: after.components }, direction, child, out, seen);
  }
  if (direction === "request") {
    for (const name of aRequired) {
      // A field with a default is filled where it is missing: what was accepted without it still is.
      const field = aProps[name];
      if (isRecord(field) && "default" in field) continue;
      if (!bRequired.has(name)) out.push(`${path ? `${path}.${name}` : name}: a new required field.`);
    }
  }
  if (isRecord(b.additionalProperties) && isRecord(a.additionalProperties)) {
    compare({ schema: b.additionalProperties, components: before.components }, { schema: a.additionalProperties, components: after.components }, direction, `${path}{*}`, out, seen);
  }
  if (isRecord(b.propertyNames) || isRecord(a.propertyNames)) {
    compare({ schema: b.propertyNames ?? {}, components: before.components }, { schema: a.propertyNames ?? {}, components: after.components }, direction, `${path}{key}`, out, seen);
  }
  if (b.items !== undefined && a.items !== undefined) {
    compare({ schema: b.items, components: before.components }, { schema: a.items, components: after.components }, direction, `${path}[]`, out, seen);
  }
}

/** The breaking differences between two schemas, as readable lines (empty when compatible). */
export function schemaBreakingChanges(
  before: unknown,
  after: unknown,
  direction: SchemaDirection,
  components: { before: ComponentSchemas; after: ComponentSchemas },
  path = "",
): string[] {
  const out: string[] = [];
  compare({ schema: before, components: components.before }, { schema: after, components: components.after }, direction, path, out, new Set());
  return out;
}

type Parameter = { name: string; in: string; required?: boolean; schema?: unknown };

function parameters(input: unknown): Map<string, Parameter> {
  const list = isRecord(input) && Array.isArray(input.parameters) ? input.parameters : [];
  return new Map(list.filter(isRecord).map((parameter) => [`${String(parameter.in)}:${String(parameter.name)}`, parameter as Parameter]));
}

function jsonBody(input: unknown): { required: boolean; schema: unknown } | null {
  if (!isRecord(input) || !isRecord(input.requestBody)) return null;
  const content = isRecord(input.requestBody.content) ? input.requestBody.content : {};
  const json = isRecord(content["application/json"]) ? content["application/json"] : null;
  return { required: input.requestBody.required === true, schema: json?.schema ?? null };
}

/** Breaking differences of an operation's input (`{ parameters, requestBody }`). */
export function inputBreakingChanges(
  before: unknown,
  after: unknown,
  components: { before: ComponentSchemas; after: ComponentSchemas },
): string[] {
  const out: string[] = [];
  const beforeParameters = parameters(before);
  const afterParameters = parameters(after);
  for (const [key, parameter] of beforeParameters) {
    const next = afterParameters.get(key);
    if (!next) {
      out.push(`parameter ${key}: no longer accepted.`);
      continue;
    }
    out.push(...schemaBreakingChanges(parameter.schema, next.schema, "request", components, `parameter ${key}`));
  }
  for (const [key, parameter] of afterParameters) {
    if (parameter.required === true && beforeParameters.get(key)?.required !== true) out.push(`parameter ${key}: newly required.`);
  }
  const beforeBody = jsonBody(before);
  const afterBody = jsonBody(after);
  if (beforeBody && !afterBody) out.push("body: no longer accepted.");
  if (afterBody?.required && !beforeBody?.required) out.push("body: newly required.");
  if (beforeBody && afterBody) out.push(...schemaBreakingChanges(beforeBody.schema, afterBody.schema, "request", components, "body"));
  return out;
}

const JSON_SCHEMA_DEFS_PREFIX = "#/$defs/";

/**
 * A JSON Schema 2020-12 document (`z.toJSONSchema`) in the OpenAPI 3.0
 * dialect the checker reads: `$defs` become components, `const` a one-value
 * `enum`, a `null` type or union member `nullable`, and a numeric exclusive
 * bound a bound with the boolean flag. Nested `$schema` keys are dropped.
 */
export function openApiDialect(document: unknown): { schema: unknown; components: ComponentSchemas } {
  const components: Record<string, unknown> = {};
  const convert = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(convert);
    if (!isRecord(node)) return node;
    const { $schema: _schema, $defs, const: constant, type, anyOf, oneOf, exclusiveMinimum, exclusiveMaximum, $ref, ...rest } = node;
    if (isRecord($defs)) for (const [name, value] of Object.entries($defs)) components[name] = convert(value);
    const out: Schema = Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, convert(value)]));
    if (typeof $ref === "string") out.$ref = $ref.startsWith(JSON_SCHEMA_DEFS_PREFIX) ? `#/components/schemas/${$ref.slice(JSON_SCHEMA_DEFS_PREFIX.length)}` : $ref;
    if (constant !== undefined) out.enum = [constant];
    if (Array.isArray(type)) {
      const types = type.filter((entry) => entry !== "null");
      if (types.length < type.length) out.nullable = true;
      if (types.length === 1) out.type = types[0];
      else if (types.length > 1) out.type = types;
    } else if (type !== undefined) {
      out.type = type;
    }
    for (const [keyword, bound, value] of [["exclusiveMinimum", "minimum", exclusiveMinimum], ["exclusiveMaximum", "maximum", exclusiveMaximum]] as const) {
      if (typeof value === "number") {
        out[bound] = value;
        out[keyword] = true;
      } else if (value !== undefined) {
        out[keyword] = value;
      }
    }
    for (const [keyword, members] of [["anyOf", anyOf], ["oneOf", oneOf]] as const) {
      if (!Array.isArray(members)) continue;
      const converted = members.map(convert);
      const present = converted.filter((member) => !(isRecord(member) && member.type === "null" && Object.keys(member).length === 1));
      if (present.length < converted.length) out.nullable = true;
      if (present.length === 1 && isRecord(present[0])) Object.assign(out, present[0], out.nullable ? { nullable: true } : {});
      else out[keyword] = present;
    }
    return out;
  };
  const schema = convert(document);
  return { schema, components };
}

/** The breaking differences between two zod JSON Schema documents (see `openApiDialect`). */
export function jsonSchemaBreakingChanges(before: unknown, after: unknown, direction: SchemaDirection, path = ""): string[] {
  const was = openApiDialect(before);
  const now = openApiDialect(after);
  return schemaBreakingChanges(was.schema, now.schema, direction, { before: was.components, after: now.components }, path);
}
