// Admin custom field routes (COMMERCE-HOOKS H4).
//
// Definitions (`/admin/custom-field-definitions`) are store settings: list,
// create, revision-guarded edit, delete and reorder. Values
// (`/admin/custom-fields/<owner type>/{ownerId}`) are read and written per
// owner, one route pair per owner type so each maps to its owner's RBAC
// family (products.*, customers.*, orders.*, …). Every write here is the
// merchant's: it may touch only the `custom` namespace. Storefront-visible
// writes are buyer-visible; database triggers advance their dependencies.
//
// One lane per owner of the data: an app reaches the merchant's fields here
// and its own through `ctx.customFields` (the bridge), so an app's call
// reads and answers only `custom` namespace values, never another app's.
import { buyerText } from "@scalius/shared/buyer-text";
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../schemas/timestamps";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import {
  createCustomFieldDefinition,
  deleteCustomFieldDefinition,
  getCustomFieldDefinition,
  listCustomFieldDefinitions,
  readCustomFieldValues,
  reorderCustomFieldDefinitions,
  setCustomFieldValues,
  updateCustomFieldDefinition,
} from "@scalius/core/modules/custom-fields";
import {
  createCustomFieldDefinitionSchema,
  customFieldDefinitionIdSchema,
  customFieldOwnerIdSchema,
  customFieldOwnerTypeSchema,
  customFieldTypeSchema,
  reorderCustomFieldDefinitionsSchema,
  setCustomFieldValuesSchema,
  updateCustomFieldDefinitionSchema,
} from "@scalius/core/modules/custom-fields/browser";
import {
  CUSTOM_FIELD_DEFINITIONS_PER_OWNER_MAX,
  CUSTOM_FIELD_MERCHANT_NAMESPACE,
  CUSTOM_FIELD_OWNER_TYPES,
  MERCHANT_CUSTOM_FIELD_WRITER,
  type CustomFieldOwnerType,
} from "@scalius/shared/custom-fields";
import type { Context } from "hono";
import { ok, created } from "../../utils/api-response";
import { NotFoundError } from "../../utils/api-error";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import type { PermissionName } from "@scalius/core/auth/rbac/types";

const merchant = { writer: MERCHANT_CUSTOM_FIELD_WRITER };
const DEFINITION_TAGS = ["Admin - Custom data"];

const wireBoundSchema = z.union([z.string(), z.number()]).nullable();
const validationsSchema = z.object({
  to: z.string().nullable().optional(),
  min: wireBoundSchema.optional(),
  max: wireBoundSchema.optional(),
  regex: z.string().nullable().optional(),
  choices: z.array(z.string()).nullable().optional(),
});

const customFieldDefinitionSchema = z.object({
  id: z.string(),
  ownerType: customFieldOwnerTypeSchema,
  namespace: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  type: customFieldTypeSchema,
  validations: validationsSchema,
  storefrontVisible: z.boolean(),
  position: z.number().int(),
  revision: z.number().int().min(1),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("AdminCustomFieldDefinition");

const definitionListItemSchema = customFieldDefinitionSchema.extend({
  valueCount: z.number().int().min(0).describe("Owners holding a value; deleting the definition removes them."),
});

const VALUE_DESCRIPTION = "JSON per the field type (lists as arrays, money as { amountMinor, currency }: integer minor units of the store currency); null when unset.";
/** A customer's and an order's values may be what the buyer answered an app; the merchant writes every other record's. */
const ownerValuesSchema = (ownerType: CustomFieldOwnerType) => z.object({
  ownerType: customFieldOwnerTypeSchema,
  ownerId: z.string(),
  fields: z.array(z.object({
    definition: customFieldDefinitionSchema,
    value: (ownerType === "customer" || ownerType === "order" ? buyerText(z.unknown()) : z.unknown()).openapi({ description: VALUE_DESCRIPTION }),
    updatedAt: nullableIsoTimestampSchema,
  })),
});

type OwnerValuesWire = z.output<ReturnType<typeof ownerValuesSchema>>;

/** The values as the caller sees them: an app (`ctx.api.call`) sees only the merchant's `custom` fields. */
function valuesFor(c: Context, values: OwnerValuesWire): OwnerValuesWire {
  if (!c.get("pluginPrincipal")) return values;
  return { ...values, fields: values.fields.filter((field) => field.definition.namespace === CUSTOM_FIELD_MERCHANT_NAMESPACE) };
}

const idParams = z.object({ id: customFieldDefinitionIdSchema });
// ─────────────────────────────────────────
// Definitions
// ─────────────────────────────────────────

export const customFieldDefinitionRoutes = adminRouter();

/** A store holds at most this many definitions (100 per owner type). */
const DEFINITIONS_BOUND = CUSTOM_FIELD_DEFINITIONS_PER_OWNER_MAX * CUSTOM_FIELD_OWNER_TYPES.length;

const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.custom_field_definitions.list",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  when: "Use when asked which custom fields (metafields) the store defines.",
  tags: DEFINITION_TAGS,
  summary: "List custom field definitions",
  description: "Definitions by owner type, in their display order, optionally for one owner type, each with how many owners hold a value. Follow nextCursor for the next page.",
  request: { query: z.object({ ownerType: customFieldOwnerTypeSchema.optional(), ...boundedPageQuery(DEFINITIONS_BOUND) }) },
  responses: { 200: jsonResponse("A page of definitions", successEnvelope(z.object({ definitions: z.array(definitionListItemSchema), nextCursor: nextCursorSchema }))) },
});

