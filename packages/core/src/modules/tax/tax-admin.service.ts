import {
  buildBatchGuard,
  isBatchGuardError,
  safeBatch,
  isDatabaseError,
  type Database,
} from "@scalius/database/client";
import {
    placeAddressFieldSql,
    places,
    productVariants,
    products,
    taxClasses,
    taxRates,
    taxRegions,
    taxSettings,
} from "@scalius/database/schema";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { matchAdminArea } from "@scalius/shared/address";
import { addressRulesFor } from "@scalius/shared/address-metadata";
import { DELIVERY_HIERARCHY_COUNTRY, normalizeMarketCountry } from "@scalius/shared/markets";
import { deliveryHierarchyLevel } from "@scalius/shared/places";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { isTaxRateBps, taxRateColumns, taxRateOfColumns } from "@scalius/shared/tax-rate";
import { and, asc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { containsText } from "../../utils/text-match";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import { isCountryTaxRegion, normalizeTaxPostalPrefix } from "./region-match";
import { SYSTEM_TAX_PROVIDER_ID, type TaxPlaceType } from "./types";

const DEFAULT_SETTINGS = {
    id: "default" as const,
    enabled: false,
    taxShipping: false,
    defaultTaxClassId: null,
    shippingTaxClassId: null,
    displayLabel: "Tax",
    providerId: SYSTEM_TAX_PROVIDER_ID,
    version: 0,
    createdAt: null,
    updatedAt: null,
};

/** Longest postal prefix a tax region may hold (as shipping zones). */
export const MAX_TAX_POSTAL_PREFIX_LENGTH = 10;

const TAX_CONFIGURATION_READINESS_CONFLICT = "tax_configuration_readiness_conflict";
const TAX_CONFIGURATION_READINESS_MESSAGE =
    "Tax is enabled. Keep an active rate on each taxable default or shipping class in each country using built-in tax, or mark the class exempt, before saving this change.";

export interface UpdateTaxSettingsInput {
    expectedVersion: number;
    enabled: boolean;
    taxShipping: boolean;
    defaultTaxClassId: string | null;
    shippingTaxClassId: string | null;
    displayLabel: string;
    /** `system` or an app's `<plugin id>:<provider id>`; absent keeps the saved one. */
    providerId?: string;
}

export interface CreateTaxClassInput {
    name: string;
    description?: string | null;
    isExempt?: boolean;
}

export interface UpdateTaxClassInput extends CreateTaxClassInput {
    expectedVersion: number;
}

export interface CreateTaxRateInput {
    /** The rate's tax class, or the one it starts (`newTaxClassName`): exactly one of the two. */
    taxClassId?: string;
    /** Names a tax class made in the same batch, the store's default when it has none. */
    newTaxClassName?: string;
    taxRegionId: string;
    name: string;
    rateBps: number;
    priority?: number;
    isCompound?: boolean;
    /** Applies with the broader regions' rates of its class (default: replaces them). */
    combinable?: boolean;
    isActive?: boolean;
}

export interface CreateTaxRegionInput {
    countryCode: string;
    /** An admin area of the country's address rules (not Bangladesh). */
    adminArea?: string | null;
    /** Postal codes that start with it (not Bangladesh). */
    postalPrefix?: string | null;
    /** A Bangladesh delivery location (City, Thana or Area). */
    placeId?: string | null;
    /** A country region's provider; null or absent: the store-wide one. */
    providerId?: string | null;
}

export interface UpdateTaxRegionInput {
    expectedVersion: number;
    providerId: string | null;
}

export interface UpdateTaxRateInput extends Partial<Omit<CreateTaxRateInput, "newTaxClassName">> {
    expectedVersion: number;
}

const REVISION_CONFLICT_LABEL = { settings: "Tax settings", class: "Tax class", rate: "Tax rate", region: "Tax region" } as const;

/** The revision a write named is stale: 409 `tax_<record>_revision_conflict`, and nothing changed. */
function revisionConflict(record: keyof typeof REVISION_CONFLICT_LABEL): ConflictError {
    return new ConflictError(`${REVISION_CONFLICT_LABEL[record]} changed. Reload and try again.`, undefined, `tax_${record}_revision_conflict`);
}

function normalizeName(value: string, label: string, maxLength = 120): string {
    const normalized = value.trim().replace(/\s+/g, " ");
    if (!normalized) throw new ValidationError(`${label} is required.`);
    if (normalized.length > maxLength) throw new ValidationError(`${label} is too long.`);
    return normalized;
}

function normalizeDescription(value: string | null | undefined): string | null {
    const normalized = value?.trim() || null;
    if (normalized && normalized.length > 500) throw new ValidationError("Description is too long.");
    return normalized;
}

function isTaxClassNameConstraint(error: unknown): boolean {
    return isDatabaseError(error, "unique", ["tax_classes_active_name_ci_unique"]);
}

/** A provider id as tax settings and regions store it: `system` or an app's qualified id. */
export function normalizeTaxProviderId(value: string | null | undefined, label = "Tax provider"): string {
    const id = value?.trim() ?? "";
    if (id === SYSTEM_TAX_PROVIDER_ID || isQualifiedProviderId(id)) return id;
    throw new ValidationError(`${label} is not a known tax provider.`);
}

type ActiveTaxClass = Pick<typeof taxClasses.$inferSelect, "id" | "name" | "isExempt">;

/** The active tax class `id` names (null for none); throws when it is missing or deleted. */
export async function assertActiveTaxClass(
    db: Database,
    id: string | null,
    label: string,
): Promise<ActiveTaxClass | null> {
    if (!id) return null;
    const row = await db.select({
        id: taxClasses.id,
        name: taxClasses.name,
        isExempt: taxClasses.isExempt,
    })
        .from(taxClasses)
        .where(and(eq(taxClasses.id, id), isNull(taxClasses.deletedAt)))
        .get();
    if (!row) throw new ValidationError(`${label} is not an active tax class.`);
    return row;
}

async function assertClassCanCalculateTax(
    db: Database,
    taxClass: ActiveTaxClass,
    role: "product" | "shipping",
): Promise<void> {
    if (taxClass.isExempt) return;
    const activeRate = await db.select({ id: taxRates.id })
        .from(taxRates)
        .where(and(
            eq(taxRates.taxClassId, taxClass.id),
            eq(taxRates.isActive, true),
        ))
        .get();
    if (!activeRate) {
        const scope = role === "shipping" ? "shipping class" : "default product class";
        throw new ValidationError(
            `Add an active rate to ${scope} “${taxClass.name}” before enabling tax.`,
        );
    }
}

function buildTaxConfigurationReadinessGuard(db: Database) {
    // This expression is projected as a SELECT field by buildBatchGuard().
    // Drizzle intentionally renders schema columns in a projection without
    // their table prefix, which is unsafe for these nested correlated
    // subqueries (`tax_rates.id` would otherwise shadow `tax_classes.id`).
    // These are static schema identifiers, never user-controlled SQL.
    const settings = {
        id: sql.raw('"tax_settings"."id"'),
        enabled: sql.raw('"tax_settings"."enabled"'),
        providerId: sql.raw('"tax_settings"."provider_id"'),
        taxShipping: sql.raw('"tax_settings"."tax_shipping"'),
        defaultTaxClassId: sql.raw('"tax_settings"."default_tax_class_id"'),
        shippingTaxClassId: sql.raw('"tax_settings"."shipping_tax_class_id"'),
    };
    // A country's sub-regions can provide coverage, but another country's
    // rates cannot. This is lifecycle readiness, not complete address coverage.
    const classReady = (classId: SQL, needsRates: SQL, countryCode?: SQL) => sql`
        EXISTS (
            SELECT 1 FROM tax_classes AS coverage_class
            WHERE coverage_class.id = ${classId}
              AND coverage_class.deleted_at IS NULL
              AND (
                  coverage_class.is_exempt = 1 OR NOT (${needsRates})
                  OR EXISTS (
                      SELECT 1 FROM tax_rates AS coverage_rate
                      INNER JOIN tax_regions AS coverage_region
                          ON coverage_region.id = coverage_rate.tax_region_id
                      WHERE coverage_rate.tax_class_id = coverage_class.id
                        AND coverage_rate.is_active = 1
                        ${countryCode ? sql`AND coverage_region.country_code = ${countryCode}` : sql``}
                  )
              )
        )
    `;
    const classesReady = (needsRates: SQL, countryCode?: SQL) => sql`
        ${classReady(settings.defaultTaxClassId, needsRates, countryCode)}
        AND (
            ${settings.taxShipping} = 0
            OR ${classReady(sql`COALESCE(${settings.shippingTaxClassId}, ${settings.defaultTaxClassId})`, needsRates, countryCode)}
        )
    `;
    return buildBatchGuard(db, sql`
        NOT EXISTS (
            SELECT 1 FROM ${taxSettings}
            WHERE ${settings.id} = 'default' AND ${settings.enabled} = 1
              AND (
                  NOT (${classesReady(sql`${settings.providerId} = 'system'`)})
                  OR EXISTS (
                      SELECT 1 FROM tax_regions AS coverage_country
                      WHERE coverage_country.admin_area = ''
                        AND coverage_country.postal_prefix = ''
                        AND coverage_country.place_id IS NULL
                        AND COALESCE(coverage_country.provider_id, ${settings.providerId}) = 'system'
                        AND NOT (${classesReady(sql`1 = 1`, sql`coverage_country.country_code`)})
                  )
              )
        )
    `, TAX_CONFIGURATION_READINESS_CONFLICT);
}

function isTaxConfigurationReadinessConflict(error: unknown): boolean {
    return isBatchGuardError(error, TAX_CONFIGURATION_READINESS_CONFLICT);
}

async function executeTaxConfigurationGuardedMutation<TMutation extends BatchItem<"sqlite">>(
    db: Database,
    mutation: TMutation,
): Promise<TMutation["_"]["result"]> {
    try {
        const [result] = await safeBatch(db, [
            mutation,
            buildTaxConfigurationReadinessGuard(db),
        ] as const);
        return result;
    } catch (error) {
        if (isTaxConfigurationReadinessConflict(error)) {
            throw new ConflictError(TAX_CONFIGURATION_READINESS_MESSAGE);
        }
        throw error;
    }
}

export async function getTaxConfiguration(db: Database) {
    const [settings, classes, regions, rates, jurisdictions] = await db.batch([
        db.select().from(taxSettings).where(eq(taxSettings.id, "default")),
        db.select().from(taxClasses).where(isNull(taxClasses.deletedAt)).orderBy(asc(taxClasses.name)),
        selectTaxRegions(db),
        db.select().from(taxRates).orderBy(
            asc(taxRates.taxClassId),
            asc(taxRates.priority),
            asc(taxRates.id),
        ),
        // Tax regions name Bangladesh places (City, Thana, Area).
        db.select({
            id: places.id,
            name: places.name,
            type: placeAddressFieldSql,
            parentId: places.parentId,
        }).from(places).where(and(
            eq(places.countryCode, DELIVERY_HIERARCHY_COUNTRY),
            eq(places.isActive, true),
            isNull(places.deletedAt),
        )).orderBy(asc(placeAddressFieldSql), asc(places.sortOrder), asc(places.name)),
    ]);
    return {
        settings: settings[0] ?? DEFAULT_SETTINGS,
        classes,
        regions: sortTaxRegions(regions.map(toTaxRegionRecord)),
        rates: rates.map(toTaxRateRecord),
        jurisdictions,
    };
}

export async function getTaxSettingsDocument(db: Database) {
    const row = await db.select().from(taxSettings)
        .where(eq(taxSettings.id, "default"))
        .get();
    return row ?? DEFAULT_SETTINGS;
}

export type TaxClassRecord = typeof taxClasses.$inferSelect;
/** A rate as every reader takes it: one number, whatever its columns. */
export type TaxRateRecord = Omit<typeof taxRates.$inferSelect, "rateBpsHundredths">;

export function toTaxRateRecord({ rateBpsHundredths, ...row }: typeof taxRates.$inferSelect): TaxRateRecord {
    return { ...row, rateBps: taxRateOfColumns({ rateBps: row.rateBps, rateBpsHundredths }) };
}

function rateColumnsOf(rateBps: number) {
    if (!isTaxRateBps(rateBps)) throw new ValidationError("A tax rate is 0% to 100%, with up to 4 decimals.");
    return taxRateColumns(rateBps);
}

/** Active tax classes by id, in the order asked (unknown and deleted ones left out). */
export async function getTaxClassesByIds(db: Database, ids: readonly string[]): Promise<TaxClassRecord[]> {
    if (ids.length === 0) return [];
    const rows = await db.select().from(taxClasses)
        .where(and(inArray(taxClasses.id, [...ids]), isNull(taxClasses.deletedAt)));
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => byId.get(id) ?? []);
}

