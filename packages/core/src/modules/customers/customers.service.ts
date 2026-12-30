// src/modules/customers/customers.service.ts
// All DB queries and business logic for the customers domain.

import { listCountCap } from "@scalius/shared/pagination";
import {
    agentAuditEvents,
    buyerUploads,
    customerAddresses,
    customerMarketingConsents,
    customerOrderStats,
    customerTagLinks,
    customers,
    customerHistory,
    customerSessions,
    firstCustomerAddressId,
    orders,
} from "@scalius/database/schema";
import { sql, isNull, asc, eq, and, or, inArray, getTableColumns, type SQL, type SQLWrapper } from "drizzle-orm";
import { BULK_MATCHING_SLICE, matchingSliceCondition, nextMatchingCursor } from "../../utils/bulk-matching";
import { inJsonArray } from "../../utils/in-json-array";
import { alias, type SelectedFields } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import { currencyExponent } from "@scalius/shared/currency-policy";
import { fromMinor } from "@scalius/shared/money";
import { buyerContacts } from "./buyer-contacts";
import { deleteThreadsOf, deleteUploadsOf } from "./customer-erasure";
import { eraseOptOutContacts } from "./marketing-opt-outs";
import { customerKind, findContactCustomer, guestRecordForContact, normalizeContactEmail, trustOrderPhones } from "./customer-identity";
import { insertCustomer, isSignInChangedError, SIGN_IN_RECOVERY_DAYS, signInChangedConflict, trashCustomers, writeCustomerWhere, writeSignIn } from "./sign-in-writes";
import type { MasterSecretEnvironment } from "@scalius/shared/runtime-secrets";
import { storedPhone } from "@scalius/shared/customer-auth-policy";
import { currentMarketingContactSql, segmentWhereSql } from "./customer-segments";
import {
    MARKETING_CHANNELS,
    marketingConsentContact,
    marketingConsentStatus,
    type CustomerSegmentDefinition,
    type MarketingChannel,
} from "@scalius/shared/customer-marketing";
import { listCustomerTags } from "./customer-tags";
import { peopleSearch, searchKeyColumn } from "../../search";
import { listTotal, planListRead, walkMatches, type ListSearch, type NamedSet } from "../../utils/list-lead";
import { qualifiedColumn } from "../../utils/qualified-column";
import type { CursorValueKind } from "@scalius/shared/pagination";
import {
    COUNT_PROBE_COLUMN,
    cappedCountQuery,
    cappedPagination,
    planKeysetPage,
    resolveReferencedBoundary,
} from "../../utils/keyset";
import { buildBatchGuard, type Database, getDatabaseProviderForClient, isBatchGuardError, safeBatch } from "@scalius/database/client";
import { customerNotErasedGuard, erasedCustomerConflict, isCustomerErasedError } from "./erased-guard";
import { AppError, ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { customerAuthDocument, readTypedPhone } from "../settings";
import { customerAddressColumns, listCustomerAddresses, resolveAddress } from "./addresses";

// Re-export schemas from the canonical validation module
export {
    addressInputSchema,
    customerAddressInputSchema,
    createCustomerSchema,
    updateCustomerSchema,
    type AddressInputBody,
    type CustomerAddressInputBody,
    type CreateCustomerInput,
    type UpdateCustomerInput,
} from "./customers.validation";
import type { CreateCustomerInput, UpdateCustomerInput } from "./customers.validation";

/** The customer's default address (the address book's one default row). */
const defaultAddress = alias(customerAddresses, "default_address");

/**
 * A customer's order count, spend and last order, for a select over
 * `customer_order_stats` (joined, or alone): the list, the customer's page and
 * the export read the same kept row (@scalius/database/customer-spend). The
 * spend is one amount in the shop's currency whatever currency each order was
 * paid in, so that currency names its decimals; a customer without an order
 * has none, and has spent nothing.
 */
export function customerOrderFacts() {
    return {
        totalOrders: sql<number>`COALESCE(${qualifiedColumn(customerOrderStats.ordersCount)}, 0)`,
        totalSpentMinor: sql<number>`COALESCE(${qualifiedColumn(customerOrderStats.totalSpentMinor)}, 0)`,
        spendCurrency: sql<string | null>`(SELECT spent_order.shop_currency FROM ${orders} AS spent_order WHERE spent_order.customer_id = ${qualifiedColumn(customerOrderStats.customerId)} LIMIT 1)`.as("spend_currency"),
        lastOrderAt: sql<number | null>`${qualifiedColumn(customerOrderStats.lastOrderAt)}`,
    };
}

export function paidSpendAmount(row: { totalSpentMinor: number; spendCurrency: string | null }): number {
    return row.spendCurrency ? fromMinor(Number(row.totalSpentMinor), currencyExponent(row.spendCurrency)) : 0;
}

// Drizzle renders a column unqualified in a single-table select, and an
// unqualified `id` inside the subquery binds to `orders.id`: the outer
// customer is always named by table.
const OUTER_CUSTOMER_ID = sql.raw('"customers"."id"');

/**
 * The name on the record's most recent order (a guest record's secondary
 * text), for a select over `customers`. One probe of
 * `orders_customer_activity_idx`.
 */
export function latestOrderNameSql() {
    return sql<string | null>`(SELECT ${orders.customerName} FROM ${orders} WHERE ${orders.customerId} = ${OUTER_CUSTOMER_ID} AND ${orders.deletedAt} IS NULL ORDER BY ${orders.createdAt} DESC, ${orders.orderNumber} DESC LIMIT 1)`;
}

/** Extra list filters (Customers & marketing): a tag, a segment's filters, a subscribed channel. */
export interface CustomerListFilters {
    /** Normalised tag the customer carries. */
    tag?: string;
    /** A segment definition (saved or inline) the customer must match. */
    segment?: CustomerSegmentDefinition;
    /** Customers subscribed on this channel now (`any`: on at least one). */
    subscribed?: MarketingChannel | "any";
}

/** The WHERE for the list filters (needs `customer_order_stats` LEFT JOINed). */
export function customerListFilterSql(filters: CustomerListFilters = {}): SQL[] {
    const conditions: SQL[] = [];
    if (filters.tag) {
        conditions.push(sql`EXISTS (SELECT 1 FROM ${customerTagLinks} WHERE ${customerTagLinks.customerId} = ${customers.id} AND ${customerTagLinks.tag} = ${filters.tag})`);
    }
    if (filters.segment) conditions.push(segmentWhereSql(filters.segment));
    if (filters.subscribed) {
        const channels = filters.subscribed === "any" ? MARKETING_CHANNELS : [filters.subscribed];
        const subscribed = channels.map((channel) => sql`EXISTS (SELECT 1 FROM ${customerMarketingConsents} WHERE ${customerMarketingConsents.customerId} = ${customers.id} AND ${customerMarketingConsents.channel} = ${channel} AND ${customerMarketingConsents.state} = 'subscribed' AND ${customerMarketingConsents.contact} = ${currentMarketingContactSql(channel)})`);
        conditions.push(sql`(${sql.join(subscribed, sql` OR `)})`);
    }
    return conditions;
}

/** The customers list's filters, shared by the list and its "all matching" bulk actions. */
export interface CustomerListFilter {
    search?: string;
    showTrashed?: boolean;
    filters?: CustomerListFilters;
    /** An app column filter (plugins/list-columns.ts): an indexed match on the app's records. */
    appCondition?: SQL;
}

/** The customers a search finds (`peopleSearch`): index lookups only, never a scan of every customer. */
function customerSearch(db: Database, term: string): ListSearch<{ name: string; phone: string | null; email: string | null }> | undefined {
    const people = peopleSearch(db, "customers", term);
    const setOf = (keys: SQL): NamedSet => ({ key: sql`customers.${sql.raw(searchKeyColumn(db))}`, keys });
    const narrow = people?.narrow;
    return people && {
        set: setOf(people.keys),
        parts: narrow && {
            // Segments read the order facts.
            rows: async (where) => await db.select({ name: customers.name, phone: customers.phone, email: customers.email })
                .from(customers).leftJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id)).where(where),
            narrow: async () => {
                const narrowed = await narrow();
                return "found" in narrowed ? { found: setOf(narrowed.found) } : { among: setOf(narrowed.rarest) };
            },
        },
        matches: ({ name, phone, email }) => people.matches({ text: [name, phone, email], phone, email }),
    };
}

