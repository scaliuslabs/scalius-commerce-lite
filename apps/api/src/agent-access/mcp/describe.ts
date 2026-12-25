// scalius_describe: the compact contract an agent needs to call one
// operation correctly (purpose, when, inputs with required first, the rules
// that make a write safe, one example input, the response fields), or the
// full schema once with shared components. Compact is never larger than full.

import { AGENT_COMPONENT_SCHEMAS, AGENT_OPERATIONS_BY_ID } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";
import { resolveComponentSchemaRef } from "@scalius/shared/openapi-schema-refs";
import { moneyMarkerOf } from "@scalius/shared/money-field";
import { utf8ByteLength } from "../limits";
import { isConfirmGated } from "./confirm";
import { FULL_DESCRIBE_MAX_BYTES, describeOperation } from "./operations";
import { isRecord } from "@scalius/shared/record";

export type AgentDryRunSupport = "native" | `preview:${string}` | "none";
export type AgentDescribeDetail = "compact" | "full" | "examples";

/** Full descriptions over this many bytes are served as the `scalius://ops/{id}` resource instead. */
export { FULL_DESCRIBE_MAX_BYTES } from "./operations";

const MAX_FIELDS = 40;
const MAX_ENUM_INLINE = 6;
const EXAMPLE_MAX_BYTES = 1024;
const FULL_EXAMPLE_MAX_BYTES = 2048;

/**
 * A schema with its component reference resolved. `allOf` (a reference plus
 * the field's own description or example, as zod-openapi writes a named
 * schema with extra metadata) is merged into one schema, later parts winning.
 */
function node(value: unknown): unknown {
  const schema = resolveComponentSchemaRef(value, AGENT_COMPONENT_SCHEMAS);
  if (!isRecord(schema) || !Array.isArray(schema.allOf)) return schema;
  const { allOf, ...own } = schema;
  return allOf.reduce<Record<string, unknown>>((merged, part) => {
    const resolved = node(part);
    return isRecord(resolved) ? { ...merged, ...resolved } : merged;
  }, { ...own });
}
const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));
/** A one-of body listed shape by shape with types up to this size; past it, by field names. */
const ONE_OF_FULL_BYTES = 400;
/** A body field shows its nested objects as deep as fits: deepest first, within this many bytes over the plain list. */
const NESTED_LEVELS = [5, 4, 3] as const;
const NESTED_EXTRA_BYTES = 900;
/** The schema's own words for its fields, required ones first, up to this many bytes in all. */
const NOTES_MAX_BYTES = 700;
const NOTE_CHARS = 180;

/**
 * How a dry run works for an operation. The registry's `dryRun` field
 * decides; until an operation declares one, a dry run validates the input
 * and returns the confirmation without calling the route ("none").
 */
export function dryRunSupportOf(operation: AgentOperationManifestEntry): AgentDryRunSupport {
  const declared = (operation as { dryRun?: unknown }).dryRun;
  if (declared === "native") return "native";
  if (typeof declared === "string" && declared.startsWith("preview:")) {
    const preview = AGENT_OPERATIONS_BY_ID[declared.slice("preview:".length)];
    if (preview && preview.risk === "read" && preview.surface === operation.surface) return declared as `preview:${string}`;
  }
  return "none";
}

function schemaType(schema: Record<string, unknown>): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) return schema.type.filter((value) => typeof value === "string").join("|") || "any";
  if (isRecord(schema.properties)) return "object";
  return "any";
}

function alternativesOf(schema: Record<string, unknown>): unknown[] | null {
  return Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : null;
}

/** What a named field of a shown shape holds, when it holds a shape of its own: `values!:{value!}[]`. */
function nestedShape(value: unknown, depth: number, levels: number): string {
  if (depth + 1 >= levels) return "";
  const schema = node(value);
  const items = isRecord(schema) && schemaType(schema) === "array" ? node(schema.items) : schema;
  return isRecord(items) && isRecord(items.properties) ? `:${fieldType(value, depth + 1, levels)}` : "";
}

