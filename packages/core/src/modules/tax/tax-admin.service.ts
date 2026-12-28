import {
  buildBatchGuard,
  isBatchGuardError,
  safeBatch,
  isDatabaseError,
  type Database,
  holdNamed,
  holdRows,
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
import { inJsonArray } from "../../utils/in-json-array";
import { namesLive, rethrowGoneReference, writeNaming } from "../../utils/live-refs";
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

/** Fields left out keep what is saved. */
export interface UpdateTaxSettingsInput {
    expectedVersion: number;
    enabled?: boolean;
    taxShipping?: boolean;
    defaultTaxClassId?: string | null;
    shippingTaxClassId?: string | null;
    displayLabel?: string;
    /** `system` or an app's `<plugin id>:<provider id>`. */
    providerId?: string;
}

export interface CreateTaxClassInput {
    name: string;
    description?: string | null;
    isExempt?: boolean;
}

export interface UpdateTaxClassInput extends Partial<CreateTaxClassInput> {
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

/** Commits `mutation` only if tax stays ready with it; `reads` answer in the same round trip, as the mutation left them. */
async function executeTaxConfigurationGuardedMutation<TMutation extends BatchItem<"sqlite">>(
    db: Database,
    mutation: TMutation,
    reads: readonly BatchItem<"sqlite">[] = [],
    names: readonly BatchItem<"sqlite">[] = [],
): Promise<[TMutation["_"]["result"], ...unknown[]]> {
    try {
        const [, result, , ...answers] = (await safeBatch(db, [
            ...names,
            // Readiness is asked of settings, classes, regions and rates together: two changes of them come one after the other.
            holdNamed(db, "tax"),
            mutation,
            buildTaxConfigurationReadinessGuard(db),
            ...reads,
        ] as unknown as readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]) as unknown as unknown[]).slice(names.length);
        return [result as TMutation["_"]["result"], ...answers];
    } catch (error) {
        rethrowGoneReference(error);
        if (isTaxConfigurationReadinessConflict(error)) {
            throw new ConflictError(TAX_CONFIGURATION_READINESS_MESSAGE);
        }
        throw error;
    }
}

/** Everything the taxes screen shows, in one round trip. */
export async function getTaxConfiguration(db: Database) {
    const [classes, ...detail] = await db.batch([
        db.select().from(taxClasses).where(isNull(taxClasses.deletedAt)).orderBy(asc(taxClasses.name)),
        ...taxRegionStatements(db),
    ]);
    return { settings: taxSettingsOf(detail[1]), classes, regions: toTaxRegionDetails(detail) };
}

const selectTaxSettings = (db: Database) => db.select().from(taxSettings).where(eq(taxSettings.id, "default"));

export async function getTaxSettingsDocument(db: Database) {
    return taxSettingsOf(await selectTaxSettings(db));
}

const taxSettingsOf = ([row]: ReadonlyArray<typeof taxSettings.$inferSelect>) => row ?? DEFAULT_SETTINGS;

export type TaxClassRecord = typeof taxClasses.$inferSelect;
/** A rate as every reader takes it: one number, whatever its columns. */
export type TaxRateRecord = Omit<typeof taxRates.$inferSelect, "rateBpsHundredths">;

function toTaxRateRecord({ rateBpsHundredths, ...row }: typeof taxRates.$inferSelect): TaxRateRecord {
    return { ...row, rateBps: taxRateOfColumns({ rateBps: row.rateBps, rateBpsHundredths }) };
}

/** A rate with the class it applies to, as every answer shows it. */
export type TaxRateWithClass = TaxRateRecord & { taxClass: ActiveTaxClass };

/** Rates with their classes, in the order they apply. A batch reads its rows by column name, so the class's have their own. */
function selectTaxRates(db: Database, where?: SQL) {
    return db.select({ rate: taxRates, taxClass: {
        id: sql<string>`${taxClasses.id}`.as("class_id"),
        name: sql<string>`${taxClasses.name}`.as("class_name"),
        isExempt: sql<boolean>`${taxClasses.isExempt}`.mapWith(taxClasses.isExempt).as("class_is_exempt"),
    } })
        .from(taxRates).innerJoin(taxClasses, eq(taxClasses.id, taxRates.taxClassId))
        .where(where).orderBy(asc(taxRates.priority), asc(taxRates.id));
}

const withClass = ({ rate, taxClass }: Awaited<ReturnType<typeof selectTaxRates>>[number]): TaxRateWithClass => ({ ...toTaxRateRecord(rate), taxClass });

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
export async function getTaxRate(db: Database, id: string): Promise<TaxRateWithClass> {
    const [row] = await selectTaxRates(db, eq(taxRates.id, id));
    if (!row) throw new NotFoundError("Tax rate not found.");
    return withClass(row);
}

export async function updateTaxSettings(db: Database, input: UpdateTaxSettingsInput) {
    const { enabled, taxShipping, defaultTaxClassId, shippingTaxClassId, displayLabel: label } = input;
    // A caller that sends every field needs no read of what is saved.
    const saved = [enabled, taxShipping, defaultTaxClassId, shippingTaxClassId, label].includes(undefined)
        ? await getTaxSettingsDocument(db)
        : DEFAULT_SETTINGS;
    const next = {
        enabled: enabled ?? saved.enabled,
        taxShipping: taxShipping ?? saved.taxShipping,
        defaultTaxClassId: defaultTaxClassId === undefined ? saved.defaultTaxClassId : defaultTaxClassId,
        shippingTaxClassId: shippingTaxClassId === undefined ? saved.shippingTaxClassId : shippingTaxClassId,
        displayLabel: normalizeName(label ?? saved.displayLabel, "Tax label", 80),
    };
    // Absent: the saved provider stays (the readiness guard reads it).
    const providerId = input.providerId === undefined ? undefined : normalizeTaxProviderId(input.providerId);
    const [defaultTaxClass, shippingTaxClass] = await Promise.all([
        assertActiveTaxClass(db, next.defaultTaxClassId, "Default tax class"),
        assertActiveTaxClass(db, next.shippingTaxClassId, "Shipping tax class"),
    ]);
    if (next.enabled && !next.defaultTaxClassId) {
        throw new ValidationError("Choose a default tax class before enabling tax.");
    }
    if (next.taxShipping && !next.shippingTaxClassId && !next.defaultTaxClassId) {
        throw new ValidationError("Choose a shipping or default tax class before taxing shipping.");
    }
    // An app provider calculates without local rates; the system provider needs them.
    // (An omitted provider keeps the saved one: the readiness guard below checks it.)
    if (next.enabled && defaultTaxClass && providerId === SYSTEM_TAX_PROVIDER_ID) {
        await assertClassCanCalculateTax(db, defaultTaxClass, "product");
        const effectiveShippingClass = next.taxShipping
            ? shippingTaxClass ?? defaultTaxClass
            : null;
        if (effectiveShippingClass && effectiveShippingClass.id !== defaultTaxClass.id) {
            await assertClassCanCalculateTax(db, effectiveShippingClass, "shipping");
        }
    }

    const names = namesLive(db, "tax_class", [next.defaultTaxClassId, next.shippingTaxClassId]);
    if (input.expectedVersion === 0) {
        const insert = db.insert(taxSettings).values({
            id: "default",
            ...next,
            providerId: providerId ?? SYSTEM_TAX_PROVIDER_ID,
            version: 1,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }).onConflictDoNothing().returning();
        const inserted = next.enabled
            ? (await executeTaxConfigurationGuardedMutation(db, insert, [], names))[0]
            : await writeNaming(db, names, insert);
        if (inserted[0]) return inserted[0];
        throw revisionConflict("settings");
    }

    const update = db.update(taxSettings).set({
        ...next,
        ...(providerId === undefined ? {} : { providerId }),
        version: sql`${taxSettings.version} + 1`,
        updatedAt: sql`unixepoch()`,
    }).where(and(
        eq(taxSettings.id, "default"),
        eq(taxSettings.version, input.expectedVersion),
    )).returning();
    const updated = next.enabled
        ? (await executeTaxConfigurationGuardedMutation(db, update, [], names))[0]
        : await writeNaming(db, names, update);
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
    const name = normalizeName(input.name ?? current.name, "Tax class name");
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
            ? (await executeTaxConfigurationGuardedMutation(db, update))[0]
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

export async function deleteTaxClass(db: Database, id: string, expectedVersion: number): Promise<void> {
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
    )).returning({ id: taxClasses.id });
    if (rows[0]) return;
    const existing = await db.select().from(taxClasses).where(eq(taxClasses.id, id)).get();
    if (!existing) throw new NotFoundError("Tax class not found.");
    if (existing.deletedAt) return;
    if (existing.version !== expectedVersion) throw revisionConflict("class");
    throw new ConflictError("Remove this class from settings, products, SKUs, and active rates before deleting it.");
}

