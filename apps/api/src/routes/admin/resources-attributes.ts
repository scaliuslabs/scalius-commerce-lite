// Product attributes in the stable app API (operation-registry/README.md), for
// a PIM, catalogue-sync or feed app, mounted at /admin/resources:
//
//   - attributes (`AttributeResource`, /attributes): the typed spec
//     definitions (text, number with a unit, yes/no, enum), trashed and
//     restored as the dashboard does;
//   - attribute values (`AttributeValueResource`, /attributes/{id}/values):
//     the normalized vocabulary of a text or enum attribute, each value its
//     own resource with its own revision, so two syncs editing different
//     values never refuse each other and a vocabulary of thousands never
//     rides on an attribute read;
//   - attribute groups (`AttributeGroupResource`, /attribute-groups): the
//     spec table's sections;
//   - attribute sets (`AttributeSetResource`, /attribute-sets/{categoryId}):
//     a category's own set and what it inherits, under a revision of its own
//     (apart from the category's), so a set change never refuses a category
//     edit.
//
// A product's values are part of the product (`ProductResource.attributes`,
// `products.update`). Every write answers the written resource and takes the
// revision it read (stale: 409 with the kind's `*_revision_conflict`). The
// dashboard's own page-numbered lists, bulk trash/restore, permanent delete,
// reorders and type conversion stay its beta `dashboard.attribute*` operations.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { MiddlewareHandler } from "hono";
import { eq, gte, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { attributeGroups, attributeValues, productAttributes } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import {
  createAttribute,
  createAttributeGroup,
  createAttributeValueRow,
  deleteAttribute,
  deleteAttributeValueRow,
  getCategoryAttributeSet,
  MAX_ATTRIBUTE_REQUEST_IDS,
  readAttributeGroupRecords,
  readAttributeRecords,
  readAttributeValueRecords,
  replaceCategoryAttributeSet,
  restoreAttribute,
  trashAttributeGroup,
  updateAttribute,
  updateAttributeGroup,
  updateAttributeValueRow,
  type AttributeGroupRecord,
  type AttributeRecord,
  type AttributeValueRecord,
} from "@scalius/core/modules/attributes";
import {
  ATTRIBUTE_FACET_DISPLAYS,
  ATTRIBUTE_GROUP_NAME_MAX_LENGTH,
  ATTRIBUTE_UNIT_MAX_LENGTH,
  ATTRIBUTE_VALUE_MAX_LENGTH,
  ATTRIBUTE_VALUE_TYPES,
} from "@scalius/shared/catalog-attributes";
import { keysetOrderBy } from "@scalius/core/utils/keyset";
import { created, ok } from "../../utils/api-response";
import { NotFoundError } from "../../utils/api-error";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../schemas/timestamps";
import { nextCursorSchema } from "../../utils/bounded-page";
import { epochSeconds, resourcePage, resourcePageQuery, resourcePageQueryWith, updatedOrder } from "../../utils/resource-page";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { projectionRefresh } from "./attributes-typed";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
};
app.use("*", noStore);

const TAG = "App API - Attributes";
const writeResponses = { ...errorResponses, 409: conflictResponse };
const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);
const revisionField = (noun: string) => z.number().int().min(1)
  .openapi({ description: `The ${noun}'s \`revision\` you read; a ${noun} changed since is refused with 409 and nothing changes.` });
const expectedRevisionQuery = (noun: string) => z.object({
  expectedRevision: z.coerce.number().int().min(1)
    .openapi({ description: `The ${noun}'s \`revision\` you read; a ${noun} changed since is refused with 409 and nothing changes.` }),
});
const recordId = z.string().trim().min(1).max(180);
const sortOrder = z.number().int().min(0).max(10_000);
/** A write body that names nothing to change besides its revision is refused. */
const changesSomething = (value: object) => Object.keys(value).length > 1;
const NOTHING_TO_CHANGE = "Send at least one field to change.";

// ─── Attributes ──────────────────────────────────────────────────────────────

