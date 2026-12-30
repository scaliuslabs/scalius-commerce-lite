// src/server/routes/admin/customers.ts
// Admin OpenAPI routes for customers.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { protectedField as pii } from "../../schemas/protected";
import { assertContactWriteAllowed } from "./contact-access";
import {
    listCustomers,
    createCustomer,
    createCustomerSchema,
    getCustomerDetail,
    updateCustomer,
    updateCustomerSchema,
    deleteCustomer,
    permanentlyDeleteCustomer,
    confirmCustomerPhone,
    eraseCustomer,
    restoreCustomer,
    bulkDeleteCustomers,
    bulkRestoreCustomers,
    customerOrderFacts,
    customerKind,
    latestOrderNameSql,
    paidSpendAmount,
    createCustomerAddress,
    customerAddressInputSchema,
    deleteCustomerAddress,
    listCustomerAddresses,
    setDefaultBillingCustomerAddress,
    setDefaultCustomerAddress,
    updateCustomerAddress,
} from "@scalius/core/modules/customers";
import { resetCustomerSignIn, SIGN_IN_RECOVERY_DAYS, type SignInRecoveryContact } from "@scalius/core/modules/customers";
import { parseContactPhone } from "@scalius/shared/customer-utils";
import { fromMinor } from "@scalius/shared/money";
import { contactPhoneSql, customers, customerHistory, customerOrderStats, orders, user } from "@scalius/database/schema";
import { phoneOrNull } from "@scalius/shared/customer-auth-policy";
import { eq, sql, isNull, isNotNull, and, inArray } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { alias } from "drizzle-orm/sqlite-core";
import { ForbiddenError, NotFoundError, ValidationError } from "../../utils/api-error";
import { customerListFilterQuery, customerListFiltersFromQuery, customerMatchingSchema, readCustomerSlice } from "./customer-marketing";
import { matchingResultSchema, requireOneSelection, type MatchingResult } from "../../schemas/bulk-matching";
import { storeLimits } from "@scalius/shared/capacity";
import { appListQuerySchema, appListValuesSchema, planAppList } from "../../plugins/list-columns";

import { ok, created, noContent } from "../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  keysetPaginatedEnvelope,
  keysetQuerySchema,
  noContentResponse,
  successEnvelope,
} from "../../schemas/responses";
import { customerAddressSchema, customerSummarySchema, customerDetailSchema } from "../../schemas/entities";
import { relatedObjectsProjection, withRelatedObjects } from "./related-objects";
import { relatedObjectRecordSchema } from "../../schemas/related-objects";
import { postalAddressInputSchema, type PostalAddressInput } from "../../schemas/postal-address";
import { customerEnvelope, readCustomerResource } from "./customer-resource";
import { staffSavedPaymentMethod, staffSavedPaymentMethodSchema } from "../../schemas/saved-payment-methods";
import { listCustomerPaymentMethods, removeCustomerPaymentMethod } from "@scalius/core/modules/payments";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import { drainCustomerErasureAfterResponse } from "../../background/customer-erasure";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { timestampSchema, nullableTimestampSchema, optionalNullableTimestampSchema } from "../../schemas/timestamps";
import { requestActorId, requestAppId, requestStaffUser, requireStoreOwner } from "./request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { typedPhoneCountry } from "@scalius/core/utils/store-country";
const app = adminRouter();

/** The signed-in staff member, recorded as the author of customer changes. */
const staffId = (c: Parameters<typeof requestActorId>[0]) => requestActorId(c);

// ── List Customers ──

const listRoute = createRoute({
    operationId: "dashboard.customers.list",
    // =============================================
    // Customers API
    // =============================================
    permission: PERMISSIONS.CUSTOMERS_VIEW,
    when: "Use when finding customers by name, phone or email to get a customer id, or listing recent or best ones.",
    method: "get",
    path: "/",
    tags: ["Admin - Customers"],
    summary: "List all customers",
    description: "Find recent or new customers and search bounded customer summaries.",
    request: {
        query: z.object({
            page: z.coerce.number().default(1).openapi({ description: "Page number; reaches the first rows only, as many as `total` counts exactly (page_too_deep beyond), use after/before to go deeper" }),
            limit: z.coerce.number().max(100).default(10).openapi({ description: "Items per page" }),
            ...keysetQuerySchema,
            search: z.string().optional().default("").openapi({ description: "Search term" }),
            trashed: z.string().optional().openapi({ description: "Show trashed items" }),
            sort: z.string().optional().default("updatedAt").openapi({ description: "Sort field" }),
            order: z.string().optional().default("desc").openapi({ description: "Sort order" }),
            ...customerListFilterQuery,
            ...appListQuerySchema,
        })
    },
    responses: {
        200: jsonResponse("Cursor-paginated customer list with a capped total", keysetPaginatedEnvelope("customers", customerSummarySchema, { appValues: appListValuesSchema })),
    }
});

const customerHistoryEntrySchema = z.object({
    id: z.string(),
    name: pii("name", z.string()),
    email: pii("email", z.string().nullable()),
    phone: pii("phone", z.string().nullable()),
    changeType: z.string().openapi({
        description: "created, updated, deleted, restored, signed_up, order_linked, order_moved_in / order_moved_out, erased, or sign_in_reset (see `order`, `relatedCustomer` and `verifiedContact`)",
    }),
    /** The proven contact behind signed_up / order_linked / order_moved_*; the kind of recovery contact a sign_in_reset named. */
    verifiedContact: z.enum(["email", "phone"]).nullable(),
    /**
     * Who made the change; `name` is the staff member's name when known (null
     * for a removed account; for kind `agent`, the connection's owner it ran
     * as), `appId` the app's plugin id for kind `app`, `connection` and
     * `client` the agent connection's name and the client it runs in.
     */
    author: z.object({
        kind: z.enum(["staff", "app", "agent", "buyer", "system"]),
        name: z.string().nullable(),
        appId: z.string().nullable(),
        connection: z.string().nullable(),
        client: z.string().nullable(),
    }).nullable(),
    /** The order that moved, for order_moved_in / order_moved_out. */
    order: z.object({ id: z.string(), orderNumber: z.number().int().nullable() }).nullable(),
    /** The other record in the move: the guest record it came from, or the account it went to. */
    relatedCustomer: z.object({
        id: z.string(),
        name: pii("name", z.string()),
        phone: pii("phone", z.string().nullable()),
        kind: z.enum(["account", "guest", "merchant"]),
    }).nullable(),
    createdAt: timestampSchema,
});

