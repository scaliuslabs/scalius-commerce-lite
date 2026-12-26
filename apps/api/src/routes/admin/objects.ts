// Static object operations: agents discover the fields at runtime; apps own
// their definitions in manifests and staff edit only types in custom.*.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { isoTimestampSchema } from "../../schemas/timestamps";
import type { Context } from "hono";
import {
  createObjectType, deleteObjectType, getObjectType, listObjectTypes, updateObjectType,
  deleteObjectEntry, getObjectEntry, listObjectRecords, upsertObjectRecord,
} from "@scalius/core/modules/objects";
import { objectFieldSchema, OBJECT_STATUSES, OBJECT_TYPES_MAX, type ObjectField } from "@scalius/shared/plugins/objects";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import { ForbiddenError, NotFoundError, ValidationError } from "../../utils/api-error";
import { created, ok } from "../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  successEnvelope,
} from "../../schemas/responses";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { appReadsObjectsOf, type AppReader } from "@scalius/core/modules/events";

const app = adminRouter();
const TAG = "Admin - Objects";
const statusSchema = z.enum(OBJECT_STATUSES);
const scalar = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const bound = z.union([z.string(), z.number().finite()]);
const range = z.object({ gte: bound.optional(), gt: bound.optional(), lte: bound.optional(), lt: bound.optional() }).strict()
  .refine((bounds) => Object.keys(bounds).length > 0);
type WhereValue = z.infer<typeof scalar> | z.infer<typeof range>;
const indexSchema = z.union([z.string(), z.array(z.string()).min(1).max(4)]);
const fieldSchema = namedSharedSchema(objectFieldSchema, "ObjectField");
const typeBody = z.object({
  type: z.string().regex(/^[a-z][a-z0-9_]{1,47}$/),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional(),
  fields: z.array(fieldSchema).min(1).max(40),
  display: z.string().optional(),
  indexes: z.array(indexSchema).max(4).optional(),
  unique: z.array(indexSchema).max(2).optional(),
  handle: z.boolean().optional(),
  storefront: z.boolean().optional(),
  admin: z.enum(["none", "read", "edit"]).optional(),
  events: z.boolean().optional(),
}).strict();
const typeSchema = z.object({
  id: z.string(), handle: z.string(), namespace: z.string(), type: z.string(), name: z.string(),
  description: z.string().nullable(), fields: z.array(fieldSchema),
  indexes: z.array(indexSchema), unique: z.array(indexSchema), display: z.string().nullable(),
  storefront: z.boolean(), admin: z.enum(["none", "read", "edit"]), events: z.boolean(), handleEnabled: z.boolean(),
  totals: z.record(z.string(), z.object({ by: z.array(z.string()), sum: z.array(z.string()).optional() })).optional(),
  owner: z.enum(["merchant", "app"]), recordCount: z.number().int(), revision: z.number().int(),
  createdAt: isoTimestampSchema, updatedAt: isoTimestampSchema,
}).openapi("ObjectType");
// The sealed representation an `object` webhook delivery carries, so a
// truncated delivery's fetch hint (objects.get) answers the same shape.
const recordSchema = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.object, "ObjectRecord");
const typeParam = z.object({ type: z.string().min(1).max(160) });
const recordParams = typeParam.extend({ id: z.string().min(1).max(128) });
const revisionQuery = z.object({ expectedRevision: z.coerce.number().int().min(1) });
const deletedResponse = jsonResponse("Deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) })));

app.use("*", async (c, next) => {
  await next();
});

async function accessibleType(c: Context, handle: string, { edit = false, counted = false } = {}) {
  const type = await getObjectType(c.get("db"), handle, { counted });
  if (!type || type.admin === "none") throw new NotFoundError("Object type not found");
  const principal = c.get("pluginPrincipal") as AppReader | undefined;
  if (principal && !appReadsObjectsOf(principal, type.namespace)) throw new ForbiddenError("An app may access only its own or custom object types");
  if (edit && type.admin !== "edit") throw new ForbiddenError("This object type is read-only");
  return type;
}

async function customType(c: Context, handle: string) {
  const type = await accessibleType(c, handle, { counted: true });
  if (type.namespace !== "custom") throw new ForbiddenError("App object types are owned by the app manifest");
  return type;
}

/** Schema uses wire values (money as `{ amountMinor, currency }`, decimals as text or numbers), matching the field codec. */
export function objectFieldsJsonSchema(fields: Pick<ObjectField, "key" | "name" | "type" | "to" | "required" | "validations">[]) {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const field of fields) {
    const list = field.type.startsWith("list.");
    const item = list ? field.type.slice(5) : field.type;
    let value: Record<string, unknown> = item === "json" ? {} : {
      type: item === "boolean" ? "boolean" : item === "integer" ? "integer" : item === "decimal" ? ["number", "string"] : "string",
    };
    if (item === "date") value.format = "date";
    if (item === "date_time") value.format = "date-time";
    if (item === "url") value.format = "uri";
    if (field.validations?.choices) value.enum = field.validations.choices;
    if (field.validations?.regex) value.pattern = field.validations.regex;
    if (item === "money") {
      // Integer minor units of the store currency; bounds are minor units too.
      const amountMinor: Record<string, unknown> = { type: "integer", minimum: Number(field.validations?.min ?? 0) };
      if (field.validations?.max != null) amountMinor.maximum = Number(field.validations.max);
      value = { type: "object", properties: { amountMinor, currency: { type: "string", description: "The store currency (ISO 4217)." } }, required: ["amountMinor", "currency"], additionalProperties: false };
    } else {
      if (field.validations?.min != null) value[item === "integer" || item === "decimal" ? "minimum" : "minLength"] = Number(field.validations.min);
      if (field.validations?.max != null) value[item === "integer" || item === "decimal" ? "maximum" : "maxLength"] = Number(field.validations.max);
    }
    properties[field.key] = { ...(list ? { type: "array", items: value } : value), title: field.name, ...(field.to ? { "x-object-type": field.to } : {}) };
  }
  return { type: "object", properties, required: fields.filter((field) => field.required).map((field) => field.key), additionalProperties: false };
}