/** The rowids of the customers a set names (`customerIds` selects `customer_id`), the set first. */
function namedCustomerRowids(customerIds: SQL): SQL {
    return sql`SELECT named_customer.rowid FROM (${customerIds}) AS named
        CROSS JOIN customers AS named_customer ON named_customer.id = named.customer_id`;
}

/**
 * The sets of customers the filters name, each an indexed read: the tag's
 * links, the channels' subscribed consents (a superset: the list's own
 * condition also checks the consent is for the current contact).
 */
function customerFilterSets(filters: CustomerListFilters = {}): NamedSet[] {
    // The list's own condition (`customerListFilterSql`) asks the same of each customer, so nothing is left to ask.
    const named = (customerIds: SQL): NamedSet => ({ key: sql`customers.rowid`, keys: namedCustomerRowids(customerIds), has: sql`1 = 1` });
    const sets: NamedSet[] = [];
    if (filters.tag) {
        sets.push(named(sql`SELECT ${customerTagLinks.customerId} AS customer_id FROM ${customerTagLinks}
            WHERE ${customerTagLinks.tag} = ${filters.tag}`));
    }
    if (filters.subscribed) {
        const channels = filters.subscribed === "any" ? [...MARKETING_CHANNELS] : [filters.subscribed];
        sets.push(named(sql`SELECT ${customerMarketingConsents.customerId} AS customer_id FROM ${customerMarketingConsents}
            WHERE ${inArray(customerMarketingConsents.channel, channels)} AND ${customerMarketingConsents.state} = 'subscribed'`));
    }
    return sets;
}

/** How a customers list reads its rows (`utils/list-lead.ts`): the same rows for the list and for an "all matching" bulk action. */
function planCustomerListRead(db: Database, filter: CustomerListFilter) {
    const term = filter.search?.trim();
    return planListRead(db, {
        table: sql`customers`,
        // Segments read the order facts.
        joins: sql` LEFT JOIN ${customerOrderStats} ON ${customerOrderStats.customerId} = ${customers.id}`,
        conditions: (named) => customerListConditions(filter, named),
        // PostgreSQL's planner orders the filters' own conditions itself.
        sets: getDatabaseProviderForClient(db) === "postgres" ? [] : customerFilterSets(filter.filters),
        search: term ? customerSearch(db, term) : undefined,
    });
}

/** The list's conditions but its sets and its search. `named`: a set of customers is read first. */
function customerListConditions(filter: CustomerListFilter, named: boolean): SQL[] {
    const { showTrashed = false } = filter;
    const whereConditions: SQL[] = filter.appCondition ? [filter.appCondition] : [];
    // The list indexes start with `deleted_at`: the unary `+` keeps SQLite
    // off them when the list reads a named set first.
    const deletedAt = named ? sql`+${customers.deletedAt}` : sql`${customers.deletedAt}`;
    if (showTrashed) {
        // A retired guest record (all its orders joined an account) is merged, not trashed.
        // Nearly every customer is unmerged: SQLite's `+` keeps it reading the trash by `deleted_at`
        // (PostgreSQL's compiler drops the `+`).
        const unmerged = sql`+${customers.mergedIntoCustomerId} IS NULL`;
        whereConditions.push(sql`${deletedAt} IS NOT NULL AND ${unmerged}`);
    } else {
        whereConditions.push(sql`${deletedAt} IS NULL`);
    }
    whereConditions.push(...customerListFilterSql(filter.filters));
    return whereConditions;
}

/**
 * One slice of an "all matching" bulk action (`utils/bulk-matching.ts`): the
 * next `limit` customer ids the list's filter matches after `cursor`.
 * `deletableOnly` keeps to customers with no orders (only they can be
 * deleted permanently), so the walk never stops on a blocked row.
 */