const customerLinkSchema = z.object({ id: z.string(), name: z.string() });

const customerHistoryOrderSchema = z.object({
    id: z.string(),
    orderNumber: z.number().int().nullable(),
    /** The name the order was placed with (a guest record can hold several people's orders). */
    customerName: pii("name", z.string()),
    /** In the order's own currency (`currencyCode`). */
    totalAmount: z.number(),
    currencyCode: z.string(),
    status: z.string(),
    paymentStatus: z.string(),
    createdAt: timestampSchema,
});

const customerHistoryCustomerSchema = customerDetailSchema.omit({ tags: true, marketing: true, addresses: true, taxExempt: true, taxExemptionId: true }).extend({
    lastOrderAt: nullableTimestampSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    deletedAt: optionalNullableTimestampSchema,
    /** Other active customers with the same phone (shared or family phones); links only, never a merge. */
    samePhone: z.array(customerLinkSchema.extend({
        name: pii("name", z.string()),
        phone: pii("phone", z.string()),
        kind: z.enum(["account", "guest", "merchant"]),
    })),
});

const customerHistoryPayloadSchema = z.object({
    customer: customerHistoryCustomerSchema,
    history: z.array(customerHistoryEntrySchema),
    orders: z.array(customerHistoryOrderSchema),
    pagination: z.object({
        history: z.object({
            page: z.number(),
            limit: z.number(),
            total: z.number(),
            totalPages: z.number(),
            hasNextPage: z.boolean(),
        }),
        orders: z.object({
            page: z.number(),
            limit: z.number(),
            total: z.number(),
            totalPages: z.number(),
            hasNextPage: z.boolean(),
        }),
    }),
});

app.openapi(listRoute, async (c) => {
    const db = c.get("db");
    const q = c.req.valid("query");
    // App columns and filters: nothing more is read unless the request names some.
    const appList = await planAppList(db, "customer", customers.id, q);
    const result = await listCustomers(db, {
        appCondition: appList.condition,
        page: q.page,
        limit: q.limit,
        after: q.after,
        before: q.before,
        search: q.search || "",
        showTrashed: q.trashed === "true",
        sort: q.sort as "name" | "totalOrders" | "totalSpent" | "lastOrderAt" | "createdAt" | "updatedAt" | undefined,
        order: q.order as "asc" | "desc" | undefined,
        filters: await customerListFiltersFromQuery(db, q),
    });
    const appValues = await appList.values(result.customers.map((customer) => customer.id));
    return ok(c, { ...result, ...(appValues ? { appValues } : {}) });
});

// ── Create Customer ──

// The first address is the one postal address shape (schemas/postal-address.ts):
// the store's delivery place ids only under `placeIds`.
const createCustomerBody = z.object({
    name: createCustomerSchema.shape.name,
    email: createCustomerSchema.shape.email,
    phone: createCustomerSchema.shape.phone,
    address: postalAddressInputSchema.nullable().optional().openapi({ description: "The first address, which becomes the default." }),
    skipAddressValidation: z.boolean().optional().openapi({
        description: "Save the address as given, without the country's address rules.",
    }),
});

/** A postal address as the customers service takes it (place ids beside the canonical fields). */
function serviceAddress(address: PostalAddressInput, skipValidation: boolean | undefined) {
    const { placeIds, ...lines } = address;
    return {
        ...lines,
        city: placeIds?.city ?? null,
        zone: placeIds?.zone ?? null,
        area: placeIds?.area ?? null,
        ...(skipValidation === undefined ? {} : { skipValidation }),
    };
}

const createCustomerRoute = createRoute({
    operationId: "dashboard.customers.create",
    permission: PERMISSIONS.CUSTOMERS_CREATE,
    when: "Use when adding a new customer by hand: name, phone, email and their first delivery address in one call.",
    method: "post",
    path: "/",
    tags: ["Admin - Customers"],
    summary: "Create a customer, with their first address",
    request: { body: jsonBody(createCustomerBody) },
    responses: { 201: jsonResponse("The new customer", customerEnvelope) }
});

app.openapi(createCustomerRoute, async (c) => {
    const db = c.get("db");
    const { address, skipAddressValidation, ...contact } = c.req.valid("json");
    const { id } = await createCustomer(db, {
        ...contact,
        address: address ? serviceAddress(address, skipAddressValidation) : address,
    }, staffId(c));
    return created(c, { customer: await readCustomerResource(db, id) });
});

// ── Bulk Delete Customers ──

const bulkDeleteRoute = createRoute({
    operationId: "dashboard.customers.bulk_delete",
    permission: PERMISSIONS.CUSTOMERS_DELETE,
    optionPermissions: { permanent: PERMISSIONS.CUSTOMERS_DELETE },
    agent: { risk: "destructive", batch: "forbidden" },
    when: "Use when moving several customers to trash at once.",
    method: "post",
    path: "/bulk-delete",
    tags: ["Admin - Customers"],
    summary: "Bulk delete customers",
    request: {
        body: jsonBody(z.object({
            customerIds: z.array(z.string().min(1).max(128)).min(1).max(90).optional(),
            matching: customerMatchingSchema.optional(),
            permanent: z.boolean().default(false)
        }))
    },
    responses: {
        200: jsonResponse("Customers moved to trash or deleted; with `matching`, where the next slice starts", successEnvelope(z.object({ matching: matchingResultSchema.optional() }))),
    }
});

