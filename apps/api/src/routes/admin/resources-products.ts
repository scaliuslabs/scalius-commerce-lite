// Product writes in the stable app API (operation-registry/README.md) for
// PIM and ERP sync, mounted at /admin/resources: the product editor's own
// create and base-section writes (product-admin), in integer minor units of
// the store currency, answering with the sealed ProductResource.
//
// Stock is not set here (`write_products` never changes stock): new SKUs start
// at 0 on hand, and quantities move through the inventory ledger
// (`dashboard.resources.variants.bulk_set_stock`, `write_inventory`). SKUs
// change one at a time (`variants.create`, `variants.update`,
// `variants.restore`, below) or many prices at once
// (`dashboard.resources.variants.bulk_set_prices`).
import { skuCustomsInputSchema } from "@scalius/shared/sku-customs";
import { nameSchema } from "@scalius/shared/name";
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { nanoid } from "nanoid";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { PRODUCT_CONDITION_VALUES } from "@scalius/shared/product-condition";
import { MAX_PRODUCT_OPTION_AXES, MAX_PRODUCT_OPTION_COMBINATIONS } from "@scalius/shared/product-options";
import { fromMinor, MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { getDecimalPlaces } from "@scalius/shared/currency";
import {
  addProductSku,
  createProduct,
  createProductSchema,
  optionValueSwatchInputSchema,
  restoreProductSku,
  updateProductResourceSections,
  updateProductSku,
} from "@scalius/core/modules/product-admin";
import { filterNull } from "@scalius/core/utils/in-json-array";
import type { Context } from "hono";
import { MAX_PRODUCT_MEDIA_ASSOCIATIONS } from "@scalius/core/modules/products";
import { MAX_PRODUCT_ATTRIBUTE_ASSIGNMENTS, readProductSpecs } from "@scalius/core/modules/attributes";
import { keysetCondition, keysetOrderBy } from "@scalius/core/utils/keyset";
import type { ListCursorShape } from "@scalius/shared/pagination";
import { isoTimestampSchema } from "../../schemas/timestamps";
import { nextCursorSchema } from "../../utils/bounded-page";
import { epochSeconds, keysetRowsPage, resourcePageQuery, resourceRowFields, updatedOrder } from "../../utils/resource-page";
import { idsCondition, listIdsQuery } from "./resources";
import { ATTRIBUTE_VALUE_MAX_LENGTH } from "@scalius/shared/catalog-attributes";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { created, ok } from "../../utils/api-response";
import { NotFoundError, ValidationError } from "../../utils/api-error";
import {
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  successEnvelope,
} from "../../schemas/responses";
import { readProductRepresentations } from "../../events/representations";
import { refreshRecommendationsAfterWrite } from "../../background/catalog";
import { products } from "@scalius/database/schema";
import { isDatabaseError, type Database } from "@scalius/database/client";
import { and, gte, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { LIMITS, storeLimits } from "@scalius/shared/capacity";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { registerAppContentRoutes } from "./resources-app-content";
import { batchItemKeySchema, batchRequestSchema, batchResultSchema, runBatchCreate, type BatchCreateData, type BatchRef } from "./resources-batch";
import { minorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
});

const ProductResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.product, "ProductResource");
const productEnvelope = successEnvelope(z.object({ product: ProductResource }));
const priceMinor = minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT));
const barcodeTypes = ["ean13", "upc", "isbn", "gtin", "code128", "custom"] as const;
const slug = z.string().min(3).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const idParamSchema = z.object({ id: z.string().min(1).max(128) });

const variantInput = z.object({
  sku: z.string().trim().min(3).max(100).openapi({ description: "Unique in the store, any case." }),
  priceMinor: priceMinor.openapi({ description: "Its price, in minor units of the store currency at its price increment." }),
  optionValues: z.record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(100)).optional()
    .openapi({ description: "One value of every option, by option name (`{ \"Size\": \"M\", \"Color\": \"Red\" }`); leave it out on a product without options." }),
  barcode: z.string().trim().min(1).max(50).nullable().optional().openapi({ description: "Omit or null to generate an internal barcode." }),
  barcodeType: z.enum(barcodeTypes).nullable().optional().openapi({ description: "Required with `barcode`." }),
  trackInventory: z.boolean().default(true).openapi({ description: "Count its stock. It starts at 0: set quantities through inventory." }),
  weightGrams: z.number().min(0).max(1_000_000).nullable().optional(),
  customs: skuCustomsInputSchema.nullable().optional()
    .openapi({ description: "What customs asks when a parcel with it leaves the country: `{ \"code\": \"610910\", \"originCountry\": \"BD\", \"description\": \"Cotton T-shirt\" }`. A fact left out keeps its value; null clears them all." }),
}).strict();