export async function listMatchingCustomerIds(
    db: Database,
    filter: CustomerListFilter,
    cursor: string | undefined,
    limit: number = BULK_MATCHING_SLICE,
    options: { deletableOnly?: boolean } = {},
): Promise<{ ids: string[]; next: string | null }> {
    const read = await planCustomerListRead(db, filter);
    const slice = (where: SQL) => and(
        where,
        matchingSliceCondition(customers.id, cursor),
        ...(options.deletableOnly ? [
            sql`NOT EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.customerId} = ${customers.id})`,
            sql`NOT EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.accountOwnerCustomerId} = ${customers.id})`,
        ] : []),
    );
    // Filters read `customer_order_stats` (segments), as the list does.
    const matching = (where: SQL, window: { limit: number; offset: number }) => db
        .select({ id: customers.id, name: customers.name, phone: customers.phone, email: customers.email })
        .from(customers)
        .leftJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
        .where(slice(where))
        .orderBy(asc(customers.id))
        .limit(window.limit)
        .offset(window.offset);
    const walked = read.walk && await walkMatches(limit, (window) => matching(read.where, window), read.walk.matches);
    const rows = walked?.rows.slice(0, limit) ?? await matching(read.walk?.where ?? read.where, { limit, offset: 0 });
    return { ids: rows.map((row) => row.id), next: nextMatchingCursor(rows, limit) };
}

/** Restores several trashed customers one by one; a merged guest record stays merged and is reported. */
export async function bulkRestoreCustomers(db: Database, ids: readonly string[], actorId: string | null = null): Promise<{ restored: string[]; blocked: string[] }> {
    const restored: string[] = [];
    const blocked: string[] = [];
    for (const id of ids) {
        try {
            await restoreCustomer(db, id, actorId);
            restored.push(id);
        } catch (error) {
            if (!(error instanceof ValidationError) && !(error instanceof NotFoundError)) throw error;
            blocked.push(id);
        }
    }
    return { restored, blocked };
}

/**
 * Order facts come from `customer_order_stats` (trigger-maintained: real
 * orders only, not `incomplete` or deleted), so the list, its sorting and
 * segment filters read one indexed row per customer instead of grouping
 * every order.
 */