app.openapi(bulkDeleteRoute, async (c) => {
    const db = c.get("db");
    const { customerIds: listed, matching, permanent } = c.req.valid("json");
    requireOneSelection(listed, matching);
    // A permanent delete reads only customers without orders: the others stay in Trash.
    const slice = matching ? await readCustomerSlice(db, matching, { trashed: permanent, deletableOnly: permanent }) : null;
    const customerIds = slice ? slice.ids : listed!;
    if (customerIds.length > 0) await bulkDeleteCustomers(db, customerIds, permanent, staffId(c), c.env as never);
    return ok(c, slice ? { matching: { processed: customerIds.length, skipped: 0, next: slice.next } satisfies MatchingResult } : {});
});

// ── Bulk Restore Customers ──

app.openapi(createRoute({
    operationId: "dashboard.customers.bulk_restore",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    when: "Use when restoring several trashed customers, by ids or by a filter.",
    method: "post",
    path: "/bulk-restore",
    tags: ["Admin - Customers"],
    summary: "Restore several trashed customers",
    description: "Restores the listed customers, or one slice of the trashed customers a filter matches (`matching`). A guest record merged into an account stays merged.",
    request: {
        body: jsonBody(z.object({
            customerIds: z.array(z.string().min(1).max(128)).min(1).max(90).optional(),
            matching: customerMatchingSchema.optional(),
        })),
    },
    responses: {
        200: jsonResponse("Customers restored", successEnvelope(z.object({
            restored: z.array(z.string()),
            blocked: z.array(z.string()),
            matching: matchingResultSchema.optional(),
        }))),
    },
}), async (c) => {
    const db = c.get("db");
    const { customerIds: listed, matching } = c.req.valid("json");
    requireOneSelection(listed, matching);
    const slice = matching ? await readCustomerSlice(db, matching, { trashed: true, limit: storeLimits().lists.bulkPerRowSlice }) : null;
    const result = await bulkRestoreCustomers(db, slice ? slice.ids : listed!, staffId(c));
    return ok(c, {
        ...result,
        ...(slice ? { matching: { processed: result.restored.length, skipped: result.blocked.length, next: slice.next } satisfies MatchingResult } : {}),
    });
});

// ── Get Customer By ID ──

const getByIdRoute = createRoute({
    operationId: "dashboard.customers.get",
    permission: PERMISSIONS.CUSTOMERS_VIEW,
    when: "Use when reading one customer's profile by id.",
    method: "get",
    path: "/{id}",
    tags: ["Admin - Customers"],
    summary: "Get a customer by ID",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Customer details", successEnvelope(customerDetailSchema.extend({ relatedObjects: z.array(relatedObjectRecordSchema) }))) },
});

app.openapi(getByIdRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const customer = await getCustomerDetail(db, id, relatedObjectsProjection(c, "customer", id));
    if (!customer) throw new NotFoundError("Customer not found");
    return ok(c, withRelatedObjects(customer));
});

// ── Update Customer ──

const updateCustomerRoute = createRoute({
    operationId: "dashboard.customers.update",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    agent: {
      moneyFields: {
        read: "dashboard.customers.get",
        preconditions: [{ input: "/body/expectedTaxExempt", read: "/data/taxExempt" }, { input: "/body/expectedTaxExemptionId", read: "/data/taxExemptionId" }],
        // Whoever proves the contact a record is kept under gets its gift cards and orders.
        fields: {
          "/body/taxExempt": "/data/taxExempt", "/body/taxExemptionId": "/data/taxExemptionId",
          "/body/phone": "/data/phone", "/body/email": "/data/email",
        },
      },
    },
    when: "Use when editing a customer's name, phone, email or notes.",
    method: "put",
    path: "/{id}",
    tags: ["Admin - Customers"],
    summary: "Update a customer",
    description: "Changes the contact and tax fields sent. Tags are replaced with `PUT /api/v1/admin/customers/{id}/tags` and addresses through `/addresses`; a field this body does not declare is refused (400 `validation_error`), nothing saved. An app needs the read_customer_* scope that reads each contact field it sends (403 `contact_scope_required`, naming every field and scope missing).",
    request: { params: z.object({ id: z.string() }), body: jsonBody(updateCustomerSchema) },
    responses: {
        200: jsonResponse("The customer as updated", customerEnvelope),
        // The customer's data was erased: the record keeps no personal data.
    },
    errors: [409],
});

app.openapi(updateCustomerRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    // Whoever proves the contact a record is kept under gets its orders and gift cards.
    assertContactWriteAllowed(c, (["name", "email", "phone"] as const).filter((field) => body[field] !== undefined).map((field) => [field, field] as const));
    await updateCustomer(db, id, body, staffId(c));
    return ok(c, { customer: await readCustomerResource(db, id) });
});

// ── Delete Customer ──

const deleteCustomerRoute = createRoute({
    operationId: "dashboard.customers.delete",
    permission: PERMISSIONS.CUSTOMERS_DELETE,
    agent: { risk: "destructive" },
    when: "Use when moving one customer to trash.",
    method: "delete",
    path: "/{id}",
    tags: ["Admin - Customers"],
    summary: "Soft-delete a customer",
    request: { params: z.object({ id: z.string() }) },
    responses: { 204: noContentResponse },
    onlyErrors: [404],
});

app.openapi(deleteCustomerRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await deleteCustomer(db, id, staffId(c));
    return noContent(c);
});

// ── Permanent Delete Customer ──

const permanentDeleteRoute = createRoute({
    operationId: "dashboard.customers.delete_permanently",
    permission: PERMISSIONS.CUSTOMERS_DELETE,
    agent: { risk: "destructive", batch: "forbidden" },
    when: "Use when a trashed customer who never ordered must be deleted for good.",
    method: "delete",
    path: "/{id}/permanent",
    tags: ["Admin - Customers"],
    summary: "Permanently delete a customer",
    request: { params: z.object({ id: z.string() }) },
    responses: { 204: noContentResponse },
    onlyErrors: [],
});