const AttributeResource = z.object({
  id: z.string(),
  name: z.string().openapi({ description: "2 to 100 characters, unique in the store (any case), trashed attributes included." }),
  slug: z.string().openapi({ description: "The storefront filter's query key: lowercase letters, digits and hyphens, unique in the store." }),
  valueType: z.enum(ATTRIBUTE_VALUE_TYPES).openapi({
    description: "`text` (free text, optional preset values), `number` (a number, with `unit`), `boolean` (yes or no) or `enum` (one of its values, `attribute_values.list`). Fixed once created: changing it rewrites every product value, which stays the dashboard's.",
  }),
  unit: z.string().nullable().openapi({ description: "A number attribute's unit (`inch`, `GB`); null for every other type." }),
  groupId: z.string().nullable().openapi({ description: "Its attribute group (`attribute_groups.get`); null when ungrouped." }),
  sortOrder: z.number().int().openapi({ description: "Its place in the spec table, lowest first (ties by name)." }),
  filterable: z.boolean().openapi({ description: "Buyers filter listings by it." }),
  keySpec: z.boolean().openapi({ description: "Shown on spec cards and in the buy box." }),
  highlight: z.boolean().openapi({ description: "Shown as an at-a-glance chip near the price." }),
  facetDisplay: z.enum(ATTRIBUTE_FACET_DISPLAYS).openapi({
    description: "How its filter shows: `checkbox`, `range` (number only), `swatch` (enum only) or `search_list`.",
  }),
  revision: z.number().int().min(1).openapi({ description: "Send it as `expectedRevision` to change, trash or restore the attribute; every change advances it." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  deletedAt: nullableIsoTimestampSchema.openapi({ description: "When it was moved to the trash; null when it is not in the trash." }),
}).openapi("AttributeResource");

type AttributeResourceData = z.infer<typeof AttributeResource>;

function attributeResource(record: AttributeRecord): AttributeResourceData {
  return {
    ...record,
    revision: Number(record.revision),
    sortOrder: Number(record.sortOrder),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    deletedAt: iso(record.deletedAt),
  };
}

async function readAttributeResources(db: Database, ids: readonly string[]): Promise<AttributeResourceData[]> {
  return (await readAttributeRecords(db, ids)).map(attributeResource);
}

/** The attribute as it is now, in the trash or not. */
async function readAttributeResource(db: Database, id: string): Promise<AttributeResourceData> {
  const [attribute] = await readAttributeResources(db, [id]);
  if (!attribute) throw new NotFoundError("Attribute not found");
  return attribute;
}

const attributeEnvelope = successEnvelope(z.object({ attribute: AttributeResource }));
const attributeParams = z.object({ id: recordId });

app.openapi(createRoute({
  operationId: "dashboard.resources.attributes.list",
  // The stable app API's attributes (routes/admin/resources-attributes.ts),
  // under the dashboard's own attribute permissions.
  permission: PERMISSIONS.ATTRIBUTES_VIEW,
  // A PIM's typed attributes, their values and groups, and category attribute
  // sets (read_products, write_products). Every write that is not a create
  // takes the record's required revision; deleting a value or a group, or
  // trashing an attribute, is destructive.
  when: "Use when a PIM or feed app syncs the store's product attributes (spec fields and filters) page by page by updatedAt.",
  method: "get",
  path: "/attributes",
  tags: [TAG],
  summary: "List product attributes, least recently updated first",
  description: "Attributes (AttributeResource) in (updatedAt, id) order. Start a sync with updatedSince and follow nextCursor; trashed=true lists the trash instead. Values of text and enum attributes are their own list (`attribute_values.list`).",
  request: {
    query: z.object({
      ...resourcePageQuery,
      groupId: recordId.optional().openapi({ description: "Only the attributes of this group." }),
      trashed: z.enum(["true", "false"]).optional().openapi({ description: "true lists trashed attributes instead." }),
    }),
  },
  responses: {
    200: jsonResponse("A page of attributes", successEnvelope(z.object({ attributes: z.array(AttributeResource), nextCursor: nextCursorSchema }))),
    ...errorResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const where: SQL[] = [query.trashed === "true" ? isNotNull(productAttributes.deletedAt) : isNull(productAttributes.deletedAt)];
  if (query.updatedSince) where.push(gte(sql`${productAttributes.updatedAt}`, epochSeconds(query.updatedSince)));
  if (query.groupId) where.push(eq(productAttributes.groupId, query.groupId));
  const order = updatedOrder(productAttributes.updatedAt, productAttributes.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: productAttributes.id }).from(productAttributes).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readAttributeResources(db, ids),
  });
  return ok(c, { attributes: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attributes.get",
  permission: PERMISSIONS.ATTRIBUTES_VIEW,
  when: "Use when an app reads one product attribute's type, unit, group and filter settings.",
  method: "get",
  path: "/attributes/{id}",
  tags: [TAG],
  summary: "Get a product attribute",
  description: "The attribute, in the trash or not (`deletedAt`), with the revision to change it at.",
  request: { params: attributeParams },
  responses: { 200: jsonResponse("The attribute", attributeEnvelope), ...errorResponses },
}), async (c) => ok(c, { attribute: await readAttributeResource(c.get("db"), c.req.valid("param").id) }));

const attributeName = z.string().trim().min(2).max(100);
const attributeSlug = z.string().trim().min(2).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const attributeUnit = z.string().trim().min(1).max(ATTRIBUTE_UNIT_MAX_LENGTH).nullable();
const valueText = z.string().trim().min(1).max(ATTRIBUTE_VALUE_MAX_LENGTH);

const createAttributeBody = z.object({
  name: attributeName,
  slug: attributeSlug.optional().openapi({ description: "Omit to derive it from the name; a taken one gets a -2, -3… suffix. Storefront query keys (`brand`, `category`, `q`, `sort`…) are refused." }),
  valueType: z.enum(ATTRIBUTE_VALUE_TYPES).default("text"),
  unit: attributeUnit.optional().openapi({ description: "Number attributes only." }),
  groupId: recordId.nullable().optional().openapi({ description: "A live attribute group; null or omitted leaves it ungrouped." }),
  sortOrder: sortOrder.optional().openapi({ description: "Default 0." }),
  filterable: z.boolean().default(true),
  keySpec: z.boolean().default(false),
  highlight: z.boolean().default(false),
  facetDisplay: z.enum(ATTRIBUTE_FACET_DISPLAYS).optional().openapi({ description: "Omit for the type's default (`range` for numbers, `checkbox` otherwise)." }),
  values: z.array(valueText).max(500).optional().openapi({
    description: "A text or enum attribute's first values, in order (duplicates in any case kept once); add more with `attribute_values.create`.",
  }),
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.attributes.create",
  permission: PERMISSIONS.ATTRIBUTES_CREATE,
  agent: { batch: "forbidden" },
  when: "Use when an app adds a product spec attribute (screen size in inches, material, colour) with its first values.",
  method: "post",
  path: "/attributes",
  tags: [TAG],
  summary: "Create a product attribute",
  description: "Creates a typed attribute, with a text or enum attribute's first values. A name or slug another attribute has (trashed ones included) is refused with 409 `conflict`; a unit on anything but a number, values on a number or yes/no attribute, or a filter display the type does not suit with 400.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(createAttributeBody) },
  responses: { 201: jsonResponse("The attribute", attributeEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { values, ...body } = c.req.valid("json");
  const { attribute } = await createAttribute(db, { ...body, ...(values ? { options: dedupeValues(values) } : {}) });
  return created(c, { attribute: await readAttributeResource(db, attribute.id) });
});

/** Values kept once each, any case, in the order given. */
function dedupeValues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const updateAttributeBody = z.object({
  expectedRevision: revisionField("attribute"),
  name: attributeName.optional(),
  slug: attributeSlug.optional(),
  unit: attributeUnit.optional().openapi({ description: "A number attribute's unit; null removes it. A new unit rewrites the text of every product value (`15.6 inch`)." }),
  groupId: recordId.nullable().optional().openapi({ description: "A live attribute group; null ungroups it." }),
  sortOrder: sortOrder.optional(),
  filterable: z.boolean().optional(),
  keySpec: z.boolean().optional(),
  highlight: z.boolean().optional(),
  facetDisplay: z.enum(ATTRIBUTE_FACET_DISPLAYS).optional(),
}).strict().refine(changesSomething, NOTHING_TO_CHANGE);

app.openapi(createRoute({
  operationId: "dashboard.resources.attributes.update",
  permission: PERMISSIONS.ATTRIBUTES_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app renames a product attribute or changes its unit, group, order or filter settings at the revision it read.",
  method: "patch",
  path: "/attributes/{id}",
  tags: [TAG],
  summary: "Change a product attribute under the revision you read",
  description: "Patch semantics: fields left out keep their value. The type is fixed; values change with `attribute_values.*`. A trashed attribute is not_found here: restore it first.",
  request: { params: attributeParams, headers: idempotencyKeyHeaderSchema, body: jsonBody(updateAttributeBody) },
  responses: { 200: jsonResponse("The attribute", attributeEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { expectedRevision, ...patch } = c.req.valid("json");
  await updateAttribute(db, id, patch, projectionRefresh(db), { expectedRevision });
  return ok(c, { attribute: await readAttributeResource(db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attributes.trash",
  permission: PERMISSIONS.ATTRIBUTES_DELETE,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app moves a product attribute no product uses to the trash.",
  method: "delete",
  path: "/attributes/{id}",
  tags: [TAG],
  summary: "Move a product attribute to the trash",
  description: "Refused with 409 `conflict` while any product has a value of it (clear them with `products.update` first) or when it is already in the trash. Answers the trashed attribute; `attributes.restore` brings it back.",
  request: { params: attributeParams, headers: idempotencyKeyHeaderSchema, query: expectedRevisionQuery("attribute") },
  responses: { 200: jsonResponse("The trashed attribute", attributeEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  await deleteAttribute(db, id, { expectedRevision: c.req.valid("query").expectedRevision });
  return ok(c, { attribute: await readAttributeResource(db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attributes.restore",
  permission: PERMISSIONS.ATTRIBUTES_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app brings a trashed product attribute back.",
  method: "post",
  path: "/attributes/{id}/restore",
  tags: [TAG],
  summary: "Restore a product attribute from the trash",
  description: "Refused with 409 `conflict` when it is not in the trash or a live attribute now has its name or slug.",
  request: {
    params: attributeParams,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({ expectedRevision: revisionField("attribute") }).strict()),
  },
  responses: { 200: jsonResponse("The restored attribute", attributeEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  await restoreAttribute(db, id, { expectedRevision: c.req.valid("json").expectedRevision });
  return ok(c, { attribute: await readAttributeResource(db, id) });
});

// ─── Attribute values ────────────────────────────────────────────────────────

const AttributeValueResource = z.object({
  id: z.string(),
  attributeId: z.string(),
  value: z.string().openapi({ description: "The text buyers see, 1 to 200 characters; unique in its attribute (any case)." }),
  sortOrder: z.number().int().openapi({ description: "Its place in the attribute's filter, lowest first." }),
  swatchHex: z.string().nullable().openapi({ description: "An enum value's swatch colour (`#rrggbb`); null for none." }),
  revision: z.number().int().min(1).openapi({ description: "Send it as `expectedRevision` to change or delete the value; every change advances it." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("AttributeValueResource");

type AttributeValueResourceData = z.infer<typeof AttributeValueResource>;

function attributeValueResource(record: AttributeValueRecord): AttributeValueResourceData {
  return {
    id: record.id,
    attributeId: record.attributeId,
    value: record.value,
    sortOrder: Number(record.sortOrder),
    swatchHex: record.swatchHex,
    revision: Number(record.revision),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/** Live values by id, in the order asked; a deleted or unknown one is left out. */
async function readAttributeValueResources(db: Database, ids: readonly string[]): Promise<AttributeValueResourceData[]> {
  return (await readAttributeValueRecords(db, ids))
    .filter((record) => record.deletedAt === null)
    .map(attributeValueResource);
}

/** The attribute's live value, or not_found. */
async function readAttributeValueResource(db: Database, attributeId: string, valueId: string): Promise<AttributeValueResourceData> {
  const [value] = await readAttributeValueResources(db, [valueId]);
  if (!value || value.attributeId !== attributeId) throw new NotFoundError("Attribute value not found");
  return value;
}

const valueEnvelope = successEnvelope(z.object({ attributeValue: AttributeValueResource }));
const valueParams = z.object({ id: recordId, valueId: recordId });

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_values.list",
  permission: PERMISSIONS.ATTRIBUTES_VIEW,
  when: "Use when an app syncs the allowed values of a text or list attribute (sizes, materials) page by page.",
  method: "get",
  path: "/attributes/{id}/values",
  tags: [TAG],
  summary: "List an attribute's values, least recently updated first",
  description: "The live values of a text or enum attribute (AttributeValueResource) in (updatedAt, id) order; `sortOrder` is their order for buyers. Start a sync with updatedSince and follow nextCursor. A deleted value is no longer listed. Number and yes/no attributes have none.",
  request: { params: attributeParams, query: z.object(resourcePageQueryWith(100, 50)) },
  responses: {
    200: jsonResponse("A page of values", successEnvelope(z.object({ attributeValues: z.array(AttributeValueResource), nextCursor: nextCursorSchema }))),
    ...errorResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const query = c.req.valid("query");
  const attribute = await db.select({ id: productAttributes.id }).from(productAttributes).where(eq(productAttributes.id, id)).get();
  if (!attribute) throw new NotFoundError("Attribute not found");
  const where: SQL[] = [eq(attributeValues.attributeId, id), isNull(attributeValues.deletedAt)];
  if (query.updatedSince) where.push(gte(sql`${attributeValues.updatedAt}`, epochSeconds(query.updatedSince)));
  const order = updatedOrder(attributeValues.updatedAt, attributeValues.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: attributeValues.id }).from(attributeValues).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readAttributeValueResources(db, ids),
  });
  return ok(c, { attributeValues: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_values.get",
  permission: PERMISSIONS.ATTRIBUTES_VIEW,
  when: "Use when an app reads one value of a product attribute with its order and swatch colour.",
  method: "get",
  path: "/attributes/{id}/values/{valueId}",
  tags: [TAG],
  summary: "Get one value of an attribute",
  description: "A live value of the attribute, with the revision to change it at; a deleted value is not_found.",
  request: { params: valueParams },
  responses: { 200: jsonResponse("The value", valueEnvelope), ...errorResponses },
}), async (c) => {
  const { id, valueId } = c.req.valid("param");
  return ok(c, { attributeValue: await readAttributeValueResource(c.get("db"), id, valueId) });
});

const swatchHex = z.string().regex(/^#[0-9a-fA-F]{6}$/u).nullable()
  .openapi({ description: "An enum value's swatch colour, `#rrggbb` (stored lowercase); null for none." });

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_values.create",
  permission: PERMISSIONS.ATTRIBUTES_EDIT,
  agent: { batch: "forbidden" },
  when: "Use when an app adds an allowed value to a product attribute, such as a new material or colour.",
  method: "post",
  path: "/attributes/{id}/values",
  tags: [TAG],
  summary: "Add a value to an attribute",
  description: "Adds a value to a live text or enum attribute (an enum attribute's products pick from these; a text attribute offers them as presets). A value the attribute has (any case) is refused with 409 `conflict`; number and yes/no attributes take none (400).",
  request: {
    params: attributeParams,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      value: valueText,
      swatchHex: swatchHex.optional(),
      sortOrder: sortOrder.optional().openapi({ description: "Omit to add it last." }),
    }).strict()),
  },
  responses: { 201: jsonResponse("The value", valueEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { value } = await createAttributeValueRow(db, id, c.req.valid("json"));
  return created(c, { attributeValue: await readAttributeValueResource(db, id, value.id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_values.update",
  permission: PERMISSIONS.ATTRIBUTES_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app renames, recolours or reorders one attribute value; products that have it follow a rename.",
  method: "patch",
  path: "/attributes/{id}/values/{valueId}",
  tags: [TAG],
  summary: "Rename, recolour or reorder an attribute value under the revision you read",
  description: "Patch semantics. Renaming an enum value renames it on every product that has it (their `ProductResource.attributes` text); renaming to a value the attribute has is refused with 409 `conflict`.",
  request: {
    params: valueParams,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: revisionField("value"),
      value: valueText.optional(),
      swatchHex: swatchHex.optional(),
      sortOrder: sortOrder.optional(),
    }).strict().refine(changesSomething, NOTHING_TO_CHANGE)),
  },
  responses: { 200: jsonResponse("The value", valueEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id, valueId } = c.req.valid("param");
  const { expectedRevision, ...patch } = c.req.valid("json");
  await updateAttributeValueRow(db, id, valueId, patch, projectionRefresh(db), { expectedRevision });
  return ok(c, { attributeValue: await readAttributeValueResource(db, id, valueId) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_values.delete",
  permission: PERMISSIONS.ATTRIBUTES_EDIT,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app deletes an attribute value, moving the products that have it to another value first.",
  method: "delete",
  path: "/attributes/{id}/values/{valueId}",
  tags: [TAG],
  summary: "Delete an attribute value",
  description: "Deletes the value for good. An enum value products have is refused with 409 `conflict` unless `mergeIntoValueId` names another live value of the same attribute: those products are moved to it first.",
  request: {
    params: valueParams,
    headers: idempotencyKeyHeaderSchema,
    query: expectedRevisionQuery("value").extend({
      mergeIntoValueId: recordId.optional().openapi({ description: "An enum attribute's other live value to move this value's products to." }),
    }),
  },
  responses: { 200: jsonResponse("Deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }))), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id, valueId } = c.req.valid("param");
  const { expectedRevision, mergeIntoValueId } = c.req.valid("query");
  await deleteAttributeValueRow(db, id, valueId, { expectedRevision, mergeIntoValueId }, projectionRefresh(db));
  return ok(c, { id: valueId, deleted: true as const });
});

// ─── Attribute groups ────────────────────────────────────────────────────────

const AttributeGroupResource = z.object({
  id: z.string(),
  name: z.string().openapi({ description: "1 to 80 characters, unique among the store's groups (any case)." }),
  sortOrder: z.number().int().openapi({ description: "Its place in the spec table, lowest first (ties by name)." }),
  revision: z.number().int().min(1).openapi({ description: "Send it as `expectedRevision` to change or delete the group; every change advances it." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("AttributeGroupResource");

type AttributeGroupResourceData = z.infer<typeof AttributeGroupResource>;

function attributeGroupResource(record: AttributeGroupRecord): AttributeGroupResourceData {
  return {
    id: record.id,
    name: record.name,
    sortOrder: Number(record.sortOrder),
    revision: Number(record.revision),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/** Live groups by id, in the order asked; a deleted or unknown one is left out. */
async function readAttributeGroupResources(db: Database, ids: readonly string[]): Promise<AttributeGroupResourceData[]> {
  return (await readAttributeGroupRecords(db, ids))
    .filter((record) => record.deletedAt === null)
    .map(attributeGroupResource);
}

async function readAttributeGroupResource(db: Database, id: string): Promise<AttributeGroupResourceData> {
  const [group] = await readAttributeGroupResources(db, [id]);
  if (!group) throw new NotFoundError("Attribute group not found");
  return group;
}

const groupEnvelope = successEnvelope(z.object({ attributeGroup: AttributeGroupResource }));
const groupName = z.string().trim().min(1).max(ATTRIBUTE_GROUP_NAME_MAX_LENGTH);

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_groups.list",
  permission: PERMISSIONS.ATTRIBUTES_VIEW,
  when: "Use when an app syncs the spec table's attribute groups (Display, Processor) page by page.",
  method: "get",
  path: "/attribute-groups",
  tags: [TAG],
  summary: "List attribute groups, least recently updated first",
  description: "The spec table's groups (AttributeGroupResource, at most 500) in (updatedAt, id) order. Start a sync with updatedSince and follow nextCursor. A deleted group is no longer listed.",
  request: { query: z.object(resourcePageQuery) },
  responses: {
    200: jsonResponse("A page of groups", successEnvelope(z.object({ attributeGroups: z.array(AttributeGroupResource), nextCursor: nextCursorSchema }))),
    ...errorResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const where: SQL[] = [isNull(attributeGroups.deletedAt)];
  if (query.updatedSince) where.push(gte(sql`${attributeGroups.updatedAt}`, epochSeconds(query.updatedSince)));
  const order = updatedOrder(attributeGroups.updatedAt, attributeGroups.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: attributeGroups.id }).from(attributeGroups).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readAttributeGroupResources(db, ids),
  });
  return ok(c, { attributeGroups: page.items, nextCursor: page.nextCursor });
});

const groupParams = z.object({ id: recordId });

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_groups.get",
  permission: PERMISSIONS.ATTRIBUTES_VIEW,
  when: "Use when an app reads one attribute group's name and order.",
  method: "get",
  path: "/attribute-groups/{id}",
  tags: [TAG],
  summary: "Get an attribute group",
  description: "A live group, with the revision to change it at; a deleted group is not_found.",
  request: { params: groupParams },
  responses: { 200: jsonResponse("The group", groupEnvelope), ...errorResponses },
}), async (c) => ok(c, { attributeGroup: await readAttributeGroupResource(c.get("db"), c.req.valid("param").id) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_groups.create",
  permission: PERMISSIONS.ATTRIBUTES_CREATE,
  agent: { batch: "forbidden" },
  when: "Use when an app adds a section to the product spec table, such as Dimensions.",
  method: "post",
  path: "/attribute-groups",
  tags: [TAG],
  summary: "Create an attribute group",
  description: "A section of the spec table (`Display`, `Processor`); attributes join it with `attributes.update` (`groupId`). A name another group has (any case) is refused with 409 `conflict`; a store keeps at most 500 groups.",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({ name: groupName, sortOrder: sortOrder.optional().openapi({ description: "Omit to add it last." }) }).strict()),
  },
  responses: { 201: jsonResponse("The group", groupEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const result = await createAttributeGroup(db, c.req.valid("json"));
  return created(c, { attributeGroup: await readAttributeGroupResource(db, result!.group.id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_groups.update",
  permission: PERMISSIONS.ATTRIBUTES_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app renames or reorders one attribute group at the revision it read.",
  method: "patch",
  path: "/attribute-groups/{id}",
  tags: [TAG],
  summary: "Rename or reorder an attribute group under the revision you read",
  description: "Patch semantics. A name another group has (any case) is refused with 409 `conflict`.",
  request: {
    params: groupParams,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: revisionField("group"),
      name: groupName.optional(),
      sortOrder: sortOrder.optional(),
    }).strict().refine(changesSomething, NOTHING_TO_CHANGE)),
  },
  responses: { 200: jsonResponse("The group", groupEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { expectedRevision, ...patch } = c.req.valid("json");
  await updateAttributeGroup(db, id, patch, { expectedRevision });
  return ok(c, { attributeGroup: await readAttributeGroupResource(db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_groups.delete",
  permission: PERMISSIONS.ATTRIBUTES_DELETE,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app deletes an attribute group; its attributes become ungrouped.",
  method: "delete",
  path: "/attribute-groups/{id}",
  tags: [TAG],
  summary: "Delete an attribute group",
  description: "Deletes the group for good; its attributes become ungrouped (each a change of the attribute) in the same write.",
  request: { params: groupParams, headers: idempotencyKeyHeaderSchema, query: expectedRevisionQuery("group") },
  responses: { 200: jsonResponse("Deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }))), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await trashAttributeGroup(c.get("db"), id, { expectedRevision: c.req.valid("query").expectedRevision });
  return ok(c, { id, deleted: true as const });
});

// ─── Category attribute sets ─────────────────────────────────────────────────

const AttributeSetResource = z.object({
  categoryId: z.string(),
  revision: z.number().int().min(1).openapi({ description: "The revision of the category's own set (not the category's): send it as `expectedRevision` to set it; every change advances it." }),
  attributes: z.array(z.object({
    attributeId: z.string(),
    sortOrder: z.number().int().openapi({ description: "Its place within the set it comes from." }),
    inheritedFromCategoryId: z.string().nullable().openapi({ description: "The ancestor category whose own set lists it; null for the category's own entries." }),
  })).openapi({
    description: "The attributes the category's products are described by: its own set and every ancestor's, live attributes only, root-most first (then sortOrder, then name). Inherited entries change on their ancestor.",
  }),
}).openapi("AttributeSetResource");

type AttributeSetResourceData = z.infer<typeof AttributeSetResource>;

async function readAttributeSetResource(db: Database, categoryId: string): Promise<AttributeSetResourceData> {
  const set = await getCategoryAttributeSet(db, categoryId);
  return {
    categoryId: set.categoryId,
    revision: set.revision,
    attributes: set.attributes.map((entry) => ({
      attributeId: entry.attributeId,
      sortOrder: entry.sortOrder,
      inheritedFromCategoryId: entry.inheritedFromCategoryId,
    })),
  };
}

const setEnvelope = successEnvelope(z.object({ attributeSet: AttributeSetResource }));
const setParams = z.object({ categoryId: recordId });

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_sets.get",
  permission: PERMISSIONS.ATTRIBUTES_VIEW,
  when: "Use when an app reads which attributes describe a category's products, its own and inherited.",
  method: "get",
  path: "/attribute-sets/{categoryId}",
  tags: [TAG],
  summary: "Get a category's attribute set",
  description: "The attributes that describe the category's products, its own and inherited, with the revision of its own set. A trashed category still answers.",
  request: { params: setParams },
  responses: { 200: jsonResponse("The attribute set", setEnvelope), ...errorResponses },
}), async (c) => ok(c, { attributeSet: await readAttributeSetResource(c.get("db"), c.req.valid("param").categoryId) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.attribute_sets.set",
  permission: PERMISSIONS.ATTRIBUTES_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app chooses which attributes a category's products are described by (replaces its own set).",
  method: "put",
  path: "/attribute-sets/{categoryId}",
  tags: [TAG],
  summary: "Set a category's own attribute set under the revision you read",
  description: `Replaces the category's own set (at most ${MAX_ATTRIBUTE_REQUEST_IDS} live attributes, each once; [] empties it) and answers the whole set. Inherited entries change on their ancestor. A trashed category is refused with 409 \`conflict\`, a trashed or unknown attribute with 400.`,
  request: {
    params: setParams,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: revisionField("attribute set"),
      attributes: z.array(z.object({
        attributeId: recordId,
        sortOrder: sortOrder.optional().openapi({ description: "Omit to keep the list's order." }),
      }).strict()).max(MAX_ATTRIBUTE_REQUEST_IDS),
    }).strict()),
  },
  responses: { 200: jsonResponse("The attribute set", setEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { categoryId } = c.req.valid("param");
  const { expectedRevision, attributes } = c.req.valid("json");
  await replaceCategoryAttributeSet(db, categoryId, attributes, { expectedRevision });
  return ok(c, { attributeSet: await readAttributeSetResource(db, categoryId) });
});

export { app as adminResourceAttributeRoutes };