export async function listCustomers(
    db: Database,
    options: {
        page?: number;
        limit?: number;
        /** Rows after this cursor (`pageInfo.endCursor`); excludes `before` and `page` beyond 1. */
        after?: string;
        /** Rows before this cursor (`pageInfo.startCursor`). */
        before?: string;
        search?: string;
        showTrashed?: boolean;
        sort?: "name" | "totalOrders" | "totalSpent" | "lastOrderAt" | "createdAt" | "updatedAt";
        order?: "asc" | "desc";
        filters?: CustomerListFilters;
        /** An app column filter (plugins/list-columns.ts): an indexed match on the app's records. */
        appCondition?: SQL;
    } = {},
) {
    const {
        page = 1,
        limit: rawLimit = 10,
        after,
        before,
        search = "",
        showTrashed = false,
        sort = "updatedAt",
        order = "desc",
    } = options;
    const limit = Math.min(Math.max(rawLimit, 1), 100);

    const listFilter: CustomerListFilter = { search, showTrashed, filters: options.filters, appCondition: options.appCondition };
    const read = await planCustomerListRead(db, listFilter);

    const { totalOrders, totalSpentMinor } = customerOrderFacts();
    // Every sort walks by keyset (sort value + id). Only `lastOrderAt` can be NULL
    // (a customer with no orders): first ascending, last descending. The name is
    // personal data: its cursors are references (they name the customer and never
    // carry the name, which must not enter a URL); the name is read back by id.
    const keysetSorts = {
        name: { column: customers.name, kind: "text", nullable: false, referenced: true },
        totalOrders: { column: totalOrders, kind: "number", nullable: false, referenced: false },
        totalSpent: { column: totalSpentMinor, kind: "number", nullable: false, referenced: false },
        lastOrderAt: { column: customerOrderStats.lastOrderAt, kind: "number", nullable: true, referenced: false },
        createdAt: { column: customers.createdAt, kind: "number", nullable: false, referenced: false },
        updatedAt: { column: customers.updatedAt, kind: "number", nullable: false, referenced: false },
    } as const satisfies Record<string, { column: SQLWrapper; kind: CursorValueKind; nullable: boolean; referenced: boolean }>;
    const sortKey = (sort in keysetSorts ? sort : "updatedAt") as keyof typeof keysetSorts;
    // Every customer has a `customer_order_stats` row (migration 0128: a
    // trigger on insert, existing customers backfilled), so an order-facts
    // sort of the live list walks the stats row's own index
    // (count/spent/last order, customer_id) and probes each customer:
    // `stats cross join customers` keeps that order on SQLite. A search, tag
    // or channel that names few customers still reads them first.
    const statsSorts = {
        totalOrders: customerOrderStats.ordersCount,
        totalSpent: customerOrderStats.totalSpentMinor,
        lastOrderAt: customerOrderStats.lastOrderAt,
    } as const;
    const statsDriven = sortKey in statsSorts && !showTrashed && !read.lead?.first;
    const keysetSpec = statsDriven
        ? { ...keysetSorts[sortKey], column: statsSorts[sortKey as keyof typeof statsSorts] }
        : keysetSorts[sortKey];
    const keysetId = statsDriven ? customerOrderStats.customerId : customers.id;
    const boundary = keysetSpec.referenced
        ? await resolveReferencedBoundary({ after, before }, { sort: sortKey, direction: order }, async (id) => {
            const [row] = await db.select({ value: sql<string>`${keysetSpec.column}` }).from(customers).where(eq(customers.id, id)).limit(1);
            return row?.value;
        })
        : undefined;
    const plan = planKeysetPage({ page, limit, after, before, boundary }, {
        sort: sortKey,
        order: { column: keysetSpec.column, id: keysetId, direction: order, nullable: keysetSpec.nullable },
        kind: keysetSpec.kind,
        referenced: keysetSpec.referenced,
    });

    // The page's ids first, from the sort index; the address, latest order
    // and spend are then read for those ids only (a 200,000-customer store).
    const pageRead = (fields: SelectedFields, where: SQL) => (statsDriven
        ? db
            .select(fields)
            .from(customerOrderStats)
            .crossJoin(customers)
            .where(and(eq(customers.id, customerOrderStats.customerId), plan.pageWhere(where)))
        : db
            .select(fields)
            .from(customers)
            .leftJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
            .where(plan.pageWhere(where)))
        .orderBy(...plan.orderBy);
    // A search too common to read whole: the page's customers are found walking the sort order.
    const walked = read.walk && await walkMatches(
        plan.offset + plan.fetchLimit,
        ({ limit: rows, offset }) => pageRead({ id: customers.id, name: customers.name, phone: customers.phone, email: customers.email }, read.where)
            .limit(rows).offset(offset) as unknown as Promise<Array<{ id: string; name: string; phone: string | null; email: string | null }>>,
        read.walk.matches,
    );
    const whereClause = walked ? read.where : read.walk?.where ?? read.where;
    const pageKeys = pageRead({ id: customers.id }, whereClause).limit(plan.fetchLimit).offset(plan.offset);

    const resultsQuery = db
        .select({
            id: customers.id,
            name: customers.name,
            email: customers.email,
            phone: customers.phone,
            defaultCountryCode: defaultAddress.countryCode,
            defaultLine1: defaultAddress.line1,
            defaultLine2: defaultAddress.line2,
            defaultDependentLocality: defaultAddress.dependentLocality,
            defaultLocality: defaultAddress.locality,
            defaultAdminArea: defaultAddress.adminArea,
            defaultPostalCode: defaultAddress.postalCode,
            defaultCity: defaultAddress.city,
            defaultZone: defaultAddress.zone,
            defaultArea: defaultAddress.area,
            defaultCityName: defaultAddress.cityName,
            defaultZoneName: defaultAddress.zoneName,
            defaultAreaName: defaultAddress.areaName,
            accountClaimedAt: sql<number | null>`CAST(${customers.accountClaimedAt} AS INTEGER)`,
            origin: customers.origin,
            latestOrderName: latestOrderNameSql().as("latest_order_name"),
            ...customerOrderFacts(),
            createdAt: sql<number>`CAST(${customers.createdAt} AS INTEGER)`,
            updatedAt: sql<number>`CAST(${customers.updatedAt} AS INTEGER)`,
            // The sort column as stored: a cursor compares what the ORDER BY compared.
            keysetValue: sql<number | string | null>`${keysetSpec.column}`.as("keyset_value"),
        })
        .from(customers)
        .leftJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
        .leftJoin(defaultAddress, and(
            eq(defaultAddress.customerId, customers.id),
            eq(defaultAddress.isDefault, true),
        ))
        .where(walked
            ? inJsonArray(customers.id, walked.rows.slice(plan.offset, plan.offset + plan.fetchLimit).map(({ id }) => id))
            : inArray(customers.id, pageKeys))
        .orderBy(...plan.orderBy);

    // The total stops at `listCountCap`; a cursor page also counts the rows
    // leading up to it for its "51-100 of 1,000+". Each list index holds every
    // live customer in one sort's order.
    // Filters that name sets have their total already; past a large one,
    // neither is counted. A segment and an order-facts sort read
    // `customer_order_stats`; nothing else a count asks does.
    const countProbe = (where: SQL, cap: number, readsStats: boolean) => {
        const probe = db.select(COUNT_PROBE_COLUMN).from(customers).$dynamic();
        return cappedCountQuery(db, (readsStats
            ? probe.leftJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
            : probe).where(where).$dynamic(), cap);
    };
    const positionWhere = !read.lead || read.lead.first ? plan.positionWhere(whereClause) : null;
    const segmented = options.filters?.segment !== undefined;
    const every = !(search?.trim() || showTrashed || options.appCondition || Object.values(options.filters ?? {}).some(Boolean));
    const totalCap = listCountCap(every);
    const positionCap = listCountCap(every && !(sortKey in statsSorts));
    const statements: unknown[] = [
        resultsQuery,
        ...(read.lead ? [] : [countProbe(whereClause, totalCap, segmented)]),
        ...(positionWhere ? [countProbe(positionWhere, positionCap, segmented || sortKey in statsSorts)] : []),
    ];
    const [fetched, ...counts] = await db.batch(statements as unknown as Parameters<Database["batch"]>[0]) as unknown as [
        { id: string; name: string; email: string | null; phone: string | null; defaultCountryCode: string | null; defaultLine1: string | null; defaultLine2: string | null; defaultDependentLocality: string | null; defaultLocality: string | null; defaultAdminArea: string | null; defaultPostalCode: string | null; defaultCity: string | null; defaultZone: string | null; defaultArea: string | null; defaultCityName: string | null; defaultZoneName: string | null; defaultAreaName: string | null; accountClaimedAt: number | null; origin: string; latestOrderName: string | null; totalOrders: number; totalSpentMinor: number; spendCurrency: string | null; lastOrderAt: number | null; createdAt: number; updatedAt: number; keysetValue: number | string | null }[],
        ...{ count: number }[][],
    ];
    const counted = counts.map(([row]) => Number(row?.count ?? 0));
    const { rows: results, pageInfo, pageStart } = plan.finish(fetched, positionWhere ? counted.at(-1) : Number.POSITIVE_INFINITY, positionCap);
    const total = listTotal(read.lead, { counted: counted[0], walked, page: { start: pageStart, rows: results.length, more: pageInfo.hasNextPage } });

    const formattedCustomers = results.map(({
        totalSpentMinor, spendCurrency, origin, keysetValue: _keysetValue,
        defaultCountryCode, defaultLine1, defaultLine2, defaultDependentLocality, defaultLocality, defaultAdminArea, defaultPostalCode,
        defaultCity, defaultZone, defaultArea, defaultCityName, defaultZoneName, defaultAreaName,
        ...c
    }) => ({
        ...c,
        /** The default address (a staff order prefills it from the customer found by phone). */
        defaultAddress: defaultCountryCode
            ? {
                countryCode: defaultCountryCode,
                line1: defaultLine1,
                line2: defaultLine2,
                dependentLocality: defaultDependentLocality,
                locality: defaultLocality,
                adminArea: defaultAdminArea,
                postalCode: defaultPostalCode,
                city: defaultCity,
                zone: defaultZone,
                area: defaultArea,
                cityName: defaultCityName,
                zoneName: defaultZoneName,
                areaName: defaultAreaName,
            }
            : null,
        kind: customerKind({ accountClaimedAt: c.accountClaimedAt, origin }),
        totalOrders: Number(c.totalOrders),
        totalSpent: paidSpendAmount({ totalSpentMinor, spendCurrency }),
        accountClaimedAt: c.accountClaimedAt ? new Date(c.accountClaimedAt * 1000).toISOString() : null,
        lastOrderAt: c.lastOrderAt ? new Date(Number(c.lastOrderAt) * 1000).toISOString() : null,
        createdAt: new Date(c.createdAt * 1000).toISOString(),
        updatedAt: new Date(c.updatedAt * 1000).toISOString(),
    }));

    return {
        customers: formattedCustomers,
        pagination: cappedPagination(total.counted, pageStart, limit, { ...total, cap: totalCap }),
        pageInfo,
    };
}