app.openapi(permanentDeleteRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await permanentlyDeleteCustomer(db, id, staffId(c), c.env as never);
    return noContent(c);
});

// ── Restore Customer ──

const restoreCustomerRoute = createRoute({
    operationId: "dashboard.customers.restore",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    when: "Use when bringing one trashed customer back.",
    method: "post",
    path: "/{id}/restore",
    tags: ["Admin - Customers"],
    summary: "Restore a soft-deleted customer",
    request: { params: z.object({ id: z.string() }) },
    responses: {
        204: noContentResponse,
        // The customer's data was erased (an erased record is never restored).
    },
    errors: [409],
});

app.openapi(restoreCustomerRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await restoreCustomer(db, id, staffId(c));
    return noContent(c);
});

// ── Erase a customer's personal data (final audit I10) ──

const eraseResultSchema = z.object({
    customerId: z.string(),
    erased: z.boolean().openapi({ description: "False when the customer was already erased: nothing changed." }),
    mergedRecords: z.number().int().openapi({ description: "Guest records merged into this customer, erased with it." }),
    orders: z.number().int().openapi({ description: "Orders whose contact and addresses were scrubbed. Their money, lines and region stay." }),
    pending: z.object({
        files: z.number().int().openapi({ description: "The buyer's conversation images still to delete from storage." }),
        paymentMethods: z.number().int().openapi({ description: "Saved payment methods still to detach at their provider. They can no longer be charged." }),
    }).openapi({ description: "Work outside the database that is recorded and runs in the background, retried until it is done. Erasing the customer again resumes it." }),
    complete: z.boolean().openapi({ description: "True only when nothing is pending: every image is deleted and every saved method detached." }),
}).openapi("CustomerErasureResult");

const eraseCustomerRoute = createRoute({
    operationId: "dashboard.customers.erase",
    // Erasure also needs a Super Admin (the route checks it).
    permission: PERMISSIONS.CUSTOMERS_DELETE,
    // Erasure (final audit I10): Super Admin only, never an app; the merchant approves an agent's call.
    agent: { stability: "internal", risk: "destructive", openWorld: true, batch: "forbidden" },
    when: "Use when a customer asks to have their personal data erased (right to erasure): scrubs their contact, addresses and words while orders and money records stay.",
    method: "post",
    path: "/{id}/erase",
    tags: ["Admin - Customers"],
    summary: "Erase a customer's personal data",
    description: "The right to erasure for a customer who ordered. Scrubs the customer's contact and every guest record merged into it; deletes their addresses, sign-in identities, sessions, saved payment methods, marketing consents, push subscriptions and app roles (an address that said no to marketing keeps its no, as a keyed digest nobody can read); scrubs the contact, recipient, street lines, phones and notes on their orders (money, lines and region stay for the books); gives their reviews the fallback name; and erases their words and images in conversations. The record is retired and cannot be restored. Emits `customer.erased` so apps erase their copies. Refused while an order is still in progress, and then nothing changes anywhere. Deleting the images from storage and detaching the saved methods at their provider run after the erasure commits, in the background, retried until done (`pending`); erasing again resumes them. Only a Super Admin may erase (an agent only for a Super Admin owner); it cannot be undone.",
    request: { params: z.object({ id: z.string().min(1).max(128) }) },
    responses: { 200: jsonResponse("Erased", successEnvelope(eraseResultSchema)) },
});

app.openapi(eraseCustomerRoute, async (c) => {
    const actor = requireStoreOwner(c, "Only the store owner can erase a customer's data.");
    const { id } = c.req.valid("param");
    const db = c.get("db");
    // The erasure decides and commits first (a refusal touches nothing); its storage and
    // provider work is recorded in that commit and runs after the response, then by the cron.
    const result = await eraseCustomer(db, { customerId: id, actorId: actor.id, encryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>), env: c.env as never });
    if (!result.complete) await drainCustomerErasureAfterResponse(c, db, result.customerId);
    return ok(c, result);
});

// ── Sign-in reset: the one action that changes how a customer signs in ──

const resetSignInRoute = createRoute({
    operationId: "dashboard.customers.reset_sign_in",
    // A sign-in reset changes how a customer signs in: its own sensitive permission.
    permission: PERMISSIONS.CUSTOMERS_RESET_SIGN_IN,
    // A sign-in reset changes how the customer signs in: never an app, and an agent always waits for approval.
    agent: { stability: "internal", risk: "destructive", impact: "security", confirmation: "required", batch: "forbidden" },
    when: "Use when a customer lost every way to sign in and the store confirmed who they are: changes how they sign in to one recovery contact.",
    method: "post",
    path: "/{id}/reset-sign-in",
    tags: ["Admin - Customers"],
    summary: "Reset how a customer signs in, to one recovery contact",
    description: `For a customer who lost every way to sign in. In one step: every proven phone and email of the account stops signing in, its linked sign-in apps are removed, it is signed out everywhere, and the one contact named here (a phone or an email) becomes its recovery contact. For ${SIGN_IN_RECOVERY_DAYS} days, and only while the account proves nothing else, a sign-in code to that contact signs into this account and proves it. Refused (409 \`recovery_contact_taken\`) when the contact signs in to another account, live or closed, or is another account's recovery contact. Staff with the sensitive reset permission only; never an app; an agent always waits for approval. Ordinary customer edits never change a proven contact (409 \`contact_is_sign_in\`).`,
    request: {
        params: z.object({ id: z.string().min(1).max(128) }),
        body: jsonBody(z.union([
            z.object({ phone: z.string().trim().min(7).max(32) }).strict(),
            z.object({ email: z.string().trim().email().max(254) }).strict(),
        ]).openapi({ description: "The one recovery contact: a phone or an email." })),
    },
    responses: {
        200: jsonResponse("Reset", successEnvelope(z.object({
            recovery: z.enum(["phone", "email"]),
            expiresAt: z.number().int().openapi({ description: "Unix seconds: after it the recovery contact reaches nothing." }),
            recoveryDays: z.number().int(),
        }))),
    },
    errors: [409],
});