/** One active tax class; 404 when it is unknown or deleted. */
export async function getTaxClass(db: Database, id: string): Promise<TaxClassRecord> {
    const [row] = await getTaxClassesByIds(db, [id]);
    if (!row) throw new NotFoundError("Tax class not found.");
    return row;
}

/** One tax rate; 404 when it is unknown. */
export async function getTaxRate(db: Database, id: string): Promise<TaxRateRecord> {
    const row = await db.select().from(taxRates).where(eq(taxRates.id, id)).get();
    if (!row) throw new NotFoundError("Tax rate not found.");
    return toTaxRateRecord(row);
}

export async function listTaxClasses(db: Database, input: {
    page: number;
    limit: number;
    search?: string;
}) {
    const search = input.search?.trim();
    const where = and(
        isNull(taxClasses.deletedAt),
        search ? or(
            containsText(taxClasses.name, search),
            containsText(taxClasses.description, search),
        ) : undefined,
    );
    const [items, totalRow] = await Promise.all([
        db.select().from(taxClasses).where(where)
            .orderBy(asc(taxClasses.name), asc(taxClasses.id))
            .limit(input.limit)
            .offset((input.page - 1) * input.limit),
        db.select({ count: sql<number>`count(*)` }).from(taxClasses).where(where).get(),
    ]);
    return { items, total: totalRow?.count ?? 0 };
}