// ─────────────────────────────────────────
// Mutations
// ─────────────────────────────────────────

export async function createCustomer(
    db: Database,
    input: CreateCustomerInput,
    actorId: string | null = null,
): Promise<{ id: string }> {
    const data = input.phone ? { ...input, phone: await readTypedPhone(db, input.phone) } : input;
    if (data.phone) {
        const existing = await findActiveCustomerWithPhone(db, data.phone);
        if (existing) throw new ValidationError("Customer with this phone number already exists", { customer: existing });
    } else {
        await assertPhonelessCustomerAllowed(db, data.email);
    }
    // The first address (Shopify's new-customer form) is the default of the new address book.
    const address = data.address
        ? await resolveAddress(db, data.address, { skipValidation: data.address.skipValidation === true })
        : null;

    const customerId = "cust_" + nanoid();
    await db.batch([
        insertCustomer(db, {
            id: customerId,
            name: data.name,
            email: data.email,
            phone: storedPhone(data.phone),
            origin: "merchant",
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }),
        db.insert(customerHistory).values({
            id: "hist_" + nanoid(),
            customerId,
            name: data.name,
            email: data.email,
            phone: storedPhone(data.phone),
            changeType: "created",
            actor: historyActor(actorId),
            actorId,
            createdAt: sql`unixepoch()`,
        }),
        ...(address
            ? [db.insert(customerAddresses).values({
                id: firstCustomerAddressId(customerId),
                customerId,
                isDefault: true,
                ...customerAddressColumns(address),
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
            })]
            : []),
    ] as Parameters<Database["batch"]>[0]);

    return { id: customerId };
}

export async function getCustomerById(db: Database, id: string) {
    return db.select().from(customers).where(eq(customers.id, id)).get() ?? null;
}

/**
 * The customer row plus its paid spend, derived from its orders, its tags and
 * its marketing consent status per channel (Customers & marketing).
 */
const { retiredTotalOrders: _count, retiredLastOrderAt: _last, ...customerColumns } = getTableColumns(customers);

export async function getCustomerDetail(db: Database, id: string, relatedObjectsProjection?: SQL<string | null>) {
    const [customer, spend, latest, tags, consentRows, addresses] = await Promise.all([
        db.select({ ...customerColumns, relatedObjectsJson: relatedObjectsProjection ?? sql<string | null>`null` })
            .from(customers).where(eq(customers.id, id)).get(),
        db.select(customerOrderFacts()).from(customerOrderStats).where(eq(customerOrderStats.customerId, id)).get(),
        db.select({ name: latestOrderNameSql() }).from(customers).where(eq(customers.id, id)).get(),
        listCustomerTags(db, id),
        db.select({
            channel: customerMarketingConsents.channel,
            state: customerMarketingConsents.state,
            contact: customerMarketingConsents.contact,
            updatedAt: customerMarketingConsents.updatedAt,
        }).from(customerMarketingConsents).where(eq(customerMarketingConsents.customerId, id)),
        listCustomerAddresses(db, id),
    ]);
    if (!customer) return null;
    const mergedInto = customer.mergedIntoCustomerId
        ? await db.select({ id: customers.id, name: customers.name }).from(customers)
            .where(eq(customers.id, customer.mergedIntoCustomerId)).get() ?? null
        : null;
    return {
        ...customer,
        mergedInto,
        kind: customerKind(customer),
        latestOrderName: latest?.name ?? null,
        // How the account signs in, for the dashboard: a proven contact is locked to ordinary edits.
        signIn: {
            phoneProven: Boolean(customer.accountClaimedAt && customer.phoneVerifiedAt),
            emailProven: Boolean(customer.accountClaimedAt && customer.emailVerifiedAt),
            recovery: customer.signInRecovery && customer.signInRecoveryAt
                ? {
                    method: customer.signInRecovery,
                    expiresAt: Math.floor(new Date(customer.signInRecoveryAt).getTime() / 1000) + SIGN_IN_RECOVERY_DAYS * 86_400,
                }
                : null,
        },
        totalOrders: Number(spend?.totalOrders ?? 0),
        lastOrderAt: spend?.lastOrderAt ? new Date(Number(spend.lastOrderAt) * 1000) : null,
        totalSpent: spend ? paidSpendAmount(spend) : 0,
        tags,
        /** The address book, the default first. */
        addresses,
        /** What applies to the current address on each channel (consent covers one address). */
        marketing: MARKETING_CHANNELS.map((channel) => {
            const row = consentRows.find((candidate) => candidate.channel === channel);
            return {
                channel,
                status: marketingConsentStatus(row, marketingConsentContact(channel, customer)),
                updatedAt: row ? new Date(Number(row.updatedAt) * 1000).toISOString() : null,
            };
        }),
    };
}