/** The one recovery contact a reset names (the route and its prepare). */
export async function signInResetContact(db: Database, body: { phone?: string; email?: string }): Promise<SignInRecoveryContact> {
    if (body.phone === undefined) return { email: body.email! };
    const parsed = parseContactPhone(body.phone, { country: await typedPhoneCountry(db, [body.phone]) });
    if (!parsed.ok) throw new ValidationError(parsed.message, { field: "phone", reason: parsed.reason });
    return { phone: parsed.value };
}

app.openapi(resetSignInRoute, async (c) => {
    if (requestAppId(c)) throw new ForbiddenError("An app cannot change how a customer signs in.");
    const staff = requestStaffUser(c);
    if (!staff?.id) throw new ForbiddenError("Sign in again to reset a customer's sign-in.");
    const agent = c.get("agentPrincipal") as { grantId?: string; ownerUserId?: string } | undefined;
    const actorId = agent?.grantId ? `agent:${agent.grantId}:${agent.ownerUserId ?? staff.id}` : staff.id;
    const db = c.get("db");
    const result = await resetCustomerSignIn(db, c.req.valid("param").id, { contact: await signInResetContact(db, c.req.valid("json")), actorId });
    return ok(c, { ...result, recoveryDays: SIGN_IN_RECOVERY_DAYS });
});

const confirmPhoneRoute = createRoute({
    operationId: "dashboard.customers.confirm_phone",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    // Whoever proves the number gets the record: never an app, and an agent always waits for approval.
    agent: { stability: "internal", impact: "security", confirmation: "required", batch: "forbidden" },
    when: "Use when staff checked that a customer's saved phone, marked as possibly somebody else's, is really theirs.",
    method: "post",
    path: "/{id}/confirm-phone",
    tags: ["Admin - Customers"],
    summary: "Confirm that the saved phone is the customer's",
    description: "For a customer whose phone reads `phoneUnconfirmed`: it may be somebody else's (a foreign number once read as a Bangladeshi one), so proving it gives nobody this record. After this, whoever proves it with a code gets the record and its orders. Saving another number clears the mark too. Changes nothing when the phone is not marked. Never an app; an agent always waits for approval.",
    request: { params: z.object({ id: z.string().min(1).max(128) }) },
    responses: {
        200: jsonResponse("The customer as updated", customerEnvelope),
    },
    errors: [409],
});

app.openapi(confirmPhoneRoute, async (c) => {
    if (requestAppId(c)) throw new ForbiddenError("Only staff can confirm that a number is this customer's.");
    const { id } = c.req.valid("param");
    await confirmCustomerPhone(c.get("db"), id, staffId(c)!);
    return ok(c, { customer: await readCustomerResource(c.get("db"), id) });
});

// ── The address book (MARKETS-DESIGN D7, Shopify's customer addresses) ──

const addressListPayload = z.object({ addresses: z.array(customerAddressSchema) });
const addressParams = z.object({ id: z.string(), addressId: z.string() });

const listAddressesRoute = createRoute({
    operationId: "dashboard.customers.addresses_list",
    // The address book. Deleting an address deletes no customer: an edit.
    permission: PERMISSIONS.CUSTOMERS_VIEW,
    when: "Use when reading a customer's saved addresses.",
    method: "get",
    path: "/{id}/addresses",
    tags: ["Admin - Customers"],
    summary: "List a customer's addresses",
    description: "The address book, the default first. Each address has the canonical fields its country's rules allow (GET /api/v1/address-rules/{countryCode}) and, in Bangladesh, the City/Thana/Area location ids and names.",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Addresses", successEnvelope(addressListPayload)) },
});

app.openapi(listAddressesRoute, async (c) => {
    const { id } = c.req.valid("param");
    return ok(c, { addresses: await listCustomerAddresses(c.get("db"), id) });
});

const createAddressRoute = createRoute({
    operationId: "dashboard.customers.addresses_create",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    // The address book (MARKETS-DESIGN D7).
    agent: { moneyFields: { fields: {}, references: { customerAttributes: { fields: ["city", "zone"] } } } },
    when: "Use when adding another address to an existing customer's address book.",
    method: "post",
    path: "/{id}/addresses",
    tags: ["Admin - Customers"],
    summary: "Add an address to a customer's address book",
    description: "The country's rules decide the required fields; a Bangladesh address sends the City/Thana/Area ids (`city`, `zone`, optional `area`). The first address is the default; `isDefault` makes a later one the default. `skipValidation` keeps an address that breaks its rules, marked validationSkipped.",
    request: { params: z.object({ id: z.string() }), body: jsonBody(customerAddressInputSchema) },
    responses: {
        201: jsonResponse("Address added", successEnvelope(customerAddressSchema)),
        // The address book is full, or the customer's data was erased.
    },
    errors: [409],
});

app.openapi(createAddressRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { skipValidation, ...address } = c.req.valid("json");
    return created(c, await createCustomerAddress(c.get("db"), id, address, { skipValidation }));
});

const updateAddressRoute = createRoute({
    operationId: "dashboard.customers.addresses_update",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    agent: { moneyFields: { fields: {}, references: { customerAttributes: { fields: ["city", "zone"] } } } },
    when: "Use when correcting one address in a customer's address book. It replaces the whole address: send every field, not only the changed one.",
    method: "put",
    path: "/{id}/addresses/{addressId}",
    tags: ["Admin - Customers"],
    summary: "Replace an address in a customer's address book",
    description: "The address sent becomes the stored one: a field left out is cleared, and the country's required fields (a city and thana in Bangladesh) are required again.",
    request: { params: addressParams, body: jsonBody(customerAddressInputSchema) },
    responses: { 200: jsonResponse("Address updated", successEnvelope(customerAddressSchema)) },
});