async function requireTaxRegion(db: Database, id: string) {
    const region = await db.select({ id: taxRegions.id }).from(taxRegions).where(eq(taxRegions.id, id)).get();
    if (!region) throw new ValidationError("Choose a tax region.");
    return region;
}

export async function createTaxRate(db: Database, input: CreateTaxRateInput): Promise<TaxRateWithClass> {
    if ((input.taxClassId === undefined) === (input.newTaxClassName === undefined)) {
        throw new ValidationError("Choose a tax class, or name a new one.");
    }
    const newClassName = input.newTaxClassName === undefined ? null : normalizeName(input.newTaxClassName, "Tax class name");
    const taxClassId = input.taxClassId ?? `taxc_${nanoid()}`;
    if (newClassName !== null) await assertTaxClassNameFree(db, newClassName);
    const taxClass = newClassName === null
        ? (await assertActiveTaxClass(db, taxClassId, "Tax class"))!
        : { id: taxClassId, name: newClassName, isExempt: false };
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
    if (newClassName === null) return { ...toTaxRateRecord((await writeNaming(db, namesLive(db, "tax_class", [taxClassId]), insertRate))[0]!), taxClass };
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
        return { ...toTaxRateRecord(results[1][0]!), taxClass };
    } catch (error) {
        if (isTaxClassNameConstraint(error)) throw new ConflictError(TAX_CLASS_NAME_TAKEN);
        throw error;
    }
}