export function objectWhereQuery(url: string): Record<string, WhereValue> | undefined {
  const query = new URL(url).searchParams;
  let where: Record<string, WhereValue> = {};
  if (query.has("where")) {
    try { where = z.record(z.string(), z.union([scalar, range])).parse(JSON.parse(query.get("where")!)); }
    catch { throw new ValidationError("where must be a JSON object of values, or of ranges such as {\"gte\": \"2026-12-01\", \"lt\": \"2027-01-01\"}"); }
  }
  for (const [key, value] of query) {
    const match = /^where\[([a-z][a-z0-9_]{0,63})\]$/.exec(key);
    if (!match) {
      if (key.startsWith("where[")) throw new ValidationError("Invalid where field name");
      continue;
    }
    if (Object.hasOwn(where, match[1]!)) throw new ValidationError("A where field may appear only once");
    Object.defineProperty(where, match[1]!, { value, enumerable: true, writable: true, configurable: true });
  }
  if (Object.keys(where).length > 4) throw new ValidationError("Filter on at most four indexed fields");
  return Object.keys(where).length ? where : undefined;
}

app.openapi(createRoute({
  operationId: "objects.types.list",
  permission: PERMISSIONS.OBJECTS_VIEW,
  when: "Use when listing custom object types.", method: "get", path: "/types", tags: [TAG], summary: "List object types available to staff",
  description: "Oldest first. An app sees the merchant's custom types and its own.",
  request: { query: z.object(boundedPageQuery(OBJECT_TYPES_MAX)) },
  responses: { 200: jsonResponse("Object types", successEnvelope(z.object({ types: z.array(typeSchema), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const principal = c.get("pluginPrincipal") as AppReader | undefined;
  const query = c.req.valid("query");
  const types = (await listObjectTypes(c.get("db")))
    .filter((type) => type.admin !== "none" && (!principal || appReadsObjectsOf(principal, type.namespace)))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  const page = boundedPage(types, { name: "object_types", cursor: query.cursor, limit: query.limit, id: (type) => type.id, sort: { kind: "text", value: (type) => type.createdAt } });
  return ok(c, { types: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "objects.types.create",
  permission: PERMISSIONS.OBJECTS_EDIT,
  when: "Use when defining a new custom object type (custom.*) to store structured data.", method: "post", path: "/types", tags: [TAG], summary: "Create a merchant object type",
  description: "Creates only in custom.*. App object types are manifest-owned.",
  request: { body: jsonBody(typeBody) },
  responses: { 201: jsonResponse("Created type", successEnvelope(z.object({ type: typeSchema }))) },
  errors: [409],
}), async (c) => created(c, { type: await createObjectType(c.get("db"), c.req.valid("json")) }));

app.openapi(createRoute({
  operationId: "objects.types.get",
  permission: PERMISSIONS.OBJECTS_VIEW,
  when: "Use when reading a custom object type and its schema.", method: "get", path: "/types/{type}", tags: [TAG], summary: "Get an object type and its record JSON Schema",
  request: { params: typeParam },
  responses: { 200: jsonResponse("Object type", successEnvelope(z.object({ type: typeSchema, jsonSchema: z.record(z.string(), z.unknown()) }))) },
}), async (c) => {
  const type = await accessibleType(c, c.req.valid("param").type, { counted: true });
  return ok(c, { type, jsonSchema: objectFieldsJsonSchema(type.fields) });
});

app.openapi(createRoute({
  operationId: "objects.types.update",
  permission: PERMISSIONS.OBJECTS_EDIT,
  agent: { revision: "required" },
  when: "Use when changing a custom object type.", method: "patch", path: "/types/{type}", tags: [TAG], summary: "Update a merchant object type at its current revision",
  request: { params: typeParam, body: jsonBody(typeBody.omit({ type: true }).extend({ expectedRevision: z.number().int().min(1) })) },
  responses: { 200: jsonResponse("Updated type", successEnvelope(z.object({ type: typeSchema }))) },
  errors: [409],
}), async (c) => {
  const type = await customType(c, c.req.valid("param").type);
  return ok(c, { type: await updateObjectType(c.get("db"), type.id, c.req.valid("json")) });
});

app.openapi(createRoute({
  operationId: "objects.types.delete",
  permission: PERMISSIONS.OBJECTS_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a custom object type and its records.", method: "delete", path: "/types/{type}", tags: [TAG], summary: "Delete a merchant object type and its records",
  request: { params: typeParam, query: revisionQuery }, errors: [409], responses: { 200: deletedResponse },
}), async (c) => {
  const type = await customType(c, c.req.valid("param").type);
  await deleteObjectType(c.get("db"), type.id, c.req.valid("query").expectedRevision);
  return ok(c, { id: type.id, deleted: true as const });
});

app.openapi(createRoute({
  operationId: "objects.list",
  permission: PERMISSIONS.OBJECTS_VIEW,
  agent: { limits: { response: 131_072 } },
  when: "Use when listing custom object records with indexed filters.", method: "get", path: "/{type}", tags: [TAG], summary: "List object records using indexed filters and a cursor",
  description: "where accepts a JSON object or bracket parameters such as where[customer]=cus_123; a money field matches its integer minor units of the store currency (where[price]=1250). In the JSON object the field after the given values may take a range, {\"day\": {\"gte\": \"2026-12-01\", \"lt\": \"2027-01-01\"}} (gte, gt, lte, lt), which also orders the page. Only index-leading fields may filter or sort; an index a change of the type just added answers 409 object_index_building until it is built.",
  errors: [409],
  request: { params: typeParam, query: z.object({
    where: z.string().max(4096).optional(), cursor: z.string().max(4096).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50), status: statusSchema.optional(),
    orderBy: z.string().max(64).optional(), direction: z.enum(["asc", "desc"]).optional(),
  }) },
  responses: { 200: jsonResponse("Object records", successEnvelope(z.object({ records: z.array(recordSchema), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const type = await accessibleType(c, c.req.valid("param").type);
  const { where: _where, orderBy, direction, ...query } = c.req.valid("query");
  const where = objectWhereQuery(c.req.url);
  // Bracket query strings are converted only where the declared field is typed.
  for (const [key, value] of Object.entries(where ?? {})) {
    const field = type.fields.find((field) => field.key === key);
    if (typeof value !== "string") continue;
    if (field?.type === "integer" && /^-?\d+$/.test(value)) where![key] = Number(value);
    if (field?.type === "money" && /^-?\d{1,16}$/.test(value)) where![key] = Number(value);
    if (field?.type === "boolean" && (value === "true" || value === "false")) where![key] = value === "true";
  }
  return ok(c, await listObjectRecords(c.get("db"), type.id, { ...query, where, ...(orderBy ? { orderBy: { field: orderBy, direction } } : {}) }));
});

app.openapi(createRoute({
  operationId: "objects.get",
  permission: PERMISSIONS.OBJECTS_VIEW,
  agent: { limits: { response: 131_072 } },
  when: "Use when reading one custom object record.", method: "get", path: "/{type}/{id}", tags: [TAG], summary: "Get an object record",
  request: { params: recordParams },
  responses: { 200: jsonResponse("Object record", successEnvelope(z.object({ record: recordSchema }))) },
}), async (c) => {
  const { type: handle, id } = c.req.valid("param");
  const type = await accessibleType(c, handle);
  const record = await getObjectEntry(c.get("db"), type.id, id);
  if (!record) throw new NotFoundError("Object record not found");
  return ok(c, { record });
});

app.openapi(createRoute({
  operationId: "objects.upsert",
  permission: PERMISSIONS.OBJECTS_EDIT,
  agent: { limits: { response: 131_072 }, revision: "required" },
  when: "Use when creating or replacing a custom object record.", method: "put", path: "/{type}/{id}", tags: [TAG], summary: "Create or replace an object record at its current revision",
  description: "expectedRevision=null requires a new id; an integer requires the matching existing revision. Data is validated against the object type.",
  request: { params: recordParams, body: jsonBody(z.object({
    data: z.record(z.string(), z.unknown()), expectedRevision: z.number().int().min(1).nullable(),
    handle: z.string().max(100).optional(), status: statusSchema.optional(), position: z.number().int().min(0).max(1_000_000).optional(),
  }).strict()) },
  responses: { 200: jsonResponse("Saved record", successEnvelope(z.object({ record: recordSchema }))) },
  errors: [409],
}), async (c) => {
  const { type: handle, id } = c.req.valid("param");
  const type = await accessibleType(c, handle, { edit: true });
  return ok(c, { record: await upsertObjectRecord(c.get("db"), type.id, id, c.req.valid("json")) });
});

app.openapi(createRoute({
  operationId: "objects.delete",
  permission: PERMISSIONS.OBJECTS_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting one custom object record.", method: "delete", path: "/{type}/{id}", tags: [TAG], summary: "Delete an object record at its current revision",
  request: { params: recordParams, query: revisionQuery }, errors: [409], responses: { 200: deletedResponse },
}), async (c) => {
  const { type: handle, id } = c.req.valid("param");
  const type = await accessibleType(c, handle, { edit: true });
  await deleteObjectEntry(c.get("db"), type.id, id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

export { app as adminObjectRoutes };