app.openapi(updateAddressRoute, async (c) => {
    const { id, addressId } = c.req.valid("param");
    const { skipValidation, ...address } = c.req.valid("json");
    return ok(c, await updateCustomerAddress(c.get("db"), id, addressId, address, { skipValidation }));
});

const setDefaultAddressRoute = createRoute({
    operationId: "dashboard.customers.addresses_set_default",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    agent: { moneyFields: { fields: {}, references: { customerAttributes: { fields: ["city", "zone"] } } } },
    when: "Use when making one address the customer's default shipping address.",
    method: "post",
    path: "/{id}/addresses/{addressId}/default",
    tags: ["Admin - Customers"],
    summary: "Make an address the customer's default",
    request: { params: addressParams },
    responses: { 200: jsonResponse("Default address", successEnvelope(customerAddressSchema)) },
});

app.openapi(setDefaultAddressRoute, async (c) => {
    const { id, addressId } = c.req.valid("param");
    return ok(c, await setDefaultCustomerAddress(c.get("db"), id, addressId));
});

const setDefaultBillingAddressRoute = createRoute({
    operationId: "dashboard.customers.addresses_set_default_billing",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    when: "Use when making one address the customer's default billing address.",
    method: "post",
    path: "/{id}/addresses/{addressId}/default-billing",
    tags: ["Admin - Customers"],
    summary: "Make an address the customer's default billing address",
    description: "Without one, the default address bills too.",
    request: { params: addressParams },
    responses: { 200: jsonResponse("Default billing address", successEnvelope(customerAddressSchema)) },
});

app.openapi(setDefaultBillingAddressRoute, async (c) => {
    const { id, addressId } = c.req.valid("param");
    return ok(c, await setDefaultBillingCustomerAddress(c.get("db"), id, addressId));
});

const deleteAddressRoute = createRoute({
    operationId: "dashboard.customers.addresses_delete",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    agent: { risk: "destructive" },
    when: "Use when removing an address from a customer's address book.",
    method: "delete",
    path: "/{id}/addresses/{addressId}",
    tags: ["Admin - Customers"],
    summary: "Remove an address from a customer's address book",
    description: "When the default goes, the most recently updated other address becomes the default.",
    request: { params: addressParams },
    responses: { 204: noContentResponse },
});

app.openapi(deleteAddressRoute, async (c) => {
    const { id, addressId } = c.req.valid("param");
    await deleteCustomerAddress(c.get("db"), id, addressId);
    return noContent(c);
});

// ── Saved payment methods (security audit N3) ──
// The cards or wallets a provider kept for this customer, with what each was
// kept for and the app that may charge it. Staff remove one when the buyer
// asks; the buyer can also do it in their account.

const paymentMethodListPayload = z.object({ paymentMethods: z.array(staffSavedPaymentMethodSchema) });

const listPaymentMethodsRoute = createRoute({
    operationId: "dashboard.customers.payment_methods_list",
    // Saved cards on the customer page (brand and last four only). Removing one
    // stops future charges for the buyer: an edit of the customer. Apps reach
    // saved methods only through the stable payment_methods operations.
    permission: PERMISSIONS.CUSTOMERS_VIEW,
    // Saved cards on the customer page (security audit N3); apps use the stable payment_methods operations.
    agent: { stability: "internal" },
    when: "Use when reading which cards or wallets a customer saved for later charges, and which app may charge each.",
    method: "get",
    path: "/{id}/payment-methods",
    tags: ["Admin - Customers"],
    summary: "List a customer's saved payment methods",
    description: "Active cards or wallets kept by a payment provider for charges without the buyer, oldest first: brand, last four digits, expiry, what each was kept for and the app that may charge it. Never the provider's reference.",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Saved payment methods", successEnvelope(paymentMethodListPayload)) },
});

app.openapi(listPaymentMethodsRoute, async (c) => {
    const { id } = c.req.valid("param");
    const methods = await listCustomerPaymentMethods(c.get("db"), id, { kind: "staff" });
    return ok(c, { paymentMethods: methods.map(staffSavedPaymentMethod) });
});

const deletePaymentMethodRoute = createRoute({
    operationId: "dashboard.customers.payment_methods_delete",
    permission: PERMISSIONS.CUSTOMERS_EDIT,
    agent: { stability: "internal", risk: "destructive", openWorld: true, batch: "forbidden" },
    when: "Use when a customer asks to remove a saved card so nothing charges it again.",
    method: "delete",
    path: "/{id}/payment-methods/{methodId}",
    tags: ["Admin - Customers"],
    summary: "Remove a customer's saved payment method",
    description: "Detaches the method at its provider, then removes it: nothing can charge it again. Answers the customer's remaining methods.",
    request: { params: z.object({ id: z.string(), methodId: z.string().min(1).max(128) }) },
    responses: { 200: jsonResponse("Saved payment methods", successEnvelope(paymentMethodListPayload)) },
});

app.openapi(deletePaymentMethodRoute, async (c) => {
    const { id, methodId } = c.req.valid("param");
    const db = c.get("db");
    // Scoped to this customer's methods: a method id from another customer reads as not found.
    await removeCustomerPaymentMethod(db, {
        methodId,
        actor: { kind: "customer", customerId: id },
        providers: () => requestPaymentProviders(c),
        encryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
    });
    const methods = await listCustomerPaymentMethods(db, id, { kind: "staff" });
    return ok(c, { paymentMethods: methods.map(staffSavedPaymentMethod) });
});

// ── Get Customer History ──