function fieldType(value: unknown, depth: number, levels = 2): string {
  const schema = node(value);
  if (!isRecord(schema)) return "any";
  if (Array.isArray(schema.enum)) {
    // A flag or number of fixed values, as JSON writes it: `true`, never a word that reads as the string "true".
    if (schema.enum.every((value) => typeof value === "boolean" || typeof value === "number")) return schema.enum.slice(0, MAX_ENUM_INLINE).map(String).join("|");
    // A cut list says how many values it hides and where they are, so no accepted value goes unseen.
    const values = schema.enum.slice(0, MAX_ENUM_INLINE).map(String).join("|");
    const hidden = schema.enum.length - MAX_ENUM_INLINE;
    return `enum(${values}${hidden > 0 ? `|+${hidden} more: detail full` : ""})`;
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const money = moneyMarkerOf(schema);
  const alternatives = alternativesOf(schema);
  if (alternatives) {
    // Every shape up to six, so none an agent needs (a menu link's external_url, its fourth) is hidden.
    const shown = alternatives.slice(0, 6).map((candidate) => fieldType(candidate, depth + 1, levels)).join("|");
    const joined = alternatives.length > 6 ? `${shown}|+${alternatives.length - 6} more: detail full` : shown;
    return money ? `${joined}(${money.unit} ${money.currency} currency)` : joined;
  }
  const type = schemaType(schema);
  if (type === "array") return `${fieldType(schema.items, depth + 1, levels)}[]`;
  if (type === "object" && isRecord(schema.properties) && depth >= levels) {
    // Deep in a union (a homepage section), the value that names the shape is what tells shapes apart.
    const tags = Object.entries(schema.properties).flatMap(([name, value]) => {
      const field = node(value);
      const only = isRecord(field) ? field.const ?? (Array.isArray(field.enum) && field.enum.length === 1 ? field.enum[0] : undefined) : undefined;
      return only === undefined ? [] : [`${name}=${String(only)}`];
    });
    if (tags.length > 0) return `{${tags[0]},...}`;
  }
  if (type === "object" && isRecord(schema.properties) && depth < levels) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const names = Object.keys(schema.properties);
    // A field fixed to one value (a union's `type: "external_url"`) shows it: that value picks the shape.
    const fixed = (name: string) => {
      const field = node((schema.properties as Record<string, unknown>)[name]);
      if (!isRecord(field)) return "";
      const only = field.const ?? (Array.isArray(field.enum) && field.enum.length === 1 ? field.enum[0] : undefined);
      return only === undefined ? "" : `=${String(only)}`;
    };
    return `{${names.slice(0, 12).map((name) => `${name}${required.has(name) ? "!" : ""}${fixed(name) || nestedShape((schema.properties as Record<string, unknown>)[name], depth, levels)}`).join(",")}${names.length > 12 ? ",..." : ""}}`;
  }
  const notes: string[] = [];
  if (money) notes.push(`${money.unit} ${money.currency} currency`);
  if (typeof schema.format === "string") notes.push(schema.format);
  if (typeof schema.maximum === "number") notes.push(`<=${schema.maximum}`);
  if (typeof schema.maxLength === "number" && schema.maxLength <= 500) notes.push(`<=${schema.maxLength}ch`);
  if (schema.nullable === true) notes.push("nullable");
  return notes.length > 0 ? `${type}(${notes.join(",")})` : type;
}

/** The value a field is fixed to (`section: "base"`), if one. */
function fixedValue(value: unknown): unknown {
  const field = node(value);
  if (!isRecord(field)) return undefined;
  return field.const ?? (Array.isArray(field.enum) && field.enum.length === 1 ? field.enum[0] : undefined);
}

/** `section!: base{patch!} | text{field!,...}` plus the fields every shape shares, typed once. */
function oneOfCompact(alternatives: unknown[]): string[] {
  const shapes = alternatives.map(node).filter((shape): shape is Record<string, unknown> & { properties: Record<string, unknown> } => isRecord(shape) && isRecord(shape.properties));
  if (shapes.length === 0) return [];
  const common = Object.keys(shapes[0]!.properties).filter((name) => shapes.every((shape) => name in shape.properties));
  const picker = common.find((name) => shapes.every((shape) => fixedValue(shape.properties[name]) !== undefined));
  const shared = fieldList({ ...shapes[0], properties: Object.fromEntries(common.filter((name) => name !== picker).map((name) => [name, shapes[0]!.properties[name]])) }, 1);
  const own = shapes.map((shape, index) => {
    const required = new Set(Array.isArray(shape.required) ? shape.required : []);
    const names = Object.keys(shape.properties).filter((name) => !common.includes(name)).map((name) => `${name}${required.has(name) ? "!" : ""}`);
    return `${picker ? String(fixedValue(shape.properties[picker])) : `shape ${index + 1}`}{${names.join(",")}}`;
  });
  return [`${picker ?? "body"}!: one of ${own.join(" | ")}`, ...shared];
}

