// The stable app API's bulk runs (operation-registry README, "Bulk runs"),
// mounted beside the resources at /admin/resources: variant prices, variant
// stock, customer tags, product status and product publishing for up to 5,000
// items. `dryRun: true` previews every item and writes nothing. A run of at
// most 250 items finishes in its request (200); a larger one answers 202 with
// the run and finishes right after the response and on the minute cron. One
// run per Idempotency-Key; `bulk_runs.get` reads its progress.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { nullableIsoTimestampSchema } from "../../schemas/timestamps";
import type { Context } from "hono";
import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import { bulkRuns, BULK_RUN_KINDS, type BulkRunKind } from "@scalius/database/schema";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { storeLimits } from "@scalius/shared/capacity";
import { NotFoundError, ValidationError } from "../../utils/api-error";
import { ok } from "../../utils/api-response";
import {
  errorResponses,
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  successEnvelope,
} from "../../schemas/responses";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "./idempotency";
import { afterResponse, executionContextOf } from "../../background/after-response";
import {
  BULK_CHUNK_ITEMS,
  BULK_SYNC_MAX_ITEMS,
  bulkPublishProductsSchema,
  bulkSetPricesSchema,
  bulkSetProductStatusSchema,
  bulkSetStockSchema,
  bulkTagCustomersSchema,
  type BulkRunInput,
} from "../../bulk-runs/inputs";
import {
  advanceBulkRun,
  AFTER_RESPONSE_DRAIN_SECONDS,
  createBulkRun,
  drainBulkRuns,
  isStaffBulkRun,
  presentBulkRun,
  previewBulkRun,
  readBulkRun,
  resolvePriceRequest,
  type BulkRunRow,
} from "../../bulk-runs/engine";
import { staffBulkRunCondition } from "../../bulk-runs/due";
import { requestActorId } from "./request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const sampleValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const BulkRunResource = namedSharedSchema(z.object({
  id: z.string().nullable().openapi({ description: "The run's id; null for a dry run (nothing was started)." }),
  kind: z.enum(BULK_RUN_KINDS),
  status: z.enum(["preview", "running", "done", "failed"]).openapi({
    description: "preview: a dry run (nothing written). running: still going (read bulk_runs.get). done or failed: final.",
  }),
  dryRun: z.boolean(),
  total: z.number().int().openapi({ description: "Items the request named, or its filter matched, when the run started." }),
  processed: z.number().int(),
  changed: z.number().int(),
  unchanged: z.number().int().openapi({ description: "Items already as asked (no write)." }),
  failed: z.number().int().openapi({ description: "Items refused; the first 50 are in failures with a code." }),
  currency: z.string().nullable().openapi({ description: "The store currency of every *Minor amount in sample (price runs); null otherwise." }),
  sample: z.array(z.record(z.string(), sampleValue)).openapi({
    description: "Before and after of the first 50 changes: prices (variantId, sku, beforeMinor, afterMinor), stock (variantId, locationId, beforeOnHand, afterOnHand), tags (customerId), status and publishing (productId).",
  }),
  failures: z.array(z.object({
    id: z.string(),
    code: z.string().openapi({ description: "not_found (an id no SKU, product or customer has), price_changed, price_not_positive, stock_version_conflict, below_reserved, retired, digital_stock, not_physical, product_revision_conflict or needs_price: a stale read has the name the single writes answer with." }),
  })),
  errorCode: z.string().nullable().openapi({ description: "Why a failed run stopped. It keeps what it changed (`processed` of `total`): send its request again with `continueRunId` to finish it." }),
  createdAt: nullableIsoTimestampSchema,
  finishedAt: nullableIsoTimestampSchema,
}), "BulkRun");

/** A bulk operation's and `bulk_runs.get`'s answer: the run. */
const runEnvelope = successEnvelope(z.object({ run: BulkRunResource }));

const runResponses = {
  200: jsonResponse("The dry run's preview, or the finished run", runEnvelope),
  202: jsonResponse("The run started; read bulk_runs.get until it is done", runEnvelope),
  422: errorResponses[400],
};