const optionInput = z.object({
  name: z.string().trim().min(1).max(40),
  values: z.array(z.string().trim().min(1).max(100)).min(1).max(MAX_PRODUCT_OPTION_COMBINATIONS),
  standardMapping: z.enum(["size", "color", "material", "pattern", "none"]).default("none")
    .openapi({ description: "Which standard attribute it is for catalog feeds; each one at most once." }),
  swatches: z.record(z.string().trim().min(1).max(100), optionValueSwatchInputSchema).optional()
    .openapi({ description: "Swatches by value: `{ \"Red\": { \"color\": \"#c0392b\", \"mediaId\": null } }`, a #rrggbb colour and/or a ready image from Files. Each key is one of `values`; a value left out has no swatch." }),
}).strict();

/** A product's attribute values as the editor saves them: one per attribute, typed by the attribute. */
const attributeValuesInput = z.array(z.object({
  attributeId: z.string().trim().min(1).max(100),
  value: z.string().trim().min(1).max(ATTRIBUTE_VALUE_MAX_LENGTH).openapi({
    description: "As buyers read it, by the attribute's type: text as written; an enum attribute's value by its text, any case (a value it does not have yet is added to it); a number, with or without the attribute's unit (`15.6`, `15.6 inch`); yes or no (`yes` or `no`, `true` or `false`, `1` or `0`).",
  }),
}).strict()).max(MAX_PRODUCT_ATTRIBUTE_ASSIGNMENTS);

const createBody = z.object({
  name: nameSchema,
  description: z.string().min(10).nullable().optional(),
  slug: slug.optional().openapi({ description: "Omit to derive the web address from the name; a taken one gets a -2, -3… suffix." }),
  status: z.enum(["active", "draft"]).default("draft").openapi({ description: "An active product needs a price above 0 on every SKU." }),
  condition: z.enum(PRODUCT_CONDITION_VALUES),
  categoryId: z.string().min(1).max(180).nullable().optional(),
  brandId: z.string().min(1).max(128).nullable().optional(),
  metaTitle: z.string().max(200).nullable().optional(),
  metaDescription: z.string().max(500).nullable().optional(),
  options: z.array(optionInput).max(MAX_PRODUCT_OPTION_AXES).default([])
    .openapi({ description: "Merchant-named options (up to five). Leave empty for a product sold as one SKU." }),
  variants: z.array(variantInput).min(1).max(MAX_PRODUCT_OPTION_COMBINATIONS)
    .openapi({ description: "With options, one SKU per combination, each using every option's value; without options, exactly one." }),
  mediaIds: z.array(z.string().trim().min(8).max(160)).max(50).default([])
    .openapi({ description: "Ready media library files (`media.import_url`), in gallery order; the first is featured." }),
  salesChannelIds: z.array(z.string().min(1).max(160)).max(50).optional()
    .openapi({ description: "The sales channels to publish it to. Omit to publish it to every channel." }),
  attributes: attributeValuesInput.optional()
    .openapi({ description: "Its specification values (`product_specs.list` reads them, `product_specs.set` changes them), each attribute once; live attributes only." }),
}).strict();

type CreateBody = z.infer<typeof createBody>;