/** `name!:type` (`!` marks required), required fields first; a body that is one of several shapes lists each. */
function fieldList(value: unknown, depth = 0, levels = 2): string[] {
  const schema = node(value);
  if (!isRecord(schema)) return [];
  const alternatives = alternativesOf(schema);
  if (!isRecord(schema.properties) && alternatives && depth === 0) {
    // `action: collected | failed | returned`: each shape with its own fields, so none is hidden behind the first.
    const label = (index: number) => (index === 0 ? "one of: " : "or: ");
    const more = alternatives.length > 6 ? [`+${alternatives.length - 6} more: detail full`] : [];
    const full = alternatives.slice(0, 6).map((alternative, index) => `${label(index)}{${fieldList(alternative, depth + 1, levels).join(", ")}}`);
    if (bytes(full) <= ONE_OF_FULL_BYTES) return [...full, ...more];
    // Long shapes (a product's sections): the fields all share once, then each shape by the value
    // that picks it and its own field names.
    return [...oneOfCompact(alternatives.slice(0, 6)), ...more];
  }
  if (!isRecord(schema.properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(schema.properties)
    .sort(([left], [right]) => Number(required.has(right)) - Number(required.has(left)))
    .slice(0, MAX_FIELDS)
    .map(([name, field]) => `${name}${required.has(name) ? "!" : ""}:${fieldType(field, 0, levels)}`);
}

/** The body's fields with the nested shapes the size allows, so a write can be built without the full schema. */
function bodyFields(schema: unknown): string[] {
  const plain = fieldList(schema);
  const deeper = NESTED_LEVELS.map((levels) => fieldList(schema, 0, levels));
  let left = NESTED_EXTRA_BYTES;
  return plain.map((field, index) => {
    const chosen = deeper.map((fields) => fields[index]).find((candidate) => candidate !== undefined && bytes(candidate) - bytes(field) <= left) ?? field;
    left -= Math.max(0, bytes(chosen) - bytes(field));
    return chosen;
  });
}

/** What the schema says of its fields beyond their types ("Lines never set it"), by path, required fields first. */
function fieldNotes(operation: AgentOperationManifestEntry): Record<string, string> {
  const { parameters, bodySchema } = inputParts(operation);
  const found: Array<{ path: string; note: string; rank: number }> = [];
  const visit = (value: unknown, path: string, depth: number, required: boolean) => {
    const own = isRecord(value) && typeof value.description === "string" ? value.description : undefined;
    const schema = node(value);
    if (!isRecord(schema)) return;
    const note = own ?? (typeof schema.description === "string" ? schema.description : undefined);
    // The unit of an amount is in its type already.
    if (note && path && !note.startsWith("Decimal major units")) found.push({ path, note: note.length > NOTE_CHARS ? `${note.slice(0, NOTE_CHARS - 3)}...` : note, rank: depth * 2 + (required ? 0 : 1) });
    const shape = schemaType(schema) === "array" ? node(schema.items) : schema;
    if (depth >= 3 || !isRecord(shape) || !isRecord(shape.properties)) return;
    const needs = new Set(Array.isArray(shape.required) ? shape.required : []);
    const at = path && shape !== schema ? `${path}.*` : path;
    for (const [name, field] of Object.entries(shape.properties)) visit(field, at ? `${at}.${name}` : name, depth + 1, needs.has(name));
  };
  visit(bodySchema, "", 0, true);
  for (const parameter of parameters) {
    const schema = node(parameter.schema);
    const note = typeof parameter.description === "string" ? parameter.description : isRecord(schema) && typeof schema.description === "string" ? schema.description : undefined;
    if (note && parameter.in !== "header") found.push({ path: `${String(parameter.in)}.${String(parameter.name)}`, note: note.slice(0, NOTE_CHARS), rank: parameter.required === true ? 2 : 3 });
  }
  const notes: Record<string, string> = {};
  for (const { path, note } of found.sort((left, right) => left.rank - right.rank)) {
    if (bytes({ ...notes, [path]: note }) > NOTES_MAX_BYTES) continue;
    notes[path] = note;
  }
  return notes;
}

function inputParts(operation: AgentOperationManifestEntry) {
  const input = isRecord(operation.inputSchema) ? operation.inputSchema : {};
  const parameters = Array.isArray(input.parameters) ? input.parameters.filter(isRecord) : [];
  const requestBody = isRecord(input.requestBody) ? input.requestBody : null;
  const content = requestBody && isRecord(requestBody.content) ? requestBody.content : null;
  const json = content && isRecord(content["application/json"]) ? content["application/json"] : null;
  return { parameters, bodySchema: json?.schema };
}

/** The parameters a call must name. */
export function requiredParameters(operation: AgentOperationManifestEntry): Array<{ in: "path" | "query"; name: string }> {
  return inputParts(operation).parameters
    .filter((parameter) => (parameter.in === "path" || parameter.in === "query") && typeof parameter.name === "string" && (parameter.in === "path" || parameter.required === true))
    .map((parameter) => ({ in: parameter.in as "path" | "query", name: parameter.name as string }));
}

/** The names in an answer's `data`; empty when it is a list or one of several shapes. */
export function answerFields(operation: AgentOperationManifestEntry): string[] {
  const output = node(operation.outputSchema);
  const data = isRecord(output) && isRecord(output.properties) ? node(output.properties.data) : null;
  return isRecord(data) && isRecord(data.properties) ? Object.keys(data.properties) : [];
}

/** The names a write body gives its own repeat key, beside the Idempotency-Key header. */
const REPEAT_KEYS = ["requestKey", "operationKey"] as const;

/** The repeat key a body requires: a value nobody chooses, so scalius_write fills it and the description leaves it out. */
export function filledRepeatKey(operation: AgentOperationManifestEntry): string | null {
  if (operation.idempotency === "none") return null;
  const schema = node(inputParts(operation).bodySchema);
  if (!isRecord(schema) || !Array.isArray(schema.required)) return null;
  return REPEAT_KEYS.find((name) => (schema.required as unknown[]).includes(name)) ?? null;
}

function parameterList(operation: AgentOperationManifestEntry, location: "path" | "query"): string[] {
  return inputParts(operation).parameters
    .filter((parameter) => parameter.in === location && typeof parameter.name === "string")
    .sort((left, right) => Number(right.required === true) - Number(left.required === true))
    .slice(0, MAX_FIELDS)
    .map((parameter) => `${parameter.name as string}${parameter.required === true ? "!" : ""}:${fieldType(parameter.schema, 0)}`);
}

function placeholder(name: string, schema: Record<string, unknown>): string {
  switch (schema.format) {
    case "date-time": return "2026-10-19T00:00:00.000Z";
    case "date": return "2026-10-19";
    case "email": return "buyer@example.com";
    case "uri":
    case "url": return "https://example.com";
    case "uuid": return "00000000-0000-4000-8000-000000000000";
    default: {
      // An id whose pattern fixes its prefix (^pmed_...) shows that prefix: pmed_<id>.
      const prefix = typeof schema.pattern === "string" ? /^\^([a-z]{2,12}_)/u.exec(schema.pattern)?.[1] : undefined;
      return `${prefix ?? ""}<${name}>`;
    }
  }
}

function exampleValue(name: string, value: unknown, depth: number, optional: boolean): unknown {
  const schema = node(value);
  if (!isRecord(schema) || depth > 9) return null;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const alternatives = alternativesOf(schema);
  if (alternatives && alternatives.length > 0) return exampleValue(name, alternatives[0], depth + 1, optional);
  switch (schemaType(schema)) {
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      return Object.fromEntries(Object.entries(properties)
        .filter(([key]) => required.has(key) || (optional && depth < 2))
        .map(([key, field]) => [key, exampleValue(key, field, depth + 1, optional)]));
    }
    case "array": return [exampleValue(name.replace(/s$/, ""), schema.items, depth + 1, optional)];
    case "integer":
    case "number": {
      const minimum = typeof schema.minimum === "number" ? schema.minimum : null;
      if (minimum === null) return 1;
      return schema.exclusiveMinimum === true ? minimum + 1 : Math.max(minimum, 1);
    }
    case "boolean": return false;
    case "string": return placeholder(name, schema);
    default: return null;
  }
}

/** One input in the operation's shape: required fields (with `optional`, optional ones too), bounded. */
export function exampleInput(operation: AgentOperationManifestEntry, optional = false): Record<string, unknown> {
  const { parameters, bodySchema } = inputParts(operation);
  const example: Record<string, unknown> = {};
  for (const location of ["path", "query"] as const) {
    const values = Object.fromEntries(parameters
      .filter((parameter) => parameter.in === location && typeof parameter.name === "string" &&
        (location === "path" || parameter.required === true || optional))
      .map((parameter) => [parameter.name as string, exampleValue(parameter.name as string, parameter.schema, 1, optional)]));
    if (Object.keys(values).length > 0) example[location] = values;
  }
  if (bodySchema !== undefined) example.body = exampleValue("body", bodySchema, 0, optional);
  const filled = filledRepeatKey(operation);
  if (filled && isRecord(example.body)) delete example.body[filled];
  if (bytes(example) <= (optional ? FULL_EXAMPLE_MAX_BYTES : EXAMPLE_MAX_BYTES)) return example;
  return optional ? exampleInput(operation, false) : { ...example, body: "<too large: see detail full>" };
}

const pointerToken = (name: string) => name.replace(/~/g, "~0").replace(/\//g, "~1");

/**
 * The route's `data` as `select` pointers, the way scalius_read takes them: a
 * field is `/name`, a nested record's fields `/name/{a,b}`, a row array's row
 * fields `/name/*\/{id,price}`. A payload keeps its own root, so a product
 * read answers `/product/{id,price,...}`, never a bare `/price`.
 */
function responseFields(operation: AgentOperationManifestEntry): string[] {
  const output = node(operation.outputSchema);
  if (!isRecord(output) || !isRecord(output.properties)) return [];
  const data = node(output.properties.data);
  if (!isRecord(data)) return [];
  const names = (value: unknown) => fieldList(value, 1).map((field) => pointerToken(field.split(":")[0]!.replace(/!$/, ""))).slice(0, 12);
  const group = (items: string[]) => (items.length === 1 ? items[0]! : `{${items.join(",")}}`);
  if (schemaType(data) === "array") {
    const items = names(node(data.items));
    return [items.length > 0 ? `/*/${group(items)}` : "/*"];
  }
  if (!isRecord(data.properties)) return [schemaType(data)];
  return Object.entries(data.properties).slice(0, 24).map(([name, value]) => {
    const field = node(value);
    const base = `/${pointerToken(name)}`;
    if (isRecord(field) && schemaType(field) === "array") {
      const items = names(node(field.items));
      return items.length > 0 ? `${base}/*/${group(items)}` : `${base}/*`;
    }
    if (isRecord(field) && isRecord(field.properties)) {
      const items = names(field);
      return items.length > 0 ? `${base}/${group(items)}` : base;
    }
    return base;
  });
}

function writeRules(operation: AgentOperationManifestEntry): string[] {
  const rules: string[] = [];
  if (operation.revision === "required") rules.push("Send the revision from a fresh read; a stale one is a 409 carrying current.");
  if (operation.idempotency !== "none") rules.push(`scalius_write adds an idempotency key${filledRepeatKey(operation) ? ` and body.${filledRepeatKey(operation)}` : ""}; retry with meta.idempotencyKey.`);
  if (isConfirmGated(operation)) rules.push("Needs the merchant's approval: they open confirmation.approvalUrl, then repeat the call with approvalId.");
  else if (operation.impact === "money_fields" && operation.moneyFields) {
    const field = (pointer: string) => pointer.replace(/^\/(?:body|query|path)\//, "").replace(/\//g, ".");
    const fields = Object.keys(operation.moneyFields.fields).map(field);
    // When it waits: a money field it changes, a value that makes something buyable, or a record a price or discount selects by.
    const when = [
      ...(fields.length > 0 ? [`it changes ${fields.join(", ")} from the stored value`] : []),
      ...(operation.moneyFields.buyable ?? []).map((rule) =>
        rule.input && rule.equals ? `it sets ${field(rule.input)} to ${rule.equals.map((value) => JSON.stringify(value)).join(" or ")}`
          : rule.input ? `it sends ${field(rule.input)}`
            : "what it changes is on sale"),
      ...(operation.moneyFields.references && Object.keys(operation.moneyFields.references).length > 0
        ? ["it changes a tag, segment, collection or place that a discount, price list or invoice terms select by"]
        : []),
    ];
    if (when.length > 0) rules.push(`Needs the merchant's approval only when ${when.join("; or when ")}. Otherwise it runs at once.`);
  }
  if (operation.batch === "forbidden") rules.push("Not allowed in steps[].");
  if (operation.artifactOutput) {
    const { inlineMaxBytes, inlineOnRequest } = operation.artifactOutput;
    rules.push(!inlineMaxBytes
      ? "Returns a one-use artifact resource link."
      : inlineOnRequest
        ? `Returns a one-use artifact resource link; scalius_read with inline:true also returns the file's text in artifact.text up to ${inlineMaxBytes} bytes ({untrusted: ...} when it names customers).`
        : `Returns the file's text in artifact.text up to ${inlineMaxBytes} bytes; a larger one only as a one-use artifact resource link.`);
  }
  return rules;
}

export function describeOperationBrief(operation: AgentOperationManifestEntry, detail: "compact" | "examples" = "compact") {
  const path = parameterList(operation, "path");
  const query = parameterList(operation, "query");
  const filled = filledRepeatKey(operation);
  const body = bodyFields(inputParts(operation).bodySchema).filter((field) => filled === null || !field.startsWith(`${filled}!:`));
  const notes = fieldNotes(operation);
  if (filled) delete notes[filled];
  const rules = writeRules(operation);
  return {
    operationId: operation.operationId,
    purpose: operation.summary,
    ...(operation.when ?? operation.description ? { when: (operation.when ?? operation.description)!.slice(0, 240) } : {}),
    risk: operation.risk,
    stability: operation.stability,
    inputs: {
      ...(path.length > 0 ? { path } : {}),
      ...(query.length > 0 ? { query } : {}),
      ...(body.length > 0 ? { body } : {}),
      ...(Object.keys(notes).length > 0 ? { notes } : {}),
    },
    revision: operation.revision,
    idempotency: operation.idempotency,
    dryRun: dryRunSupportOf(operation),
    ...(rules.length > 0 ? { rules } : {}),
    example: exampleInput(operation, detail === "examples"),
    returns: responseFields(operation),
  };
}

export type AgentOperationDescription =
  | { kind: "described"; value: Record<string, unknown> }
  | { kind: "resource"; value: Record<string, unknown>; uri: string };

/** One operation at the requested detail. A full schema over 32 KiB becomes a resource reference. */
export function describeForAgent(operation: AgentOperationManifestEntry, detail: AgentDescribeDetail): AgentOperationDescription {
  const rules = writeRules(operation);
  const full = {
    ...describeOperation(operation),
    dryRun: dryRunSupportOf(operation),
    ...(rules.length > 0 ? { rules } : {}),
    example: exampleInput(operation, false),
  };
  const fullBytes = bytes(full);
  if (detail === "full") {
    if (fullBytes <= FULL_DESCRIBE_MAX_BYTES) return { kind: "described", value: full };
    const uri = `scalius://ops/${operation.operationId}`;
    return {
      kind: "resource",
      uri,
      value: {
        ...describeOperationBrief(operation, "compact"),
        bytes: fullBytes,
        resource: uri,
        note: "The full schema is larger than one result; read the resource, or use detail compact.",
      },
    };
  }
  const brief = describeOperationBrief(operation, detail);
  return { kind: "described", value: bytes(brief) <= fullBytes ? brief : full };
}