customFieldDefinitionRoutes.openapi(listRoute, async (c) => {
  const query = c.req.valid("query");
  const { definitions } = await listCustomFieldDefinitions(c.get("db"), { ownerType: query.ownerType });
  const page = boundedPage(definitions, {
    name: "custom_field_definitions",
    cursor: query.cursor,
    limit: query.limit,
    id: (definition) => definition.id,
    // The display order: owner type, then position (never negative).
    sort: { kind: "text", value: (definition) => `${definition.ownerType}:${String(Math.max(0, definition.position)).padStart(10, "0")}` },
  });
  return ok(c, { definitions: page.items, nextCursor: page.nextCursor });
});

const getRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "dashboard.custom_field_definitions.get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  when: "Use when reading one custom field definition (type, validations, visibility).",
  tags: DEFINITION_TAGS,
  summary: "Get a custom field definition",
  request: { params: idParams },
  responses: { 200: jsonResponse("Definition", successEnvelope(z.object({ definition: customFieldDefinitionSchema }))) },
});

customFieldDefinitionRoutes.openapi(getRoute, async (c) => {
  const definition = await getCustomFieldDefinition(c.get("db"), c.req.valid("param").id);
  if (!definition) throw new NotFoundError("Custom field not found");
  return ok(c, { definition });
});

const createDefinitionRoute = createRoute({
  method: "post",
  path: "/",
  operationId: "dashboard.custom_field_definitions.create",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  when: "Use when adding a custom field (metafield) to products, variants, customers, orders, categories, collections, brands or pages.",
  tags: DEFINITION_TAGS,
  summary: "Create a custom field definition",
  description: "Adds a field at the end of its owner type's order. Owner type, namespace, key and type are fixed once created.",
  request: { body: jsonBody(createCustomFieldDefinitionSchema) },
  responses: { 201: jsonResponse("Definition created", successEnvelope(z.object({ definition: customFieldDefinitionSchema }))) },
  errors: [409],
});

customFieldDefinitionRoutes.openapi(createDefinitionRoute, async (c) => {
  return created(c, { definition: await createCustomFieldDefinition(c.get("db"), c.req.valid("json"), merchant) });
});

const reorderRoute = createRoute({
  method: "post",
  path: "/reorder",
  operationId: "dashboard.custom_field_definitions.reorder",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { revision: "required" },
  when: "Use when changing the display order of an owner type's custom fields.",
  tags: DEFINITION_TAGS,
  summary: "Reorder the custom fields of an owner type",
  description: "Takes every definition of the owner type, each at its current revision, in the new order (all or none).",
  request: { body: jsonBody(reorderCustomFieldDefinitionsSchema) },
  responses: { 200: jsonResponse("Definitions in their new order", successEnvelope(z.object({ definitions: z.array(definitionListItemSchema) }))) },
  errors: [409],
});

customFieldDefinitionRoutes.openapi(reorderRoute, async (c) => {
  return ok(c, await reorderCustomFieldDefinitions(c.get("db"), c.req.valid("json")));
});

const updateRoute = createRoute({
  method: "patch",
  path: "/{id}",
  operationId: "dashboard.custom_field_definitions.update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { revision: "required" },
  when: "Use when changing a custom field's name, description, validations or storefront visibility.",
  tags: DEFINITION_TAGS,
  summary: "Edit a custom field definition",
  description: "Changes the name, description, validations or storefront visibility under the definition's revision. Existing values are not re-validated.",
  request: { params: idParams, body: jsonBody(updateCustomFieldDefinitionSchema) },
  responses: { 200: jsonResponse("Definition saved", successEnvelope(z.object({ definition: customFieldDefinitionSchema }))) },
  errors: [409],
});

customFieldDefinitionRoutes.openapi(updateRoute, async (c) => {
  return ok(c, { definition: await updateCustomFieldDefinition(c.get("db"), c.req.valid("param").id, c.req.valid("json"), merchant) });
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "dashboard.custom_field_definitions.delete",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when a custom field definition and every value of it must be deleted.",
  tags: DEFINITION_TAGS,
  summary: "Delete a custom field definition and every value of it",
  request: { params: idParams, query: z.object({ expectedRevision: z.coerce.number().int().min(1) }) },
  responses: { 200: jsonResponse("Definition deleted", successEnvelope(z.object({ id: z.string(), deletedValueCount: z.number().int().min(0) }))) },
  errors: [409],
});