export async function updateCustomer(
    db: Database,
    id: string,
    input: UpdateCustomerInput,
    actorId: string | null = null,
) {
    const existing = await getCustomerById(db, id);
    if (!existing) throw new NotFoundError("Customer not found");
    if (existing.erasedAt) throw erasedCustomerConflict();

    // The phone the customer has is kept as it is, even from a country the store no longer accepts.
    const data = input.phone && input.phone !== existing.phone ? { ...input, phone: await readTypedPhone(db, input.phone) } : input;
    if (data.phone && data.phone !== existing.phone) {
        const phoneConflict = await findActiveCustomerWithPhone(db, data.phone, id);
        if (phoneConflict) {
            throw new ValidationError("Another customer with this phone number already exists", { customer: phoneConflict });
        }
    }

    // Addresses are edited in the address book (customer addresses), not here.
    const next = {
        name: data.name ?? existing.name,
        email: data.email !== undefined ? data.email : existing.email,
        phone: data.phone ?? existing.phone,
    };
    // A customer without a phone is keyed by its email: it keeps one, unique among them.
    if (!next.phone && !existing.accountClaimedAt && normalizeContactEmail(next.email) !== normalizeContactEmail(existing.email)) {
        const email = normalizeContactEmail(next.email);
        if (!email) throw new ValidationError("A customer without a phone needs an email address.", { field: "email" });
        const taken = await db.select({ id: customers.id }).from(customers)
            .where(and(guestRecordForContact({ phone: null, email }), sql`${customers.id} != ${id}`))
            .get();
        if (taken) throw new ValidationError("A customer without a phone already uses this email address.", { field: "email" });
    }
    // The tax exemption (audit I9): its id is kept only while the buyer is exempt.
    const taxExempt = data.taxExempt ?? existing.taxExempt === true;
    const exemptionId = data.taxExemptionId !== undefined ? data.taxExemptionId?.trim() || null : existing.taxExemptionId ?? null;
    const tax = { taxExempt, taxExemptionId: taxExempt ? exemptionId : null };
    const taxUnchanged = tax.taxExempt === (existing.taxExempt === true) && tax.taxExemptionId === (existing.taxExemptionId ?? null);
    // A save that changes nothing writes nothing: no bumped timestamp, no empty "Updated" entry.
    if (taxUnchanged && (Object.keys(next) as Array<keyof typeof next>).every((key) => (next[key] ?? null) === (existing[key] ?? null))) return;

    // An ordinary edit never touches how a buyer signs in: a sign-in contact (a proven one, or
    // the live recovery contact of a reset) is refused (only a sign-in reset changes it,
    // `resetCustomerSignIn`); another contact is a plain edit that stays unproven, so it can
    // never sign anyone in until the buyer proves it. The write names the version this read:
    // a proof or reset that lands first refuses it (409 `sign_in_changed`).
    const phoneMoved = data.phone != null && storedPhone(data.phone) !== existing.phone;
    const emailMoved = data.email !== undefined && normalizeContactEmail(data.email) !== normalizeContactEmail(existing.email);
    const recoveryLive = existing.signInRecovery && existing.signInRecoveryAt
        && new Date(existing.signInRecoveryAt).getTime() + SIGN_IN_RECOVERY_DAYS * 86_400_000 > Date.now()
        ? existing.signInRecovery
        : null;
    const signsIn = (kind: "phone" | "email") => Boolean(existing.accountClaimedAt)
        && (recoveryLive === kind || Boolean(kind === "phone" ? existing.phoneVerifiedAt : existing.emailVerifiedAt));
    const signInMoved = phoneMoved && signsIn("phone") ? "phone" : emailMoved && signsIn("email") ? "email" : null;
    if (signInMoved) {
        throw new AppError(409, "contact_is_sign_in", `The customer signs in with this ${signInMoved}. Reset their sign-in to change it.`, {
            field: signInMoved,
            reason: "contact_is_sign_in",
            allowed: ["reset_sign_in"],
        });
    }
    // Only the fields the caller sent: a field another writer changed since the read keeps its value.
    const fields = {
        ...(data.name != null ? { name: data.name } : {}),
        // The doubt was about the number that goes.
        ...(phoneMoved ? { phoneUnconfirmed: false } : {}),
        ...(data.taxExempt !== undefined || data.taxExemptionId !== undefined ? tax : {}),
        // Naming a checkout guest record in the dashboard makes it the merchant's customer.
        ...(!existing.accountClaimedAt && next.name !== existing.name ? { origin: "merchant" as const } : {}),
    };
    // A contact is written only when it changes (emails as stored: trimmed, lower case): how the buyer signs in is versioned.
    const contact = {
        ...(emailMoved ? { email: normalizeContactEmail(data.email) } : {}),
        ...(phoneMoved ? { phone: storedPhone(data.phone!) } : {}),
    };
    const live = isNull(customers.erasedAt);
    // The exemption the caller read, checked in the write itself.
    const expectsTax = data.expectedTaxExempt !== undefined || data.expectedTaxExemptionId !== undefined;
    const taxAsRead = and(
        ...(data.expectedTaxExempt !== undefined ? [eq(customers.taxExempt, data.expectedTaxExempt)] : []),
        ...(data.expectedTaxExemptionId !== undefined
            ? [data.expectedTaxExemptionId?.trim() ? eq(customers.taxExemptionId, data.expectedTaxExemptionId.trim()) : isNull(customers.taxExemptionId)]
            : []),
    );
    try {
        await writeUnlessErased(db, id, [
            // An erasure committed since the read refuses the edit.
            ...customerNotErasedGuard(db, id),
            ...(expectsTax ? [buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${customers} WHERE ${customers.id} = ${id} AND ${taxAsRead})`, "CUSTOMER_TAX_MOVED")] : []),
            ...(phoneMoved || emailMoved
                ? writeSignIn(db, existing, { ...fields, ...contact }, live)
                : [writeCustomerWhere(db, and(eq(customers.id, id), live)!, { ...fields, updatedAt: sql`unixepoch()` })]),
            historyFromLiveRow(db, id, "updated", actorId, live),
        ]);
    } catch (error) {
        if (isSignInChangedError(error)) throw signInChangedConflict();
        if (isBatchGuardError(error, "CUSTOMER_TAX_MOVED")) {
            throw new AppError(409, "tax_exemption_changed", "The customer's tax exemption changed since it was read. Read the customer again and repeat the change.");
        }
        throw error;
    }
}

/**
 * Staff checked that the saved number is this customer's: from now on whoever
 * proves it gets the record (`phoneUnconfirmed`) and its orders with that number. Not for apps (the route).
 */
export async function confirmCustomerPhone(db: Database, id: string, actorId: string): Promise<void> {
    const existing = await db.select({ phone: customers.phone, unconfirmed: customers.phoneUnconfirmed }).from(customers)
        .where(and(eq(customers.id, id), isNull(customers.deletedAt))).get();
    if (!existing) throw new NotFoundError("Customer not found");
    if (!existing.unconfirmed) return;
    // The number as read: one saved since is not what staff looked at.
    const asRead = and(eq(customers.id, id), isNull(customers.erasedAt), eq(customers.phone, existing.phone))!;
    await writeUnlessErased(db, id, [
        ...customerNotErasedGuard(db, id),
        writeCustomerWhere(db, asRead, { phoneUnconfirmed: false, updatedAt: sql`unixepoch()` }),
        // The same question of its orders with that number, answered with it.
        trustOrderPhones(db, sql`SELECT "orders"."id" FROM ${orders} INNER JOIN ${customers} ON ${customers.id} = "orders"."customer_id" WHERE ${asRead} AND "orders"."customer_phone" = ${customers.phone}`),
        historyFromLiveRow(db, id, "updated", actorId, asRead),
    ]);
}

/** Who a dashboard change was made by, from its actor id: `app:<plugin id>`, `agent:<grant>:<owner>`, else a staff member's user id. */
export function historyActor(actorId: string | null): "app" | "agent" | "staff" {
    return actorId?.startsWith("app:") ? "app" : actorId?.startsWith("agent:") ? "agent" : "staff";
}

/** A change-log entry with the record's contact as the batch left it, never a value read before the batch. */
function historyFromLiveRow(
    db: Database,
    customerId: string,
    changeType: "updated" | "deleted" | "restored",
    actorId: string | null,
    condition: SQL,
) {
    return historyFromRows(db, changeType, actorId, and(eq(customers.id, customerId), condition)!);
}

/** `historyFromLiveRow` for every customer `where` matches, one entry each. */
function historyFromRows(
    db: Database,
    changeType: "updated" | "deleted" | "restored",
    actorId: string | null,
    where: SQL,
) {
    const value = (input: string | null) => sql<string | null>`${input}`;
    return db.insert(customerHistory).select(db.select({
        // The row's id keeps a many-customer insert unique on every provider.
        id: sql<string>`${`hist_${nanoid()}_`} || ${customers.id}`.as("id"),
        customerId: customers.id,
        name: customers.name,
        email: customers.email,
        phone: customers.phone,
        changeType: value(changeType).as("change_type"),
        orderId: value(null).as("order_id"),
        relatedCustomerId: value(null).as("related_customer_id"),
        verifiedContact: value(null).as("verified_contact"),
        actor: value(historyActor(actorId)).as("actor"),
        actorId: value(actorId).as("actor_id"),
        createdAt: sql<number>`unixepoch()`.as("created_at"),
    }).from(customers).where(where));
}

type GuardedRecord = { erasedAt: Date | null; deletedAt: Date | null; mergedIntoCustomerId: string | null };

/**
 * Runs a staff batch on one customer whose guard failed or passed. A failed
 * guard is read back: an erasure that committed first answers 409, a record
 * deleted since the read 404, and anything else `settle` decides (it returns
 * when the write is already done, or throws its own answer).
 */
async function writeUnlessErased(
    db: Database,
    customerId: string,
    statements: unknown[],
    settle?: (current: GuardedRecord) => void,
): Promise<void> {
    try {
        await safeBatch(db, statements as unknown as Parameters<typeof safeBatch>[1]);
    } catch (error) {
        if (!isCustomerErasedError(error)) throw error;
        const current = await db.select({
            erasedAt: customers.erasedAt,
            deletedAt: customers.deletedAt,
            mergedIntoCustomerId: customers.mergedIntoCustomerId,
        }).from(customers).where(eq(customers.id, customerId)).get();
        if (!current) throw new NotFoundError("Customer not found");
        if (current.erasedAt) throw erasedCustomerConflict();
        if (settle) return settle(current);
        throw error;
    }
}

export async function deleteCustomer(db: Database, id: string, actorId: string | null = null): Promise<void> {
    const existing = await getCustomerById(db, id);
    if (!existing) throw new NotFoundError("Customer not found");
    // Erasure already retired the record and removed its sessions.
    if (existing.erasedAt) return;

    const live = isNull(customers.erasedAt);
    await safeBatch(db, [
        // Through the sign-in writer: a sign-in decided before the delete commits no session a restore would revive.
        trashCustomers(db, and(eq(customers.id, id), live)!),
        db
            .update(customerSessions)
            .set({ revokedAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
            .where(and(eq(customerSessions.customerId, id), isNull(customerSessions.revokedAt))),
        // An erasure that committed since the read leaves no entry: its own is the last word.
        historyFromLiveRow(db, id, "deleted", actorId, live),
    ] as unknown as Parameters<typeof safeBatch>[1]);
}

/** Deletes one customer for good, as `bulkDeleteCustomers` does. */
export async function permanentlyDeleteCustomer(db: Database, id: string, actorId: string | null, env: MasterSecretEnvironment): Promise<void> {
    await bulkDeleteCustomers(db, [id], true, actorId, env);
}

/**
 * The audit entry of customers deleted for good: who, and how many `where`
 * matches. Their own change log goes with them, so this is all that is left;
 * it names no customer. Nothing matched writes nothing.
 */
function permanentDeleteRecord(db: Database, actorId: string | null, where: SQL) {
    const value = (input: string | null) => sql<string | null>`${input}`;
    const app = historyActor(actorId) === "app";
    return db.insert(agentAuditEvents).select(db.select({
        id: value(`aae_${nanoid(20)}`).as("id"),
        grantId: value(null).as("grant_id"),
        credentialId: value(null).as("credential_id"),
        ownerUserId: value(app ? null : actorId).as("owner_user_id"),
        resource: value("dashboard").as("resource"),
        pluginId: value(app ? actorId!.slice("app:".length) : null).as("plugin_id"),
        operationId: value("customers.deleted_permanently").as("operation_id"),
        risk: value("destructive").as("risk"),
        outcome: value("success").as("outcome"),
        httpStatus: sql<number | null>`${null}`.as("http_status"),
        errorClass: value(null).as("error_class"),
        durationMs: sql<number | null>`${null}`.as("duration_ms"),
        requestId: value(null).as("request_id"),
        idempotencyKeyHashPrefix: value(null).as("idempotency_key_hash_prefix"),
        resourceIdsJson: sql<string>`'[]'`.as("resource_ids_json"),
        metadataJson: sql<string>`'{"customers":' || count(*) || '}'`.as("metadata_json"),
        createdAt: sql<number>`unixepoch()`.as("created_at"),
    }).from(customers).where(where).having(sql`count(*) > 0`));
}

/** Restores a trashed customer (a merged guest record stays merged) and logs who did it. */
export async function restoreCustomer(db: Database, id: string, actorId: string | null = null): Promise<void> {
    const existing = await getCustomerById(db, id);
    if (!existing) throw new NotFoundError("Customer not found");
    if (!existing.deletedAt) return;
    if (existing.erasedAt) throw erasedCustomerConflict("This customer's data was erased, so the record can't be restored.");
    if (existing.mergedIntoCustomerId) {
        throw new ValidationError("This guest record was merged into an account and can't be restored.");
    }
    const live = isNull(customers.erasedAt);
    await writeUnlessErased(db, id, [
        // Still trashed, unmerged and not erased when the batch runs.
        ...customerNotErasedGuard(db, id, sql`${customers.deletedAt} IS NOT NULL AND ${customers.mergedIntoCustomerId} IS NULL`),
        db.update(customers).set({ deletedAt: null, updatedAt: sql`unixepoch()` }).where(and(eq(customers.id, id), live)),
        historyFromLiveRow(db, id, "restored", actorId, live),
    ], (current) => {
        // Another restore committed first: nothing left to do.
        if (!current.deletedAt) return;
        if (current.mergedIntoCustomerId) {
            throw new ValidationError("This guest record was merged into an account and can't be restored.");
        }
        throw new ConflictError("The customer changed while it was being restored. Please try again.");
    });
}

/**
 * A customer without a phone (Shopify keys such a customer by email): only
 * when the store lets digital and service orders go without a phone, with an
 * email that no other phoneless customer record uses (migration 0117).
 */
async function assertPhonelessCustomerAllowed(db: Database, email: string | null | undefined): Promise<void> {
    const normalized = normalizeContactEmail(email);
    if (!normalized) throw new ValidationError("Enter a phone number or an email address.", { field: "phone" });
    const identity = await customerAuthDocument.read(db);
    if (!identity.phoneOptionalForDigital) {
        throw new ValidationError(
            "Enter a phone number. A customer without one needs Settings → Customer accounts to let digital and service orders go without a phone.",
            { field: "phone" },
        );
    }
    const existing = await db.select({ id: customers.id, name: customers.name, phone: customers.phone, accountClaimedAt: customers.accountClaimedAt, origin: customers.origin })
        .from(customers)
        .where(guestRecordForContact({ phone: null, email: normalized }))
        .get();
    if (existing) {
        throw new ValidationError("A customer without a phone already uses this email address.", {
            field: "email",
            customer: { id: existing.id, name: existing.name, phone: existing.phone, kind: customerKind(existing) },
        });
    }
}

/** The customer a phone already belongs to, for a dashboard "uses this phone" link; an account that only typed it is not in the way. */
async function findActiveCustomerWithPhone(db: Database, phone: string, exceptId?: string) {
    const row = await findContactCustomer(db, { phone });
    return row && row.id !== exceptId ? { id: row.id, name: row.name, phone: row.phone, kind: customerKind(row) } : null;
}

/**
 * Trashes customers, or with `permanent` deletes them for good: nothing readable
 * of them stays. Their threads with the store go, their files too; an address
 * that said no to marketing is left as its digest, as an erasure leaves it (`env` holds the key; without it such a delete is refused).
 */
export async function bulkDeleteCustomers(db: Database, ids: string[], permanent = false, actorId: string | null = null, env: MasterSecretEnvironment = {}): Promise<void> {
    if (ids.length === 0) return;
    // One bound value for the whole id set: a list of 90 ids used twice would
    // bind 180 values, over D1's 100.
    const idSet = JSON.stringify(ids);
    const inSet = (column: SQLWrapper) => sql`${column} IN (SELECT CAST(value AS TEXT) FROM json_each(${idSet}))`;
    if (permanent) {
        const referencedOrder = await db
            .select({ id: orders.id })
            .from(orders)
            .where(or(inSet(orders.customerId), inSet(orders.accountOwnerCustomerId)))
            .limit(1)
            .get();
        if (referencedOrder) {
            throw new ValidationError("Customers with order history cannot be permanently deleted. Keep those customers archived.");
        }
        const records = await db.select({ phone: customers.phone, email: customers.email }).from(customers).where(inSet(customers.id)).all();
        const optOuts = await eraseOptOutContacts(db, env, await buyerContacts(db, records, inSet));
        await safeBatch(db, [
            ...optOuts,
            // In trash first: only the threads of such a customer may go.
            trashCustomers(db, and(inSet(customers.id), isNull(customers.deletedAt))!),
            ...deleteThreadsOf(db, inSet),
            // Their files on apps' pages; without an order they have no others.
            ...deleteUploadsOf(db, buyerUploads.customerId, sql`${buyerUploads.customerId} IS NOT NULL AND ${inSet(buyerUploads.customerId)}`),
            permanentDeleteRecord(db, actorId, inSet(customers.id)),
            db.delete(customerSessions).where(inSet(customerSessions.customerId)),
            db.delete(customerHistory).where(inSet(customerHistory.customerId)),
            db.delete(customers).where(inSet(customers.id)),
        ] as unknown as Parameters<typeof safeBatch>[1]);
    } else {
        // Already trashed, merged or erased records keep their own last word; logged before the write that hides who was live.
        const live = and(inSet(customers.id), isNull(customers.deletedAt), isNull(customers.erasedAt))!;
        await db.batch([
            historyFromRows(db, "deleted", actorId, live),
            trashCustomers(db, live),
            db
                .update(customerSessions)
                .set({ revokedAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
                .where(and(inSet(customerSessions.customerId), isNull(customerSessions.revokedAt))),
        ] as Parameters<Database["batch"]>[0]);
    }
}