export async function updateTaxRate(db: Database, id: string, input: UpdateTaxRateInput): Promise<TaxRateWithClass> {
    const current = await db.select().from(taxRates).where(eq(taxRates.id, id)).get();
    if (!current) throw new NotFoundError("Tax rate not found.");
    if (current.version !== input.expectedVersion) throw revisionConflict("rate");
    const taxClassId = input.taxClassId ?? current.taxClassId;
    const taxClass = (await assertActiveTaxClass(db, taxClassId, "Tax class"))!;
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
    const names = taxClassId === current.taxClassId ? [] : namesLive(db, "tax_class", [taxClassId]);
    const rows = removesActiveCoverage
        ? (await executeTaxConfigurationGuardedMutation(db, update, [], names))[0]
        : await writeNaming(db, names, update);
    if (!rows[0]) throw revisionConflict("rate");
    return { ...toTaxRateRecord(rows[0]), taxClass };
}

/** Removes a rate (orders keep their own copy of it). */
export async function deleteTaxRate(db: Database, id: string, expectedVersion: number): Promise<void> {
    const current = await db.select().from(taxRates).where(eq(taxRates.id, id)).get();
    if (!current) throw new NotFoundError("Tax rate not found.");
    if (current.version !== expectedVersion) {
        throw revisionConflict("rate");
    }
    const remove = db.delete(taxRates)
        .where(and(eq(taxRates.id, id), eq(taxRates.version, expectedVersion)))
        .returning({ id: taxRates.id });
    const rows = current.isActive
        ? (await executeTaxConfigurationGuardedMutation(db, remove))[0]
        : await remove;
    if (!rows[0]) throw revisionConflict("rate");
}

// ── Regions ─────────────────────────────────────────────────────────────

/** Regions and, for a Bangladesh place, the place's name. */
function selectTaxRegions(db: Database, where?: SQL) {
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
        createdAt: taxRegions.createdAt,
        updatedAt: taxRegions.updatedAt,
    })
        .from(taxRegions)
        .leftJoin(places, eq(places.id, taxRegions.placeId))
        .where(where)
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

/** A region's own row. */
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

/** A region as every answer shows it: with its rates and the store's tax switches. */
export type TaxRegionDetail = TaxRegionRecord & { taxEnabled: boolean; taxShipping: boolean; rates: TaxRateWithClass[] };