customFieldDefinitionRoutes.openapi(deleteRoute, async (c) => {
  return ok(c, await deleteCustomFieldDefinition(
    c.get("db"),
    c.req.valid("param").id,
    { expectedRevision: c.req.valid("query").expectedRevision },
    merchant,
  ));
});

// ─────────────────────────────────────────
// Values, per owner type
// ─────────────────────────────────────────

export const customFieldValueRoutes = adminRouter();

// An owner's values follow the owner's own permissions: whoever may view a
// product may read its fields, whoever may edit it may write them.
const OWNERS: Record<CustomFieldOwnerType, { label: string; named: string; view: PermissionName; edit: PermissionName }> = {
  product: { label: "product", named: "a product", view: PERMISSIONS.PRODUCTS_VIEW, edit: PERMISSIONS.PRODUCTS_EDIT },
  variant: { label: "product variant (SKU)", named: "a SKU", view: PERMISSIONS.PRODUCTS_VIEW, edit: PERMISSIONS.PRODUCTS_EDIT },
  customer: { label: "customer", named: "a customer", view: PERMISSIONS.CUSTOMERS_VIEW, edit: PERMISSIONS.CUSTOMERS_EDIT },
  order: { label: "order", named: "an order", view: PERMISSIONS.ORDERS_VIEW, edit: PERMISSIONS.ORDERS_EDIT },
  category: { label: "category", named: "a category", view: PERMISSIONS.CATEGORIES_VIEW, edit: PERMISSIONS.CATEGORIES_EDIT },
  collection: { label: "collection", named: "a collection", view: PERMISSIONS.COLLECTIONS_VIEW, edit: PERMISSIONS.COLLECTIONS_EDIT },
  brand: { label: "brand", named: "a brand", view: PERMISSIONS.CATEGORIES_VIEW, edit: PERMISSIONS.CATEGORIES_EDIT },
  page: { label: "page", named: "a content page", view: PERMISSIONS.PAGES_VIEW, edit: PERMISSIONS.PAGES_EDIT },
};

function registerOwnerValueRoutes(ownerType: CustomFieldOwnerType): void {
  const { label, named, view, edit } = OWNERS[ownerType];
  const params = z.object({ ownerId: customFieldOwnerIdSchema });
  const responses = {
    200: jsonResponse(`Every ${label} custom field with this ${label}'s value`, successEnvelope(ownerValuesSchema(ownerType))),
  };

  const getValuesRoute = createRoute({
    method: "get",
    // One path per owner type; widened so the 8 registrations share one handler type.
    path: `/${ownerType}/{ownerId}` as string,
    operationId: `dashboard.custom_fields.get_${ownerType}_values`,
    permission: view,
    when: `Use when reading ${named}'s custom field values.`,
    tags: DEFINITION_TAGS,
    summary: `Get a ${label}'s custom fields`,
    request: { params },
    responses,
  });
  customFieldValueRoutes.openapi(getValuesRoute, async (c) => {
    // `value` is opaque JSON on both sides; the schema's type is the contract.
    const values: OwnerValuesWire = await readCustomFieldValues(c.get("db"), ownerType, c.req.valid("param").ownerId);
    return ok(c, valuesFor(c, values));
  });

  const setValuesRoute = createRoute({
    method: "put",
    path: `/${ownerType}/{ownerId}` as string,
    operationId: `dashboard.custom_fields.set_${ownerType}_values`,
    permission: edit,
    // A customer's values: money only when a segment that prices or grants net terms reads a custom field.
    ...(ownerType === "customer" ? { agent: { moneyFields: { fields: {}, references: { customerAttributes: { fields: ["custom_field"] } } } } } : {}),
    when: `Use when setting or clearing ${named}'s custom field values.`,
    tags: DEFINITION_TAGS,
    summary: `Set or clear a ${label}'s custom fields`,
    description: "Validates every value and writes them in one batch (all or none). Null, an empty string or an empty list clears a value. Only `custom` namespace fields are writable here.",
    request: { params, body: jsonBody(setCustomFieldValuesSchema) },
    responses,
    errors: [409],
  });
  customFieldValueRoutes.openapi(setValuesRoute, async (c) => {
    const values: OwnerValuesWire = await setCustomFieldValues(c.get("db"), ownerType, c.req.valid("param").ownerId, c.req.valid("json"), merchant);
    return ok(c, valuesFor(c, values));
  });
}

for (const ownerType of CUSTOM_FIELD_OWNER_TYPES) registerOwnerValueRoutes(ownerType);