export async function listTaxRates(db: Database, input: {
    page: number;
    limit: number;
    search?: string;
    taxClassId?: string;
    taxRegionId?: string;
}) {
    const search = input.search?.trim();
    const where = and(
        input.taxClassId ? eq(taxRates.taxClassId, input.taxClassId) : undefined,
        input.taxRegionId ? eq(taxRates.taxRegionId, input.taxRegionId) : undefined,
        search ? containsText(taxRates.name, search) : undefined,
    );
    const [items, totalRow] = await Promise.all([
        db.select().from(taxRates).where(where).orderBy(
            asc(taxRates.taxClassId),
            asc(taxRates.priority),
            asc(taxRates.id),
        ).limit(input.limit).offset((input.page - 1) * input.limit),
        db.select({ count: sql<number>`count(*)` }).from(taxRates).where(where).get(),
    ]);
    return { items: items.map(toTaxRateRecord), total: totalRow?.count ?? 0 };
}

export async function listTaxJurisdictions(db: Database, input: {
    page: number;
    limit: number;
    search?: string;
    type?: "city" | "zone" | "area";
    parentId?: string;
}) {
    const search = input.search?.trim();
    const where = and(
        eq(places.countryCode, DELIVERY_HIERARCHY_COUNTRY),
        eq(places.isActive, true),
        isNull(places.deletedAt),
        input.type ? eq(places.level, deliveryHierarchyLevel(input.type)) : undefined,
        input.parentId ? eq(places.parentId, input.parentId) : undefined,
        search ? containsText(places.name, search) : undefined,
    );
    const projection = {
        id: places.id,
        name: places.name,
        type: placeAddressFieldSql,
        parentId: places.parentId,
    };
    const [items, totalRow] = await Promise.all([
        db.select(projection).from(places).where(where).orderBy(
            asc(placeAddressFieldSql),
            asc(places.sortOrder),
            asc(places.name),
            asc(places.id),
        ).limit(input.limit).offset((input.page - 1) * input.limit),
        db.select({ count: sql<number>`count(*)` }).from(places).where(where).get(),
    ]);
    return { items, total: totalRow?.count ?? 0 };
}