/** The editor's create input for a resource-shaped body: draft ids, major units at the edge, stock 0. */
function editorCreateInput(body: CreateBody, places: number): unknown {
  const major = (minor: number) => fromMinor(minor, places);
  const barcode = (variant: CreateBody["variants"][number]) => ({
    barcode: variant.barcode ?? null,
    barcodeType: variant.barcode ? variant.barcodeType ?? null : null,
  });
  const base = {
    name: body.name,
    description: body.description ?? null,
    ...(body.slug ? { slug: body.slug } : {}),
    isActive: body.status === "active",
    productCondition: body.condition,
    categoryId: body.categoryId ?? null,
    ...(body.brandId !== undefined ? { brandId: body.brandId } : {}),
    metaTitle: body.metaTitle ?? null,
    metaDescription: body.metaDescription ?? null,
    canonicalPath: null,
    media: body.mediaIds.map((mediaId, index) => ({ id: `pmed_${nanoid()}`, mediaId, altText: null, isPrimary: index === 0 })),
    attributes: body.attributes ?? [],
    ...(body.salesChannelIds ? { salesChannelIds: body.salesChannelIds } : {}),
  };
  if (body.options.length === 0) {
    if (body.variants.length !== 1 || body.variants[0]!.optionValues) {
      throw new ValidationError("A product without options has exactly one SKU and no optionValues.", { field: "variants" });
    }
    const variant = body.variants[0]!;
    return {
      ...base,
      price: major(variant.priceMinor),
      defaultSku: { sku: variant.sku, trackInventory: variant.trackInventory, stock: 0, ...barcode(variant), weight: variant.weightGrams ?? null, customs: variant.customs },
    };
  }
  const options = body.options.map((option, optionIndex) => {
    const unknown = Object.keys(option.swatches ?? {}).find((value) => !option.values.includes(value));
    if (unknown !== undefined) {
      throw new ValidationError(`options.${optionIndex}.swatches: "${unknown}" is not one of the ${option.name} values.`, { field: `options.${optionIndex}.swatches` });
    }
    return {
      id: `draft_opt_${optionIndex}`,
      name: option.name,
      standardMapping: option.standardMapping,
      values: option.values.map((value, valueIndex) => ({
        id: `draft_val_${optionIndex}_${valueIndex}`,
        value,
        ...(option.swatches?.[value] ? { swatch: option.swatches[value] } : {}),
      })),
    };
  });
  const variants = body.variants.map((variant, variantIndex) => {
    const chosen = new Map(Object.entries(variant.optionValues ?? {}).map(([name, value]) => [name.toLocaleLowerCase("en-US"), value]));
    const selectedOptionValueIds = options.map((option) => {
      const wanted = chosen.get(option.name.toLocaleLowerCase("en-US"));
      const value = option.values.find((candidate) => candidate.value === wanted);
      if (!value) {
        throw new ValidationError(`variants.${variantIndex}: choose one of the ${option.name} values.`, { field: `variants.${variantIndex}.optionValues` });
      }
      return value.id;
    });
    if (chosen.size !== options.length) {
      throw new ValidationError(`variants.${variantIndex}: name one value for each option and no other.`, { field: `variants.${variantIndex}.optionValues` });
    }
    return {
      id: `draft_var_${variantIndex}`,
      selectedOptionValueIds,
      imageId: null,
      sku: variant.sku,
      price: major(variant.priceMinor),
      stock: 0,
      trackInventory: variant.trackInventory,
      weight: variant.weightGrams ?? null,
      ...barcode(variant),
      discountType: "percentage",
      discountPercentage: null,
      discountAmount: null,
      customs: variant.customs,
    };
  });
  return {
    ...base,
    price: Math.min(...variants.map((variant) => variant.price)),
    optionMatrix: { options, variants },
  };
}

function issuesError(error: z.ZodError): ValidationError {
  return new ValidationError(error.issues[0]?.message ?? "Check the product.", {
    issues: error.issues.map((issue) => ({ path: issue.path.filter((key) => typeof key !== "symbol"), message: issue.message })),
  });
}

/**
 * The editor's create for a resource-shaped body: the one path of the single
 * and the batch create. A category, brand, media file or sales channel that
 * does not exist is a refusal of the input (the product write is one atomic
 * batch, so nothing is left behind), not a server fault.
 */
async function createProductFromBody(db: Database, body: CreateBody, places: number, id?: string): Promise<string> {
  const parsed = createProductSchema.safeParse(editorCreateInput(body, places));
  if (!parsed.success) throw issuesError(parsed.error);
  try {
    return (await createProduct(db, parsed.data, id ? { id } : {})).id;
  } catch (error) {
    // The database refused the write because a row it names does not exist.
    if (isDatabaseError(error, "foreign_key")) {
      throw new ValidationError("A category, brand, media file or sales channel named in the product does not exist.", {
        fields: ["categoryId", "brandId", "mediaIds", "salesChannelIds"],
      });
    }
    throw error;
  }
}