/** Starts (or previews) a run; small runs finish here, large ones after the response. */
async function startRun(c: Context<{ Bindings: Env }>, operationId: string, run: BulkRunInput, idempotencyKey: string | undefined, how: { dryRun?: boolean; continueRunId?: string }) {
  const db = c.get("db");
  if (how.dryRun && how.continueRunId) throw new ValidationError("A dry run previews the whole selection: leave out continueRunId.", { field: "continueRunId" });
  if (how.dryRun) return ok(c, { run: await previewBulkRun(db, run) });
  const operationKey = await scopedRequestKey(c, operationId, idempotencyKey);
  const createdBy = requestActorId(c);
  const { row, created } = await createBulkRun(db, run, { operationKey, createdBy, lease: true, continueRunId: how.continueRunId });
  const currency = run.kind === "variants.set_prices" ? (await readStoreCurrency(db)).code : null;
  let current: BulkRunRow | undefined = row;
  const left = Math.max(0, row.total - row.processed);
  if (created && left <= BULK_SYNC_MAX_ITEMS) {
    // One more chunk than the items need closes the walk on an exact multiple.
    current = await advanceBulkRun(db, row.id, Math.ceil(left / BULK_CHUNK_ITEMS) + 1);
  } else if (created) {
    await db.update(bulkRuns).set({ leaseUntil: null }).where(eq(bulkRuns.id, row.id));
    // The drain may reach app jobs too, so it carries the Worker runtime they run with.
    await afterResponse(c, "bulk run", () => drainBulkRuns(db, storeLimits().background.bulkRunCallsPerDrain, { env: c.env, ctx: executionContextOf(c) }, AFTER_RESPONSE_DRAIN_SECONDS));
    current = await readBulkRun(db, row.id);
  }
  const latest = current && isStaffBulkRun(current) ? current : row;
  if (!isStaffBulkRun(latest)) throw new NotFoundError("Bulk run not found");
  const view = presentBulkRun(latest, currency);
  return c.json({ success: true as const, data: { run: view } }, view.status === "running" ? 202 : 200);
}

app.openapi(createRoute({
  operationId: "dashboard.resources.variants.bulk_set_prices",
  // Bulk runs need the permission of the single write they repeat.
  permission: PERMISSIONS.PRODUCTS_EDIT,
  // Bulk runs (routes/admin/resources-bulk.ts): up to 5,000 items, dryRun
  // previews every item, one run per Idempotency-Key. Each item's optional
  // precondition is the revision it was read at (price, stockVersion,
  // aggregateRevision); tags and publications have none to compare.
  agent: { dryRun: "native", batch: "forbidden", limits: { request: 524_288 }, impact: "money", revision: "optional" },
  when: "Use when changing many SKU prices at once: a price list by SKU code, each its own price; or one price, +/- percent or amount for SKUs or a filter (category, search); dryRun previews.",
  method: "post",
  path: "/variants/bulk-set-prices",
  tags: ["Admin - Resources"],
  summary: "Change many SKU prices at once",
  description: "Sets, raises or lowers the price of up to 5,000 SKUs, by id, SKU code or product list filter, or gives each its own price from a list (change.mode each), in integer minor units of the store currency (percent and amount changes round half up to the store's price increment). A SKU whose price would not stay above 0, or whose price changed since `expectedPriceMinor`, is left alone and listed in failures. Product revisions do not change. dryRun previews every SKU.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(bulkSetPricesSchema) },
  responses: runResponses,
  errors: [409],
}), async (c) => {
  const input = c.req.valid("json");
  const { dryRun, continueRunId, ...rest } = input;
  const { change } = rest;
  if (change.mode === "set" || change.mode === "each") {
    const { priceIncrementMinor } = await readStoreCurrency(c.get("db"));
    const amounts = change.mode === "set" ? [change.amountMinor] : (rest.variants ?? []).map((variant) => variant.amountMinor!);
    if (amounts.some((amount) => amount % priceIncrementMinor !== 0)) {
      throw new ValidationError(`Prices go in steps of ${priceIncrementMinor} minor units.`, { field: change.mode === "set" ? "change.amountMinor" : "variants" });
    }
  }
  return startRun(c, "dashboard.resources.variants.bulk_set_prices", { kind: "variants.set_prices", input: await resolvePriceRequest(c.get("db"), rest) }, c.req.valid("header")["idempotency-key"], { dryRun, continueRunId }) as never;
});