export async function updateTaxSettings(db: Database, input: UpdateTaxSettingsInput) {
    const displayLabel = normalizeName(input.displayLabel, "Tax label", 80);
    // Absent: the saved provider stays (the readiness guard reads it).
    const providerId = input.providerId === undefined ? undefined : normalizeTaxProviderId(input.providerId);
    const [defaultTaxClass, shippingTaxClass] = await Promise.all([
        assertActiveTaxClass(db, input.defaultTaxClassId, "Default tax class"),
        assertActiveTaxClass(db, input.shippingTaxClassId, "Shipping tax class"),
    ]);
    if (input.enabled && !input.defaultTaxClassId) {
        throw new ValidationError("Choose a default tax class before enabling tax.");
    }
    if (input.taxShipping && !input.shippingTaxClassId && !input.defaultTaxClassId) {
        throw new ValidationError("Choose a shipping or default tax class before taxing shipping.");
    }
    // An app provider calculates without local rates; the system provider needs them.
    // (An omitted provider keeps the saved one: the readiness guard below checks it.)
    if (input.enabled && defaultTaxClass && providerId === SYSTEM_TAX_PROVIDER_ID) {
        await assertClassCanCalculateTax(db, defaultTaxClass, "product");
        const effectiveShippingClass = input.taxShipping
            ? shippingTaxClass ?? defaultTaxClass
            : null;
        if (effectiveShippingClass && effectiveShippingClass.id !== defaultTaxClass.id) {
            await assertClassCanCalculateTax(db, effectiveShippingClass, "shipping");
        }
    }

    if (input.expectedVersion === 0) {
        const insert = db.insert(taxSettings).values({
            id: "default",
            enabled: input.enabled,
            taxShipping: input.taxShipping,
            defaultTaxClassId: input.defaultTaxClassId,
            shippingTaxClassId: input.shippingTaxClassId,
            displayLabel,
            providerId: providerId ?? SYSTEM_TAX_PROVIDER_ID,
            version: 1,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }).onConflictDoNothing().returning();
        const inserted = input.enabled
            ? await executeTaxConfigurationGuardedMutation(db, insert)
            : await insert;
        if (inserted[0]) return inserted[0];
        throw revisionConflict("settings");
    }

    const update = db.update(taxSettings).set({
        enabled: input.enabled,
        taxShipping: input.taxShipping,
        defaultTaxClassId: input.defaultTaxClassId,
        shippingTaxClassId: input.shippingTaxClassId,
        displayLabel,
        ...(providerId === undefined ? {} : { providerId }),
        version: sql`${taxSettings.version} + 1`,
        updatedAt: sql`unixepoch()`,
    }).where(and(
        eq(taxSettings.id, "default"),
        eq(taxSettings.version, input.expectedVersion),
    )).returning();
    const updated = input.enabled
        ? await executeTaxConfigurationGuardedMutation(db, update)
        : await update;
    if (!updated[0]) throw revisionConflict("settings");
    return updated[0];
}

async function assertTaxClassNameFree(db: Database, name: string): Promise<void> {
    const existing = await db.select({ id: taxClasses.id }).from(taxClasses)
        .where(and(
            sql`lower(${taxClasses.name}) = lower(${name})`,
            isNull(taxClasses.deletedAt),
        )).get();
    if (existing) throw new ConflictError(TAX_CLASS_NAME_TAKEN);
}

const TAX_CLASS_NAME_TAKEN = "A tax class with this name already exists.";