const getHistoryRoute = createRoute({
    operationId: "dashboard.customers.history",
    // Orders, spend and edits, beside the contact the customer view already shows.
    permission: { allOf: [PERMISSIONS.CUSTOMERS_VIEW, PERMISSIONS.CUSTOMERS_VIEW_HISTORY] },
    when: "Use when asked what one customer bought before: their orders, lifetime spend and recent orders.",
    method: "get",
    path: "/{id}/history",
    tags: ["Admin - Customers"],
    summary: "Get customer details with history and orders",
    request: {
        params: z.object({ id: z.string() }),
        query: z.object({
            historyPage: z.coerce.number().int().min(1).default(1),
            historyLimit: z.coerce.number().int().min(1).max(50).default(20),
            ordersPage: z.coerce.number().int().min(1).default(1),
            ordersLimit: z.coerce.number().int().min(1).max(25).default(5),
        }),
    },
    responses: { 200: jsonResponse("Customer history data", successEnvelope(customerHistoryPayloadSchema)) }
});

type HistoryAuthor = {
    kind: "staff" | "app" | "agent" | "buyer" | "system";
    name: string | null;
    appId: string | null;
    connection: string | null;
    client: string | null;
};
type AgentAuthor = { ownerName: string | null; connection: string | null; client: string | null };

/** `agent:<grant id>:<owner user id>`, as an approved agent's write records its actor. */
function agentActorIds(actorId: string | null): { grantId: string; ownerUserId: string } | null {
    const match = actorId ? /^agent:([^:]+):(.+)$/.exec(actorId) : null;
    return match ? { grantId: match[1]!, ownerUserId: match[2]! } : null;
}

/** Each agent actor among these entries: its connection (name, client) and the staff member it ran as, read once each. */
async function readAgentAuthors(db: Database, actorIds: ReadonlyArray<string | null>): Promise<Map<string, AgentAuthor>> {
    const agents = [...new Set(actorIds.filter((id): id is string => agentActorIds(id) !== null))];
    const authors = new Map<string, AgentAuthor>();
    if (agents.length === 0) return authors;
    const ids = agents.map((id) => agentActorIds(id)!);
    const { readAgentConnection } = await import("../../agent-access/audit");
    const [connections, owners] = await Promise.all([
        Promise.all([...new Set(ids.map((id) => id.grantId))].map(async (grantId) => [grantId, await readAgentConnection(db, grantId)] as const)),
        db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, [...new Set(ids.map((id) => id.ownerUserId))])),
    ]);
    const connectionOf = new Map(connections);
    const ownerOf = new Map(owners.map((owner) => [owner.id, owner.name]));
    for (const [index, actorId] of agents.entries()) {
        const connection = connectionOf.get(ids[index]!.grantId) ?? null;
        authors.set(actorId, { ownerName: ownerOf.get(ids[index]!.ownerUserId) ?? null, connection: connection?.name ?? null, client: connection?.client ?? null });
    }
    return authors;
}

/**
 * Who made a history entry. An app's dashboard call records `app:<plugin id>`
 * (entries written before the app kind existed say "staff"), and an approved
 * agent's `agent:<grant>:<owner>` (a sign-in reset), so the id decides.
 */
function historyAuthor(
    actor: string | null,
    actorId: string | null,
    actorName: string | null,
    agents: ReadonlyMap<string, AgentAuthor>,
): HistoryAuthor | null {
    if (!actor) return null;
    const none = { appId: null, connection: null, client: null };
    if (actorId?.startsWith("app:")) return { ...none, kind: "app", name: null, appId: actorId.slice(4) };
    const agent = actorId ? agents.get(actorId) : undefined;
    if (agent) return { ...none, kind: "agent", name: agent.ownerName, connection: agent.connection, client: agent.client };
    if (actor === "buyer" || actor === "system") return { ...none, kind: actor, name: null };
    return { ...none, kind: "staff", name: actorName ?? null };
}