/** What `toTaxRegionDetails` reads, for a batch: the regions named (default: every one), the settings and their rates. */
function taxRegionStatements(db: Database, ids?: readonly string[]) {
    return [
        selectTaxRegions(db, ids && inJsonArray(taxRegions.id, ids)),
        selectTaxSettings(db),
        selectTaxRates(db, ids && inJsonArray(taxRates.taxRegionId, ids)),
    ] satisfies BatchItem<"sqlite">[] as [ReturnType<typeof selectTaxRegions>, ReturnType<typeof selectTaxSettings>, ReturnType<typeof selectTaxRates>];
}

type TaxRegionResults = [TaxRegionRow[], Awaited<ReturnType<typeof selectTaxSettings>>, Awaited<ReturnType<typeof selectTaxRates>>];

function toTaxRegionDetails([regions, settingsRows, rateRows]: TaxRegionResults): TaxRegionDetail[] {
    const settings = taxSettingsOf(settingsRows);
    const rates = rateRows.map(withClass);
    return sortTaxRegions(regions.map(toTaxRegionRecord)).map((region) => ({
        ...region, taxEnabled: settings.enabled, taxShipping: settings.taxShipping, rates: rates.filter((rate) => rate.taxRegionId === region.id),
    }));
}

/** The regions named, with their rates (unknown ones left out). */
export async function getTaxRegionsByIds(db: Database, ids: readonly string[]): Promise<TaxRegionDetail[]> {
    return ids.length === 0 ? [] : toTaxRegionDetails(await db.batch(taxRegionStatements(db, ids)));
}

/** One region; 404 when it is unknown. */
export async function getTaxRegion(db: Database, id: string): Promise<TaxRegionDetail> {
    const [region] = await getTaxRegionsByIds(db, [id]);
    if (!region) throw new NotFoundError("Tax region not found.");
    return region;
}

/**
 * Adds a region. A country region is the registration; a sub-region needs
 * it. Bangladesh's sub-regions are its delivery locations; another
 * country's are an admin area of its address rules or a postal prefix.
 */
export async function createTaxRegion(db: Database, input: CreateTaxRegionInput): Promise<TaxRegionDetail> {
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
        const reads = taxRegionStatements(db, [id]);
        // A new country can introduce a system-provider obligation even when
        // the store-wide provider is an app. Check that post-state atomically.
        const [, ...detail] = isCountry
            ? await executeTaxConfigurationGuardedMutation(db, insert, reads)
            : await safeBatch(db, [insert, ...reads]);
        return toTaxRegionDetails(detail as unknown as TaxRegionResults)[0]!;
    } catch (error) {
        if (isDatabaseError(error, "unique")) {
            throw new ConflictError("Tax is already set up for this region.");
        }
        if (isBatchGuardError(error, "TAX_REGION_COUNTRY_REQUIRED")) throw new ValidationError("Add the country before its regions.");
        throw error;
    }
}

/** A country's tax provider (null: the store-wide one). */
export async function updateTaxRegion(db: Database, id: string, input: UpdateTaxRegionInput): Promise<TaxRegionDetail> {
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
    const [rows, ...detail] = await executeTaxConfigurationGuardedMutation(db, update, taxRegionStatements(db, [id]));
    if (!rows[0]) throw revisionConflict("region");
    return toTaxRegionDetails(detail as unknown as TaxRegionResults)[0]!;
}

/**
 * Stops collecting tax in a region: its rates go with it, and a country
 * takes its regions along. Refused while tax is on and a taxed default or
 * shipping class would be left without an active rate.
 */
export async function deleteTaxRegion(db: Database, id: string, expectedVersion: number): Promise<void> {
    const current = await db.select().from(taxRegions).where(eq(taxRegions.id, id)).get();
    if (!current) throw new NotFoundError("Tax region not found.");
    if (current.version !== expectedVersion) throw revisionConflict("region");
    const isCountry = isCountryTaxRegion({ adminArea: current.adminArea, postalPrefix: current.postalPrefix, placeId: current.placeId });
    const removeRegion = db.delete(taxRegions)
        .where(and(eq(taxRegions.id, id), eq(taxRegions.version, expectedVersion)))
        .returning({ id: taxRegions.id });
    // A country's regions go first: the database refuses a country with regions left.
    const statements: BatchItem<"sqlite">[] = [
        holdNamed(db, "tax"),
        ...holdRows(db, taxRegions, id),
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
    const removed = results[isCountry ? 4 : 3] as Array<{ id: string }> | undefined;
    if (!removed?.[0]) throw revisionConflict("region");
}