export async function createTaxClass(db: Database, input: CreateTaxClassInput) {
    const name = normalizeName(input.name, "Tax class name");
    await assertTaxClassNameFree(db, name);
    try {
        const rows = await db.insert(taxClasses).values({
            id: `taxc_${nanoid()}`,
            name,
            description: normalizeDescription(input.description),
            isExempt: input.isExempt ?? false,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }).returning();
        return rows[0]!;
    } catch (error) {
        if (isTaxClassNameConstraint(error)) throw new ConflictError(TAX_CLASS_NAME_TAKEN);
        throw error;
    }
}

export async function updateTaxClass(db: Database, id: string, input: UpdateTaxClassInput) {
    const current = await db.select().from(taxClasses).where(and(
        eq(taxClasses.id, id),
        isNull(taxClasses.deletedAt),
    )).get();
    if (!current) throw new NotFoundError("Tax class not found.");
    if (current.version !== input.expectedVersion) {
        throw revisionConflict("class");
    }
    const name = normalizeName(input.name, "Tax class name");
    const conflict = await db.select({ id: taxClasses.id }).from(taxClasses)
        .where(and(
            sql`lower(${taxClasses.name}) = lower(${name})`,
            sql`${taxClasses.id} <> ${id}`,
            isNull(taxClasses.deletedAt),
        )).get();
    if (conflict) throw new ConflictError("A tax class with this name already exists.");
    const makesExemptClassTaxable = current.isExempt && input.isExempt === false;
    let rows: typeof current[];
    try {
        const update = db.update(taxClasses).set({
            name,
            description: input.description === undefined
                ? current.description
                : normalizeDescription(input.description),
            isExempt: input.isExempt ?? current.isExempt,
            version: sql`${taxClasses.version} + 1`,
            updatedAt: sql`unixepoch()`,
        }).where(and(
            eq(taxClasses.id, id),
            isNull(taxClasses.deletedAt),
            eq(taxClasses.version, input.expectedVersion),
        )).returning();
        rows = makesExemptClassTaxable
            ? await executeTaxConfigurationGuardedMutation(db, update)
            : await update;
    } catch (error) {
        if (isTaxClassNameConstraint(error)) {
            throw new ConflictError("A tax class with this name already exists.");
        }
        throw error;
    }
    if (rows[0]) return rows[0];
    throw revisionConflict("class");
}

export async function deleteTaxClass(db: Database, id: string, expectedVersion: number) {
    const rows = await db.update(taxClasses).set({
        deletedAt: sql`unixepoch()`,
        version: sql`${taxClasses.version} + 1`,
        updatedAt: sql`unixepoch()`,
    }).where(and(
        eq(taxClasses.id, id),
        isNull(taxClasses.deletedAt),
        eq(taxClasses.version, expectedVersion),
        sql`NOT EXISTS (SELECT 1 FROM ${taxRates} WHERE ${taxRates.taxClassId} = ${id})`,
        sql`NOT EXISTS (SELECT 1 FROM ${products} WHERE ${products.taxClassId} = ${id})`,
        sql`NOT EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.taxClassId} = ${id})`,
        sql`NOT EXISTS (SELECT 1 FROM ${taxSettings} WHERE ${taxSettings.defaultTaxClassId} = ${id} OR ${taxSettings.shippingTaxClassId} = ${id})`,
    )).returning();
    if (rows[0]) return rows[0];
    const existing = await db.select().from(taxClasses).where(eq(taxClasses.id, id)).get();
    if (!existing) throw new NotFoundError("Tax class not found.");
    if (existing.deletedAt) return existing;
    if (existing.version !== expectedVersion) throw revisionConflict("class");
    throw new ConflictError("Remove this class from settings, products, SKUs, and active rates before deleting it.");
}

async function requireTaxRegion(db: Database, id: string) {
    const region = await db.select({ id: taxRegions.id }).from(taxRegions).where(eq(taxRegions.id, id)).get();
    if (!region) throw new ValidationError("Choose a tax region.");
    return region;
}