app.openapi(createRoute({
  operationId: "dashboard.resources.variants.bulk_set_stock",
  permission: PERMISSIONS.PRODUCTS_ADJUST_STOCK,
  agent: { dryRun: "native", batch: "forbidden", limits: { request: 524_288 }, revision: "optional" },
  when: "Use when setting on-hand quantities of many SKUs at a location (stocktake, zero out sold-out SKUs); dryRun previews.",
  method: "post",
  path: "/variants/bulk-set-stock",
  tags: ["Admin - Resources"],
  summary: "Set many SKUs' on-hand quantities at a location",
  description: "Sets the counted units on hand of up to 5,000 SKUs at one location (the default when omitted). Each changed SKU gets one stock movement in the same write as its stockVersion. A SKU that is retired, digital, below its reserved units after the count, or changed since `expectedOnHand` or `expectedStockVersion` is left alone and listed in failures; the others go on. For a count of shelves send `expectedOnHand`, the units there when you counted: a sale since then is not written over, and new orders do not get in the way. Send `expectedStockVersion` when nothing at all may have happened to the SKU, a new order included. With neither, the quantity stands whatever happened meanwhile. dryRun previews every SKU.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(bulkSetStockSchema) },
  responses: runResponses,
  errors: [409],
}), async (c) => {
  const { dryRun, continueRunId, ...input } = c.req.valid("json");
  return startRun(c, "dashboard.resources.variants.bulk_set_stock", { kind: "variants.set_stock", input }, c.req.valid("header")["idempotency-key"], { dryRun, continueRunId }) as never;
});

app.openapi(createRoute({
  operationId: "dashboard.resources.customers.bulk_tag",
  permission: PERMISSIONS.CUSTOMERS_EDIT,
  agent: {
    dryRun: "native",
    batch: "forbidden",
    limits: { request: 524_288 },
    moneyFields: { fields: {}, references: { tags: ["/body/add", "/body/remove"] } },
  },
  when: "Use when tagging many customers, by ids, a tag or an order count (for example repeat buyers above an order count); dryRun previews.",
  method: "post",
  path: "/customers/bulk-tag",
  tags: ["Admin - Resources"],
  summary: "Add or remove tags on many customers",
  description: "Adds or removes up to 10 tags on up to 5,000 live customers, by id or by a filter (a tag they carry, an order-count range: 'more than 3 orders' is minOrders 4). A customer already at 50 tags keeps the tags it has. dryRun previews the customers.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(bulkTagCustomersSchema) },
  responses: runResponses,
  errors: [409],
}), async (c) => {
  const { dryRun, continueRunId, ...input } = c.req.valid("json");
  return startRun(c, "dashboard.resources.customers.bulk_tag", { kind: "customers.tag", input }, c.req.valid("header")["idempotency-key"], { dryRun, continueRunId }) as never;
});

app.openapi(createRoute({
  operationId: "dashboard.resources.products.bulk_set_status",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: {
    dryRun: "native",
    batch: "forbidden",
    limits: { request: 524_288 },
    revision: "optional",
    moneyFields: { fields: {}, buyable: [{ input: "/body/status", equals: ["active"] }] },
  },
  when: "Use when activating or drafting many products by ids or a filter; dryRun previews.",
  method: "post",
  path: "/products/bulk-set-status",
  tags: ["Admin - Resources"],
  summary: "Activate or draft many products",
  description: "Sets up to 5,000 products active (sold) or draft (hidden), by id or by a product list filter. Activating skips a product without a price above 0 (failure needs_price); a product changed since `expectedRevision` is left alone. dryRun previews every product.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(bulkSetProductStatusSchema) },
  responses: runResponses,
  errors: [409],
}), async (c) => {
  const { dryRun, continueRunId, ...input } = c.req.valid("json");
  return startRun(c, "dashboard.resources.products.bulk_set_status", { kind: "products.set_status", input }, c.req.valid("header")["idempotency-key"], { dryRun, continueRunId }) as never;
});

app.openapi(createRoute({
  operationId: "dashboard.resources.products.bulk_publish",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: {
    dryRun: "native",
    batch: "forbidden",
    limits: { request: 524_288 },
    moneyFields: { fields: {}, buyable: [{ input: "/body/action", equals: ["publish"] }] },
  },
  when: "Use when publishing or unpublishing many products on sales channels by ids or a filter; dryRun previews.",
  method: "post",
  path: "/products/bulk-publish",
  tags: ["Admin - Resources"],
  summary: "Publish or unpublish many products on sales channels",
  description: "Publishes or unpublishes up to 5,000 products, by id or by a product list filter, on up to 10 sales channels (online store, Google, Meta, AI agents, app channels). A product already in that state is left alone. dryRun previews the products.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(bulkPublishProductsSchema) },
  responses: runResponses,
  errors: [409],
}), async (c) => {
  const { dryRun, continueRunId, ...input } = c.req.valid("json");
  return startRun(c, "dashboard.resources.products.bulk_publish", { kind: "products.publish", input }, c.req.valid("header")["idempotency-key"], { dryRun, continueRunId }) as never;
});