app.openapi(createRoute({
  operationId: "dashboard.resources.products.create",
  permission: PERMISSIONS.PRODUCTS_CREATE,
  // PIM sync (routes/admin/resources-products.ts): the editor's create and
  // base-section writes in minor units; stock stays with inventory.
  agent: { moneyFields: { fields: {}, buyable: [{ input: "/body/status", equals: ["active"] }] }, batch: "forbidden" },
  when: "Use when a PIM or ERP sync creates a product with its options, SKUs and minor-unit prices (stock is set through inventory).",
  method: "post",
  path: "/products",
  tags: ["App API - Products"],
  summary: "Create a product with its options and SKUs",
  description: "Creates a product the way the editor does, prices in minor units of the store currency. Its SKUs start with 0 on hand: set stock through inventory (`dashboard.resources.variants.bulk_set_stock`). Send an Idempotency-Key: a repeat returns the first product.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(createBody) },
  responses: { 201: jsonResponse("The product", productEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const places = getDecimalPlaces((await readStoreCurrency(db)).code);
  const id = await createProductFromBody(db, body, places);
  await refreshRecommendationsAfterWrite(c, db, [id]);
  const [product] = await readProductRepresentations(db, [id]);
  if (!product) throw new NotFoundError("Product not found");
  return created(c, { product });
});

// Batch create (resources-batch.ts): many products per call, each item the
// create body above plus its `key`, replayed per item (its id derives from the key).
//
// Bound (store limit `batchCreates.products`: Small capacity 6, standard capacity 20): the most that fit
// small capacity's 50 D1 calls; resources-batch.d1.test.ts states and measures the cost.
const batchItem = createBody.extend({ key: batchItemKeySchema });
const batchBody = batchRequestSchema(batchItem, LIMITS.batchCreates.products.ceiling);
const batchResult = successEnvelope(batchResultSchema("product"));

async function readProductRefs(db: Database, ids: readonly string[]): Promise<Map<string, BatchRef>> {
  const rows = await db
    .select({ id: products.id, slug: products.slug, revision: products.aggregateRevision })
    .from(products)
    .where(and(inArray(products.id, [...ids]), filterNull(products.deletedAt)));
  return new Map(rows.map((row) => [row.id, row]));
}

app.openapi(createRoute({
  operationId: "dashboard.resources.products.batch_create",
  // An importer creates many products in one call, under the same permission as one.
  permission: PERMISSIONS.PRODUCTS_CREATE,
  // An importer or PIM sync creates many products per call: an item's id derives
  // from its key, so it replays (routes/admin/resources-batch.ts); the bound is a store limit.
  agent: { moneyFields: { fields: {}, buyable: [{ input: "/body/items/*/status", equals: ["active"] }] }, idempotency: "supported", batch: "forbidden" },
  when: "Use when an importer, demo-content app or PIM sync creates many products at once (up to the store's bound per call), minor-unit prices; each item has its own key, so a retry never duplicates.",
  method: "post",
  path: "/products/batch",
  tags: ["App API - Products"],
  summary: "Create many products in one call",
  description: "Creates up to the store's bound of products, at most 20, each the body of `products.create` plus a `key` of yours. Items run in order and one refusal never stops the others: each result is `created`, `replayed` (that key already created its product earlier; nothing is created again) or `failed` with the refusal's code. Results carry `{ id, slug, revision }`; read a full product with `products.get`. Send an Idempotency-Key too: a repeat of the whole request returns the first response.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(batchBody) },
  responses: { 200: jsonResponse("One result per item, in request order", batchResult) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { items } = c.req.valid("json");
  const places = getDecimalPlaces((await readStoreCurrency(db)).code);
  const { data, createdIds } = await runBatchCreate(c, {
    operationId: "dashboard.resources.products.batch_create",
    noun: "product",
    plural: "products",
    items,
    bound: storeLimits().batchCreates.products,
    idPrefix: "prod_",
    create: ({ key: _key, ...body }, id) => createProductFromBody(db, body, places, id),
    existing: async (ids) => new Set((await db.select({ id: products.id }).from(products).where(inArray(products.id, [...ids]))).map((row) => row.id)),
    readRefs: (ids) => readProductRefs(db, ids),
  });
  await refreshRecommendationsAfterWrite(c, db, createdIds);
  return ok(c, data as BatchCreateData<"product">);
});

const updateBody = z.object({
  expectedRevision: z.number().int().positive().openapi({ description: "The product's `revision` you read; a product changed since is refused with 409 and nothing is saved." }),
  name: nameSchema.optional(),
  description: z.string().min(10).nullable().optional(),
  slug: slug.optional(),
  status: z.enum(["active", "draft"]).optional().openapi({ description: "An active product needs a price above 0." }),
  condition: z.enum(PRODUCT_CONDITION_VALUES).nullable().optional(),
  categoryId: z.string().min(1).max(180).nullable().optional(),
  brandId: z.string().min(1).max(128).nullable().optional(),
  metaTitle: z.string().max(200).nullable().optional(),
  metaDescription: z.string().max(500).nullable().optional(),
  priceMinor: priceMinor.optional().openapi({ description: "A product without options: its price, in minor units of the store currency. A product with options prices each SKU (`variants.bulk_set_prices`, `variants.update`)." }),
  mediaIds: z.array(z.string().trim().min(8).max(160)).max(MAX_PRODUCT_MEDIA_ASSOCIATIONS).optional()
    .openapi({ description: "The whole gallery: ready media library files in order, the first featured; [] removes them all. Files it already shows keep their alt text; a SKU that showed a removed image shows the featured one." }),
  salesChannelIds: z.array(z.string().min(1).max(160)).max(50).optional()
    .openapi({ description: "Exactly the sales channels to publish it to (as `products.set_publications`); [] unpublishes it everywhere." }),
}).strict().refine((value) => Object.keys(value).length > 1, "Send at least one field to change.");

app.openapi(createRoute({
  operationId: "dashboard.resources.products.update",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: {
    moneyFields: {
      read: "dashboard.resources.products.get",
      preconditions: [{ input: "/body/expectedRevision", read: "/data/product/revision" }],
      fields: { "/body/priceMinor": "/data/product/priceMinor", "/body/status": "/data/product/status" },
    },
    revision: "required",
    batch: "forbidden",
  },
  when: "Use when a PIM or ERP sync changes a product's fields, gallery or sales channels under its revision; fields left out stay.",
  method: "patch",
  path: "/products/{id}",
  tags: ["App API - Products"],
  summary: "Change a product's fields under the revision you read",
  description: "Patch semantics: fields left out keep their value, null clears. Base fields, the gallery (`mediaIds`) and the sales channels change in one write that advances the revision once. SKUs change with `variants.create`, `variants.update`, `variants.retire` and `variants.restore`; stock never changes here.",
  request: { params: z.object({ id: z.string().min(1).max(128) }), headers: idempotencyKeyHeaderSchema, body: jsonBody(updateBody) },
  responses: { 200: jsonResponse("The product", productEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  if (body.priceMinor !== undefined) {
    const [existing] = await readProductRepresentations(db, [id]);
    if (!existing) throw new NotFoundError("Product not found");
    if (existing.variants.some((variant) => !variant.isDefault)) {
      throw new ValidationError("This product prices each SKU: use dashboard.resources.variants.bulk_set_prices.", { field: "priceMinor" });
    }
  }
  const places = getDecimalPlaces((await readStoreCurrency(db)).code);
  const patch = {
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.description !== undefined ? { description: body.description } : {}),
    ...(body.slug !== undefined ? { slug: body.slug, canonicalPath: null } : {}),
    ...(body.status !== undefined ? { isActive: body.status === "active" } : {}),
    ...(body.condition !== undefined ? { productCondition: body.condition } : {}),
    ...(body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
    ...(body.brandId !== undefined ? { brandId: body.brandId } : {}),
    ...(body.metaTitle !== undefined ? { metaTitle: body.metaTitle } : {}),
    ...(body.metaDescription !== undefined ? { metaDescription: body.metaDescription } : {}),
    ...(body.priceMinor !== undefined ? { price: fromMinor(body.priceMinor, places) } : {}),
  };
  const result = await updateProductResourceSections(db, id, body.expectedRevision, {
    base: patch,
    ...(body.mediaIds ? { mediaIds: body.mediaIds } : {}),
    ...(body.salesChannelIds ? { salesChannelIds: body.salesChannelIds } : {}),
  });
  if (!result) throw new NotFoundError("Product not found");
  await refreshRecommendationsAfterWrite(c, db, [id]);
  const [product] = await readProductRepresentations(db, [id]);
  if (!product) throw new NotFoundError("Product not found");
  return ok(c, { product });
});

// ─── SKUs ────────────────────────────────────────────────────────────────────
// One SKU at a time under the product's revision (product-admin sku-writes.ts):
// options by name and value, prices in minor units, stock never changed.
// Each write answers the product, whose `revision` the next write sends.

const optionValuesInput = z.record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(100))
  .openapi({ description: "One value of every option, by option name (`{ \"Size\": \"XL\", \"Color\": \"Red\" }`), any case. A value the option does not have yet is added to it." });
const productRevision = z.number().int().positive()
  .openapi({ description: "The product's `revision` you read; a product changed since is refused with 409 and nothing is saved." });
const variantParams = z.object({ id: z.string().min(1).max(128), variantId: z.string().min(1).max(128) });
const skuMediaId = z.string().trim().min(8).max(160).nullable().optional();

const createVariantBody = z.object({
  expectedRevision: productRevision,
  sku: variantInput.shape.sku,
  priceMinor: variantInput.shape.priceMinor,
  optionValues: optionValuesInput,
  barcode: variantInput.shape.barcode,
  barcodeType: variantInput.shape.barcodeType,
  trackInventory: variantInput.shape.trackInventory,
  weightGrams: variantInput.shape.weightGrams,
  mediaId: skuMediaId.openapi({ description: "Its own image: a file in the product's gallery. Omit or null to show the featured image." }),
  customs: variantInput.shape.customs,
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.variants.create",
  // A product's SKUs, one at a time, as the editor's option and SKU edits.
  permission: PERMISSIONS.PRODUCTS_EDIT,
  // One SKU at a time under the product's revision (routes/admin/resources-products.ts,
  // product-admin sku-writes.ts); stock stays with inventory.
  agent: {
    moneyFields: { read: "dashboard.resources.products.get", fields: {}, buyable: [{ read: "/data/product/status", equals: ["active"] }] },
    revision: "required",
    batch: "forbidden",
  },
  when: "Use when a PIM or ERP sync adds a SKU (a new size or colour) to a product with options, under its revision.",
  method: "post",
  path: "/products/{id}/variants",
  tags: ["App API - Products"],
  summary: "Add a SKU to a product with options",
  description: "Adds one SKU for a new combination of the product's options, named by value; a value an option lacks is added to it. A combination a retired SKU had brings that SKU back (its stock and history) under this code and price; otherwise it starts with 0 on hand (set stock through inventory). A product sold as one SKU takes no other. Answers the product with its new revision.",
  request: { params: idParamSchema, headers: idempotencyKeyHeaderSchema, body: jsonBody(createVariantBody) },
  responses: { 201: jsonResponse("The product with the new SKU", productEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { expectedRevision, ...input } = c.req.valid("json");
  await addProductSku(db, id, expectedRevision, input);
  return created(c, { product: await readProductAfterWrite(c, db, id) });
});

const updateVariantBody = z.object({
  expectedRevision: productRevision,
  sku: variantInput.shape.sku.optional(),
  priceMinor: priceMinor.optional().openapi({ description: "Its price, in minor units of the store currency. On a product sold as one SKU this is the product's price." }),
  optionValues: optionValuesInput.optional(),
  barcode: z.string().trim().min(1).max(50).nullable().optional().openapi({ description: "Null clears it." }),
  barcodeType: z.enum(barcodeTypes).optional().openapi({ description: "Omit to keep the current type." }),
  trackInventory: z.boolean().optional(),
  weightGrams: variantInput.shape.weightGrams,
  mediaId: skuMediaId.openapi({ description: "Its own image, a file in the product's gallery; null shows the featured image." }),
  customs: variantInput.shape.customs,
}).strict().refine((value) => Object.keys(value).length > 1, "Send at least one field to change.");

app.openapi(createRoute({
  operationId: "dashboard.resources.variants.update",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: {
    moneyFields: { fields: { "/body/priceMinor": null, "/body/weightGrams": null, "/body/trackInventory": null } },
    revision: "required",
    batch: "forbidden",
  },
  when: "Use when a PIM or ERP sync changes one SKU's code, price, barcode, weight, customs facts, image or option values under the product's revision.",
  method: "patch",
  path: "/products/{id}/variants/{variantId}",
  tags: ["App API - Products"],
  summary: "Change a SKU under the product's revision",
  description: "Patch semantics: fields left out keep their value. Changes a live SKU's code, price, barcode, weight, customs facts, tracking, image or option values (another combination; a value an option lacks is added). SKU codes and barcodes are unique in the store, any case. Stock never changes here. Answers the product with its new revision.",
  request: { params: variantParams, headers: idempotencyKeyHeaderSchema, body: jsonBody(updateVariantBody) },
  responses: { 200: jsonResponse("The product", productEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id, variantId } = c.req.valid("param");
  const { expectedRevision, ...input } = c.req.valid("json");
  await updateProductSku(db, id, variantId, expectedRevision, input);
  return ok(c, { product: await readProductAfterWrite(c, db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.variants.restore",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: {
    revision: "required",
    moneyFields: { read: "dashboard.resources.products.get", fields: {}, buyable: [{ read: "/data/product/status", equals: ["active"] }] },
    batch: "forbidden",
  },
  when: "Use when bringing a retired SKU back to sale with its stock and history.",
  method: "post",
  path: "/products/{id}/variants/{variantId}/restore",
  tags: ["App API - Products"],
  summary: "Bring a retired SKU back",
  description: "The inverse of `variants.retire`: the same SKU (id, code, barcode, stock and history) sells again under its old combination. Refused when the product's options no longer have that combination's options, or a live SKU already sells it. Answers the product with its new revision.",
  request: { params: variantParams, headers: idempotencyKeyHeaderSchema, body: jsonBody(z.object({ expectedRevision: productRevision }).strict()) },
  responses: { 200: jsonResponse("The product with the SKU back", productEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id, variantId } = c.req.valid("param");
  await restoreProductSku(db, id, variantId, c.req.valid("json").expectedRevision);
  return ok(c, { product: await readProductAfterWrite(c, db, id) });
});

/** The product as a write left it, its recommendations refresh queued. */
async function readProductAfterWrite(c: Context<{ Bindings: Env }>, db: Database, id: string) {
  await refreshRecommendationsAfterWrite(c, db, [id]);
  const [product] = await readProductRepresentations(db, [id]);
  if (!product) throw new NotFoundError("Product not found");
  return product;
}

// ─── Specifications ──────────────────────────────────────────────────────────
// A product's attribute values (`attributes.*` defines the attributes) as
// their own resource, `ProductSpecResource`, under the product's revision: a
// PIM or feed app reads them by cursor and sets a product's whole set at once.

const ProductSpecResource = z.object({
  productId: z.string(),
  revision: z.number().int().min(1).openapi({ description: "The product's revision (`ProductResource.revision`): send it as `expectedRevision` to set its values; every change of the product advances it." }),
  updatedAt: isoTimestampSchema,
  attributes: z.array(z.object({
    attributeId: z.string(),
    valueId: z.string().nullable().openapi({ description: "An enum attribute's value (`attribute_values.get`); null for text, number and yes/no attributes." }),
    value: z.string().openapi({ description: "The text buyers see: `15.6 inch`, `Yes`, `Red`." }),
    valueNumber: z.number().nullable().openapi({ description: "A number attribute's number, or 1 (yes) or 0 (no); null for text and enum attributes." }),
  })).openapi({ description: "One value per attribute (at most 90), by the attribute's sortOrder, then its name." }),
}).openapi("ProductSpecResource");

type ProductSpecResourceData = z.infer<typeof ProductSpecResource>;

async function readProductSpecResources(db: Database, ids: readonly string[]): Promise<ProductSpecResourceData[]> {
  return (await readProductSpecs(db, ids)).map((record) => ({
    productId: record.productId,
    revision: record.revision,
    updatedAt: record.updatedAt.toISOString(),
    attributes: record.values,
  }));
}

const SPEC_CURSOR: ListCursorShape = { sort: "updatedAt", direction: "asc", kinds: ["number"] };

app.openapi(createRoute({
  operationId: "dashboard.resources.product_specs.list",
  // A product's attribute values, read and set as the editor's specifications section.
  permission: PERMISSIONS.PRODUCTS_VIEW,
  // A product's attribute values (routes/admin/resources-products.ts), under the product's revision.
  when: "Use when a PIM or feed app reads products' specification values (screen size, material) page by page or by product ids.",
  method: "get",
  path: "/product-specs",
  tags: ["App API - Products"],
  summary: "List products' specification values, least recently updated product first",
  description: "Each product's attribute values (ProductSpecResource) in its (updatedAt, id) order, as `products.list` pages products; productIds reads named products. Start a sync with updatedSince and follow nextCursor; trashed=true reads trashed products instead.",
  request: {
    query: z.object({
      ...resourcePageQuery,
      productIds: listIdsQuery,
      trashed: z.enum(["true", "false"]).optional().openapi({ description: "true reads trashed products instead." }),
    }),
  },
  responses: {
    200: jsonResponse("A page of products' values", successEnvelope(z.object({ productSpecs: z.array(ProductSpecResource), nextCursor: nextCursorSchema }))),
  },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const named = idsCondition(products.id, query.productIds);
  const trashed = query.trashed === "true";
  // Beside a named list, `+deleted_at` keeps the planner on the ids (resources.ts trashFilter).
  const where: SQL[] = [named
    ? (trashed ? sql`+${products.deletedAt} IS NOT NULL` : sql`+${products.deletedAt} IS NULL`)
    : (trashed ? isNotNull(products.deletedAt) : isNull(products.deletedAt))];
  if (named) where.push(named);
  if (query.updatedSince) where.push(gte(sql`${products.updatedAt}`, epochSeconds(query.updatedSince)));
  const order = updatedOrder(products.updatedAt, products.id);
  const page = await keysetRowsPage({
    shape: SPEC_CURSOR,
    after: (cursor) => keysetCondition(order, cursor),
    cursor: query.cursor,
    limit: query.limit,
    where,
    rows: (condition, limit) => db.select(resourceRowFields(order)).from(products).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (rows) => readProductSpecResources(db, rows.map((row) => row.id)),
    position: (row) => ({ values: [row.updatedAt], id: row.id }),
    key: { row: (row) => row.id, item: (spec) => spec.productId },
  });
  return ok(c, { productSpecs: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.product_specs.set",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app sets a product's specification values (all of them at once) at the product revision it read.",
  method: "put",
  path: "/product-specs/{productId}",
  tags: ["App API - Products"],
  summary: "Set a product's specification values under the revision you read",
  description: "Replaces the product's whole set of attribute values ([] removes them all) in one write that advances the product's revision. Each attribute once, live attributes only (400 otherwise); a value is typed by its attribute. A trashed product is refused with 409 `product_state_conflict`.",
  request: {
    params: z.object({ productId: z.string().min(1).max(128) }),
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: z.number().int().positive().openapi({ description: "The product's `revision` you read; a product changed since is refused with 409 and nothing is saved." }),
      attributes: attributeValuesInput,
    }).strict()),
  },
  responses: { 200: jsonResponse("The product's values", successEnvelope(z.object({ productSpec: ProductSpecResource }))) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { productId } = c.req.valid("param");
  const { expectedRevision, attributes } = c.req.valid("json");
  const result = await updateProductResourceSections(db, productId, expectedRevision, { attributes });
  if (!result) throw new NotFoundError("Product not found");
  const [productSpec] = await readProductSpecResources(db, [productId]);
  if (!productSpec) throw new NotFoundError("Product not found");
  return ok(c, { productSpec });
});

registerAppContentRoutes(app);

export { app as adminResourceProductRoutes };