export async function createTaxRate(db: Database, input: CreateTaxRateInput) {
    if ((input.taxClassId === undefined) === (input.newTaxClassName === undefined)) {
        throw new ValidationError("Choose a tax class, or name a new one.");
    }
    const newClassName = input.newTaxClassName === undefined ? null : normalizeName(input.newTaxClassName, "Tax class name");
    const taxClassId = input.taxClassId ?? `taxc_${nanoid()}`;
    if (newClassName === null) await assertActiveTaxClass(db, taxClassId, "Tax class");
    else await assertTaxClassNameFree(db, newClassName);
    await requireTaxRegion(db, input.taxRegionId);
    const insertRate = db.insert(taxRates).values({
        id: `taxr_${nanoid()}`,
        taxClassId,
        taxRegionId: input.taxRegionId,
        name: normalizeName(input.name, "Rate name"),
        ...rateColumnsOf(input.rateBps),
        priority: input.priority ?? 0,
        isCompound: input.isCompound ?? false,
        combinable: input.combinable ?? false,
        isActive: input.isActive ?? true,
        createdAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
    }).returning();
    if (newClassName === null) return toTaxRateRecord((await insertRate)[0]!);
    try {
        // The class, its rate and the store's default stand or fall together.
        const results = await safeBatch(db, [
            db.insert(taxClasses).values({ id: taxClassId, name: newClassName, createdAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` }),
            insertRate,
            db.insert(taxSettings).values({ id: "default", defaultTaxClassId: taxClassId }).onConflictDoUpdate({
                target: taxSettings.id,
                set: { defaultTaxClassId: taxClassId, version: sql`${taxSettings.version} + 1`, updatedAt: sql`unixepoch()` },
                setWhere: isNull(taxSettings.defaultTaxClassId),
            }),
        ]) as unknown as [unknown, Awaited<typeof insertRate>, unknown];
        return toTaxRateRecord(results[1][0]!);
    } catch (error) {
        if (isTaxClassNameConstraint(error)) throw new ConflictError(TAX_CLASS_NAME_TAKEN);
        throw error;
    }
}

export async function updateTaxRate(db: Database, id: string, input: UpdateTaxRateInput) {
    const current = await db.select().from(taxRates).where(eq(taxRates.id, id)).get();
    if (!current) throw new NotFoundError("Tax rate not found.");
    if (current.version !== input.expectedVersion) throw revisionConflict("rate");
    const taxClassId = input.taxClassId ?? current.taxClassId;
    await assertActiveTaxClass(db, taxClassId, "Tax class");
    const taxRegionId = input.taxRegionId ?? current.taxRegionId;
    if (taxRegionId !== current.taxRegionId) await requireTaxRegion(db, taxRegionId);
    const nextIsActive = input.isActive ?? current.isActive;
    const removesActiveCoverage = current.isActive && (
        !nextIsActive || taxClassId !== current.taxClassId || taxRegionId !== current.taxRegionId
    );
    const update = db.update(taxRates).set({
        taxClassId,
        taxRegionId,
        name: input.name === undefined ? current.name : normalizeName(input.name, "Rate name"),
        ...(input.rateBps === undefined ? {} : rateColumnsOf(input.rateBps)),
        priority: input.priority ?? current.priority,
        isCompound: input.isCompound ?? current.isCompound,
        combinable: input.combinable ?? current.combinable,
        isActive: nextIsActive,
        version: sql`${taxRates.version} + 1`,
        updatedAt: sql`unixepoch()`,
    }).where(and(eq(taxRates.id, id), eq(taxRates.version, input.expectedVersion))).returning();
    const rows = removesActiveCoverage
        ? await executeTaxConfigurationGuardedMutation(db, update)
        : await update;
    if (!rows[0]) throw revisionConflict("rate");
    return toTaxRateRecord(rows[0]);
}

/** Removes a rate (orders keep their own copy of it). */
export async function deleteTaxRate(db: Database, id: string, expectedVersion: number) {
    const current = await db.select().from(taxRates).where(eq(taxRates.id, id)).get();
    if (!current) throw new NotFoundError("Tax rate not found.");
    if (current.version !== expectedVersion) {
        throw revisionConflict("rate");
    }
    const remove = db.delete(taxRates)
        .where(and(eq(taxRates.id, id), eq(taxRates.version, expectedVersion)))
        .returning();
    const rows = current.isActive
        ? await executeTaxConfigurationGuardedMutation(db, remove)
        : await remove;
    if (rows[0]) return toTaxRateRecord(rows[0]);
    throw revisionConflict("rate");
}

// ── Regions ─────────────────────────────────────────────────────────────

/** Every region with its rate count and, for a Bangladesh place, the place's name. */
function selectTaxRegions(db: Database) {
    return db.select({
        id: taxRegions.id,
        countryCode: taxRegions.countryCode,
        adminArea: taxRegions.adminArea,
        postalPrefix: taxRegions.postalPrefix,
        placeType: taxRegions.placeType,
        placeId: taxRegions.placeId,
        placeName: places.name,
        providerId: taxRegions.providerId,
        version: taxRegions.version,
        rateCount: sql<number>`(SELECT count(*) FROM ${taxRates} WHERE ${taxRates.taxRegionId} = ${taxRegions.id})`,
        createdAt: taxRegions.createdAt,
        updatedAt: taxRegions.updatedAt,
    })
        .from(taxRegions)
        .leftJoin(places, eq(places.id, taxRegions.placeId))
        .orderBy(asc(taxRegions.countryCode), asc(taxRegions.id));
}

const KIND_ORDER = { country: 0, admin_area: 1, postal_prefix: 2, place: 3 } as const;
const PLACE_ORDER = { city: 0, zone: 1, area: 2 } as const;

/** Each country, then its admin areas, postal prefixes and places (cities, thanas, areas), by name. */
function sortTaxRegions(regions: TaxRegionRecord[]): TaxRegionRecord[] {
    const label = (region: TaxRegionRecord) => region.adminArea ?? region.postalPrefix ?? region.placeName ?? region.placeId ?? "";
    return regions.sort((left, right) =>
        left.countryCode.localeCompare(right.countryCode)
        || KIND_ORDER[left.kind] - KIND_ORDER[right.kind]
        || (left.placeType && right.placeType ? PLACE_ORDER[left.placeType] - PLACE_ORDER[right.placeType] : 0)
        || label(left).localeCompare(label(right))
        || left.id.localeCompare(right.id));
}

type TaxRegionRow = Awaited<ReturnType<typeof selectTaxRegions>>[number];

/** A region as the dashboard and agents read it. */
export interface TaxRegionRecord {
    id: string;
    countryCode: string;
    /** `country`: the registration; the others are its sub-regions. */
    kind: "country" | "admin_area" | "postal_prefix" | "place";
    adminArea: string | null;
    postalPrefix: string | null;
    placeType: TaxPlaceType | null;
    placeId: string | null;
    placeName: string | null;
    /** A country's provider; null: the store-wide one. */
    providerId: string | null;
    rateCount: number;
    version: number;
    createdAt: unknown;
    updatedAt: unknown;
}

function toTaxRegionRecord(row: TaxRegionRow): TaxRegionRecord {
    const kind = row.placeId ? "place" : row.postalPrefix ? "postal_prefix" : row.adminArea ? "admin_area" : "country";
    return {
        id: row.id,
        countryCode: row.countryCode,
        kind,
        adminArea: row.adminArea || null,
        postalPrefix: row.postalPrefix || null,
        placeType: row.placeType ?? null,
        placeId: row.placeId ?? null,
        placeName: row.placeName ?? null,
        providerId: row.providerId ?? null,
        rateCount: Number(row.rateCount ?? 0),
        version: row.version,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

/** Every region, countries first within their country; `countryCode` keeps one country's. */
export async function listTaxRegions(db: Database, input: { countryCode?: string } = {}): Promise<TaxRegionRecord[]> {
    const country = input.countryCode ? normalizeMarketCountry(input.countryCode) : null;
    const rows = await selectTaxRegions(db);
    return sortTaxRegions(rows.map(toTaxRegionRecord)).filter((region) => !country || region.countryCode === country);
}

/** A region with its rates and, for a country, its sub-regions and theirs. */
export async function getTaxRegion(db: Database, id: string) {
    const [regionRows, rates] = await db.batch([
        selectTaxRegions(db),
        db.select().from(taxRates).orderBy(asc(taxRates.priority), asc(taxRates.id)),
    ]);
    const regions = sortTaxRegions(regionRows.map(toTaxRegionRecord));
    const region = regions.find((candidate) => candidate.id === id);
    if (!region) throw new NotFoundError("Tax region not found.");
    const subRegions = region.kind === "country"
        ? regions.filter((candidate) => candidate.countryCode === region.countryCode && candidate.kind !== "country")
        : [];
    const ids = new Set([region.id, ...subRegions.map((candidate) => candidate.id)]);
    return { region, subRegions, rates: rates.filter((rate) => ids.has(rate.taxRegionId)).map(toTaxRateRecord) };
}

async function readTaxRegion(db: Database, id: string): Promise<TaxRegionRecord> {
    const region = (await listTaxRegions(db)).find((candidate) => candidate.id === id);
    if (!region) throw new NotFoundError("Tax region not found.");
    return region;
}

/**
 * Adds a region. A country region is the registration; a sub-region needs
 * it. Bangladesh's sub-regions are its delivery locations; another
 * country's are an admin area of its address rules or a postal prefix.
 */
export async function createTaxRegion(db: Database, input: CreateTaxRegionInput): Promise<TaxRegionRecord> {
    const countryCode = normalizeMarketCountry(input.countryCode);
    const rules = countryCode ? addressRulesFor(countryCode) : null;
    if (!countryCode || !rules) throw new ValidationError("Choose a country from the list.");
    const adminAreaText = input.adminArea?.trim() || "";
    const postalText = input.postalPrefix?.trim() || "";
    const placeId = input.placeId?.trim() || "";
    if ([adminAreaText, postalText, placeId].filter(Boolean).length > 1) {
        throw new ValidationError("Choose one region, postal code prefix or place.");
    }
    if (countryCode === DELIVERY_HIERARCHY_COUNTRY && (adminAreaText || postalText)) {
        throw new ValidationError("Choose Bangladesh cities, thanas or areas.");
    }
    if (countryCode !== DELIVERY_HIERARCHY_COUNTRY && placeId) {
        throw new ValidationError("Only Bangladesh regions are cities, thanas or areas.");
    }
    let adminArea = "";
    if (adminAreaText) {
        const match = matchAdminArea(rules, adminAreaText);
        if (!match) throw new ValidationError("Choose a region from the list.");
        adminArea = match.code;
    }
    const postalPrefix = normalizeTaxPostalPrefix(postalText);
    if (postalText && (!postalPrefix || postalPrefix.length > MAX_TAX_POSTAL_PREFIX_LENGTH)) {
        throw new ValidationError(`Enter 1 to ${MAX_TAX_POSTAL_PREFIX_LENGTH} letters or digits.`);
    }
    let placeType: TaxPlaceType | null = null;
    if (placeId) {
        const place = await db.select({ type: placeAddressFieldSql }).from(places).where(and(
            eq(places.id, placeId),
            eq(places.countryCode, DELIVERY_HIERARCHY_COUNTRY),
            eq(places.isActive, true),
            isNull(places.deletedAt),
        )).get();
        if (!place) throw new ValidationError("Choose an active city, thana or area from the delivery locations.");
        placeType = place.type as TaxPlaceType;
    }
    const isCountry = !adminArea && !postalPrefix && !placeId;
    const providerId = input.providerId == null ? null : normalizeTaxProviderId(input.providerId);
    if (providerId !== null && !isCountry) {
        throw new ValidationError("Only a country chooses its tax provider; its regions use it.");
    }
    if (!isCountry) {
        const country = await db.select({ id: taxRegions.id }).from(taxRegions).where(and(
            eq(taxRegions.countryCode, countryCode),
            eq(taxRegions.adminArea, ""),
            eq(taxRegions.postalPrefix, ""),
            isNull(taxRegions.placeId),
        )).get();
        if (!country) throw new ValidationError("Add the country before its regions.");
    }
    const id = `txreg_${nanoid()}`;
    try {
        const insert = db.insert(taxRegions).values({
            id,
            countryCode,
            adminArea,
            postalPrefix,
            placeType,
            placeId: placeId || null,
            providerId,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        });
        // A new country can introduce a system-provider obligation even when
        // the store-wide provider is an app. Check that post-state atomically.
        if (isCountry) await executeTaxConfigurationGuardedMutation(db, insert);
        else await insert;
    } catch (error) {
        if (isDatabaseError(error, "unique")) {
            throw new ConflictError("Tax is already set up for this region.");
        }
        if (isBatchGuardError(error, "TAX_REGION_COUNTRY_REQUIRED")) throw new ValidationError("Add the country before its regions.");
        throw error;
    }
    return readTaxRegion(db, id);
}

/** A country's tax provider (null: the store-wide one). */
export async function updateTaxRegion(db: Database, id: string, input: UpdateTaxRegionInput): Promise<TaxRegionRecord> {
    const current = await db.select().from(taxRegions).where(eq(taxRegions.id, id)).get();
    if (!current) throw new NotFoundError("Tax region not found.");
    const providerId = input.providerId === null ? null : normalizeTaxProviderId(input.providerId);
    if (providerId !== null && !isCountryTaxRegion({ adminArea: current.adminArea, postalPrefix: current.postalPrefix, placeId: current.placeId })) {
        throw new ValidationError("Only a country chooses its tax provider; its regions use it.");
    }
    const update = db.update(taxRegions).set({
        providerId,
        version: sql`${taxRegions.version} + 1`,
        updatedAt: sql`unixepoch()`,
    }).where(and(eq(taxRegions.id, id), eq(taxRegions.version, input.expectedVersion))).returning({ id: taxRegions.id });
    const rows = await executeTaxConfigurationGuardedMutation(db, update);
    if (!rows[0]) throw revisionConflict("region");
    return readTaxRegion(db, id);
}

/**
 * Stops collecting tax in a region: its rates go with it, and a country
 * takes its regions along. Refused while tax is on and a taxed default or
 * shipping class would be left without an active rate.
 */
export async function deleteTaxRegion(db: Database, id: string, expectedVersion: number) {
    const current = await db.select().from(taxRegions).where(eq(taxRegions.id, id)).get();
    if (!current) throw new NotFoundError("Tax region not found.");
    if (current.version !== expectedVersion) throw revisionConflict("region");
    const isCountry = isCountryTaxRegion({ adminArea: current.adminArea, postalPrefix: current.postalPrefix, placeId: current.placeId });
    const removeRegion = db.delete(taxRegions)
        .where(and(eq(taxRegions.id, id), eq(taxRegions.version, expectedVersion)))
        .returning({ id: taxRegions.id });
    // A country's regions go first: the database refuses a country with regions left.
    const statements: BatchItem<"sqlite">[] = [
        buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${taxRegions}
            WHERE ${taxRegions.id} = ${id} AND ${taxRegions.version} = ${expectedVersion}
        )`, "tax_region_version_conflict"),
        ...(isCountry ? [db.delete(taxRegions).where(and(
            eq(taxRegions.countryCode, current.countryCode),
            or(ne(taxRegions.adminArea, ""), ne(taxRegions.postalPrefix, ""), sql`${taxRegions.placeId} IS NOT NULL`),
        ))] : []),
        removeRegion,
        buildTaxConfigurationReadinessGuard(db),
    ];
    let results: unknown[];
    try {
        results = [...await safeBatch(db, statements as unknown as readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]])];
    } catch (error) {
        if (isBatchGuardError(error, "tax_region_version_conflict")) {
            throw revisionConflict("region");
        }
        if (isTaxConfigurationReadinessConflict(error)) {
            throw new ConflictError(TAX_CONFIGURATION_READINESS_MESSAGE);
        }
        throw error;
    }
    const removed = results[isCountry ? 2 : 1] as Array<{ id: string }> | undefined;
    if (!removed?.[0]) throw revisionConflict("region");
    return { id, countryCode: current.countryCode };
}