/** Reading a run needs what reading its items does: its sample and refusals name them. */
const RUN_READ_PERMISSION: Record<BulkRunKind, string> = {
  "variants.set_prices": PERMISSIONS.PRODUCTS_VIEW,
  "variants.set_stock": PERMISSIONS.INVENTORY_VIEW,
  "customers.tag": PERMISSIONS.CUSTOMERS_VIEW,
  "products.set_status": PERMISSIONS.PRODUCTS_VIEW,
  "products.publish": PERMISSIONS.PRODUCTS_VIEW,
};

function readableRunKinds(c: Context): BulkRunKind[] {
  const permissions = c.get("adminPermissions") as ReadonlySet<string> | undefined;
  return BULK_RUN_KINDS.filter((kind) => permissions?.has(RUN_READ_PERMISSION[kind]));
}

async function viewOf(c: Context<{ Bindings: Env }>, row: BulkRunRow & { kind: BulkRunKind }) {
  const currency = row.kind === "variants.set_prices" ? (await readStoreCurrency(c.get("db"))).code : null;
  return presentBulkRun(row, currency);
}

app.openapi(createRoute({
  operationId: "dashboard.resources.bulk_runs.get",
  permission: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.CUSTOMERS_VIEW] },
  when: "Use when checking a bulk run's progress, counts and its before/after sample and refusals.",
  method: "get",
  path: "/bulk-runs/{id}",
  tags: ["Admin - Resources"],
  summary: "Get a bulk run's progress",
  description: "The run's status and counts, the before/after of its first 50 changes and its first 50 refusals. A running run continues on its own; read again until it is done or failed. A price, status or publish run needs the right to read products, a stock run inventory, a tag run customers; without it the run is not found.",
  request: { params: z.object({ id: z.string().min(1).max(64) }) },
  responses: { 200: jsonResponse("The run", runEnvelope) },
}), async (c) => {
  const row = await readBulkRun(c.get("db"), c.req.valid("param").id);
  // An app's background job is the app's, never a staff bulk run.
  if (!row || !isStaffBulkRun(row) || !readableRunKinds(c).includes(row.kind)) throw new NotFoundError("Bulk run not found");
  return ok(c, { run: await viewOf(c, row) });
});

const LIST_PAGE = 20;

app.openapi(createRoute({
  operationId: "dashboard.resources.bulk_runs.list",
  permission: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.CUSTOMERS_VIEW] },
  when: "Use when listing recent bulk runs (price, stock, tag, status, publish changes), running or finished.",
  method: "get",
  path: "/bulk-runs",
  tags: ["Admin - Resources"],
  summary: "List bulk runs, newest first",
  description: "Only the runs over what you may read: price, status and publish runs with products, stock runs with inventory, tag runs with customers.",
  request: {
    query: z.object({
      status: z.enum(["running", "done", "failed"]).optional(),
      cursor: z.string().regex(/^bulk_[a-f0-9]{32}$/u).optional().openapi({ description: "The `nextCursor` of the page before." }),
      limit: z.coerce.number().int().min(1).max(LIST_PAGE).default(LIST_PAGE),
    }),
  },
  responses: {
    200: jsonResponse("One page of runs", successEnvelope(z.object({
      runs: z.array(BulkRunResource),
      nextCursor: z.string().nullable().openapi({ description: "Pass it as `cursor` for the next page; null on the last page." }),
    }))),
  },
}), async (c) => {
  const db = c.get("db");
  const { status, cursor, limit } = c.req.valid("query");
  const kinds = readableRunKinds(c);
  const anchor = cursor ? await readBulkRun(db, cursor) : undefined;
  if (cursor && (!anchor || !isStaffBulkRun(anchor) || !kinds.includes(anchor.kind))) throw new ValidationError("This page cursor is not valid.", { field: "cursor" });
  const rows = (await db.select().from(bulkRuns)
    .where(and(
      // The staff list's index (bulk_runs_staff_created_idx) serves whatever kinds the reader may see.
      staffBulkRunCondition(status),
      inArray(bulkRuns.kind, kinds),
      anchor ? or(lt(bulkRuns.createdAt, anchor.createdAt), and(eq(bulkRuns.createdAt, anchor.createdAt), lt(bulkRuns.id, anchor.id))) : undefined,
    ))
    .orderBy(desc(bulkRuns.createdAt), desc(bulkRuns.id))
    .limit(limit + 1)).filter(isStaffBulkRun);
  const page = rows.slice(0, limit);
  const currency = page.some((row) => row.kind === "variants.set_prices") ? (await readStoreCurrency(db)).code : null;
  return ok(c, {
    runs: page.map((row) => presentBulkRun(row, row.kind === "variants.set_prices" ? currency : null)),
    nextCursor: rows.length > limit ? page.at(-1)!.id : null,
  });
});

export { app as adminResourceBulkRoutes };