app.openapi(getHistoryRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const { historyPage, historyLimit, ordersPage, ordersLimit } = c.req.valid("query");
    const historyOffset = (historyPage - 1) * historyLimit;
    const ordersOffset = (ordersPage - 1) * ordersLimit;

    const mergedInto = alias(customers, "merged_into");
    const relatedCustomer = alias(customers, "related_customer");
    const movedOrder = alias(orders, "moved_order");
    const samePhone = alias(customers, "same_phone");
    const [customerResults, history, customerOrders, historyCountRows, orderCountRows, samePhoneRows] = await db.batch([
        db
            .select({
                id: customers.id,
                name: customers.name,
                email: customers.email,
                phone: customers.phone,
                accountClaimedAt: sql<number | null>`CAST(${customers.accountClaimedAt} AS INTEGER)`,
                origin: customers.origin,
                latestOrderName: latestOrderNameSql().as("latest_order_name"),
                mergedIntoId: sql<string | null>`${mergedInto.id}`.as("merged_into_id"),
                mergedIntoName: sql<string | null>`${mergedInto.name}`.as("merged_into_name"),
                ...customerOrderFacts(),
                createdAt: sql<number>`CAST(${customers.createdAt} AS INTEGER)`,
                updatedAt: sql<number>`CAST(${customers.updatedAt} AS INTEGER)`,
                deletedAt: sql<number | null>`CAST(${customers.deletedAt} AS INTEGER)`,
                erasedAt: sql<number | null>`CAST(${customers.erasedAt} AS INTEGER)`,
            })
            .from(customers)
            .leftJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
            .leftJoin(mergedInto, eq(mergedInto.id, customers.mergedIntoCustomerId))
            .where(eq(customers.id, id)),
        db
            .select({
                id: customerHistory.id,
                name: customerHistory.name,
                email: customerHistory.email,
                phone: customerHistory.phone,
                changeType: customerHistory.changeType,
                orderId: customerHistory.orderId,
                orderNumber: sql<number | null>`${movedOrder.orderNumber}`.as("moved_order_number"),
                relatedCustomerId: customerHistory.relatedCustomerId,
                relatedCustomerName: sql<string | null>`${relatedCustomer.name}`.as("related_customer_name"),
                relatedCustomerPhone: sql<string | null>`${relatedCustomer.phone}`.as("related_customer_phone"),
                relatedCustomerClaimedAt: sql<number | null>`${relatedCustomer.accountClaimedAt}`.as("related_customer_claimed_at"),
                relatedCustomerOrigin: sql<string | null>`${relatedCustomer.origin}`.as("related_customer_origin"),
                verifiedContact: customerHistory.verifiedContact,
                actor: customerHistory.actor,
                actorId: customerHistory.actorId,
                actorName: sql<string | null>`${user.name}`.as("actor_name"),
                createdAt: sql<number>`CAST(${customerHistory.createdAt} AS INTEGER)`,
            })
            .from(customerHistory)
            .leftJoin(movedOrder, eq(movedOrder.id, customerHistory.orderId))
            .leftJoin(relatedCustomer, eq(relatedCustomer.id, customerHistory.relatedCustomerId))
            .leftJoin(user, eq(user.id, customerHistory.actorId))
            .where(eq(customerHistory.customerId, id))
            .orderBy(sql`${customerHistory.createdAt} DESC`)
            .limit(historyLimit)
            .offset(historyOffset),
        db
            .select({
                id: orders.id,
                orderNumber: orders.orderNumber,
                customerName: orders.customerName,
                totalAmountMinor: orders.totalAmountMinor,
                currencyCode: orders.currencyCode,
                currencyDecimalPlaces: orders.currencyDecimalPlaces,
                status: orders.status,
                paymentStatus: orders.paymentStatus,
                createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`,
            })
            .from(orders)
            .where(and(
                eq(orders.customerId, id),
                isNull(orders.deletedAt),
            ))
            .orderBy(sql`${orders.createdAt} DESC`)
            .limit(ordersLimit)
            .offset(ordersOffset),
        db
            .select({ total: sql<number>`COUNT(*)` })
            .from(customerHistory)
            .where(eq(customerHistory.customerId, id)),
        db
            .select({ total: sql<number>`COUNT(*)` })
            .from(orders)
            .where(and(
                eq(orders.customerId, id),
                isNull(orders.deletedAt),
            )),
        db
            .select({
                id: samePhone.id,
                name: samePhone.name,
                phone: samePhone.phone,
                accountClaimedAt: samePhone.accountClaimedAt,
                origin: samePhone.origin,
            })
            .from(samePhone)
            .innerJoin(customers, eq(customers.id, id))
            .where(and(
                // Customers without a phone never share one.
                isNotNull(contactPhoneSql(customers.phone)),
                eq(samePhone.phone, customers.phone),
                sql`${samePhone.id} != ${id}`,
                isNull(samePhone.deletedAt),
            ))
            .limit(5),
    ]);

    const customer = customerResults[0];
    if (!customer) throw new NotFoundError("Customer not found");

    const { totalSpentMinor, spendCurrency, origin, mergedIntoId, mergedIntoName, ...customerFacts } = customer;
    const enrichedCustomer = {
        ...customerFacts,
        kind: customerKind({ accountClaimedAt: customer.accountClaimedAt, origin }),
        deletedAt: customer.deletedAt ? new Date(customer.deletedAt * 1000) : null,
        erasedAt: customer.erasedAt ? new Date(customer.erasedAt * 1000) : null,
        mergedInto: mergedIntoId ? { id: mergedIntoId, name: mergedIntoName ?? "" } : null,
        samePhone: samePhoneRows.flatMap((row) => row.phone ? [{ id: row.id, name: row.name, phone: row.phone, kind: customerKind(row) }] : []),
        totalSpent: paidSpendAmount({ totalSpentMinor, spendCurrency }),
        accountClaimedAt: customer.accountClaimedAt ? new Date(customer.accountClaimedAt * 1000) : null,
        lastOrderAt: customer.lastOrderAt ? new Date(customer.lastOrderAt * 1000) : null,
        createdAt: new Date(customer.createdAt * 1000),
        updatedAt: new Date(customer.updatedAt * 1000),
    };

    const agents = await readAgentAuthors(db, history.map((entry) => entry.actorId));
    const enrichedHistory = history.map(({
        orderId, orderNumber, relatedCustomerId, relatedCustomerName, relatedCustomerPhone,
        relatedCustomerClaimedAt, relatedCustomerOrigin, actor, actorId, actorName, ...record
    }) => ({
        ...record,
        author: historyAuthor(actor, actorId, actorName, agents),
        order: orderId ? { id: orderId, orderNumber: orderNumber ?? null } : null,
        relatedCustomer: relatedCustomerId
            ? {
                id: relatedCustomerId,
                name: relatedCustomerName ?? "",
                phone: phoneOrNull(relatedCustomerPhone),
                kind: customerKind({ accountClaimedAt: relatedCustomerClaimedAt, origin: relatedCustomerOrigin }),
            }
            : null,
        createdAt: new Date(record.createdAt * 1000),
    }));

    const enrichedOrders = customerOrders.map(({ totalAmountMinor, currencyDecimalPlaces, ...order }) => ({
        ...order,
        totalAmount: fromMinor(totalAmountMinor, currencyDecimalPlaces),
        createdAt: new Date(order.createdAt * 1000),
    }));

    const historyTotal = Number(historyCountRows[0]?.total ?? 0);
    const ordersTotal = Number(orderCountRows[0]?.total ?? 0);
    const historyTotalPages = Math.ceil(historyTotal / historyLimit);
    const ordersTotalPages = Math.ceil(ordersTotal / ordersLimit);

    return ok(c, {
        customer: enrichedCustomer,
        history: enrichedHistory,
        orders: enrichedOrders,
        pagination: {
            history: {
                page: historyPage,
                limit: historyLimit,
                total: historyTotal,
                totalPages: historyTotalPages,
                hasNextPage: historyPage < historyTotalPages,
            },
            orders: {
                page: ordersPage,
                limit: ordersLimit,
                total: ordersTotal,
                totalPages: ordersTotalPages,
                hasNextPage: ordersPage < ordersTotalPages,
            },
        },
    });
});

export { app as adminCustomerRoutes };
