// src/modules/checkout/readiness.ts
// Checkout setup diagnostics and the readiness facts a caller requires.
// Delivery is a cart-specific requirement; a cartless public configuration
// must not block downloads or services on shipping setup.

import type { Database } from "@scalius/database/client";
import { deliveryZoneLocations, deliveryZoneRegions, places, shippingMethods } from "@scalius/database/schema";
import { PLACE_ADDRESS_COUNTRY } from "@scalius/shared/places";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { mergeReadiness, readiness, type ReadinessIssue } from "@scalius/shared/readiness";
import {
    CHECKOUT_READINESS_LOCATION_ISSUE,
    CHECKOUT_READINESS_SHIPPING_ISSUE,
    type CheckoutDeliveryReadiness,
    type CheckoutReadiness,
    type UndeliveredCountry,
} from "@scalius/shared/checkout-readiness";
import { deps } from "../../cache-deps";
import { namedRows } from "../../utils/named-rows";
import { type CheckoutReadinessOptions, getCustomerSignInReadiness } from "../customers";

export async function getCheckoutDeliveryReadiness(
    db: Database,
    /**
     * More scalars a caller reads in the shipping statement, which always
     * answers one row (checkout configuration's live discount codes and gift
     * cards): no D1 call of their own.
     */
    alongside: Record<string, SQL<unknown>> = {},
): Promise<CheckoutDeliveryReadiness & { alongside: Record<string, unknown> }> {
    deps.shipping();
    deps.locations();

    const shippingConditions: SQL[] = [
        eq(shippingMethods.isActive, true),
        isNull(shippingMethods.deletedAt),
    ];

    // An active thana (level 2) under an active Bangladesh city (level 1).
    const zoneConditions: SQL[] = [
        eq(places.countryCode, PLACE_ADDRESS_COUNTRY),
        eq(places.level, 2),
        eq(places.isActive, true),
        isNull(places.deletedAt),
    ];
    zoneConditions.push(sql`
        EXISTS (
            SELECT 1
            FROM places city
            WHERE city.id = ${places.parentId}
              AND city.level = 1
              AND city.is_active = 1
              AND city.deleted_at IS NULL
        )
    `);

    const [activeShippingMethodRows, activeHierarchyRows] = await Promise.all([
        // A one-row source joined with the first active method: one row whether a method exists or not.
        db
            .select({ id: shippingMethods.id, alongside })
            .from(sql`(SELECT 1 AS one) AS readiness_row`)
            .leftJoin(shippingMethods, and(...shippingConditions))
            .limit(1),
        // One row: whether a Bangladesh address can be chosen, and whether a
        // live delivery rate serves Bangladesh (only then do its places matter).
        db
            .select({
                hierarchy: sql<number>`EXISTS (SELECT 1 FROM ${places} WHERE ${and(...zoneConditions)})`,
                servesBangladesh: sql<number>`EXISTS (
                    SELECT 1 FROM ${shippingMethods} AS bd_rate
                    WHERE bd_rate.is_active = 1 AND bd_rate.deleted_at IS NULL
                      AND bd_rate.kind = 'delivery' AND bd_rate.zone_id IS NOT NULL
                      AND (
                        EXISTS (SELECT 1 FROM ${deliveryZoneRegions} AS bd_region
                          WHERE bd_region.zone_id = bd_rate.zone_id AND bd_region.country_code = ${sql.raw(`'${PLACE_ADDRESS_COUNTRY}'`)})
                        OR EXISTS (SELECT 1 FROM ${deliveryZoneLocations} AS bd_location WHERE bd_location.zone_id = bd_rate.zone_id)
                      )
                )`,
            })
            .from(sql`(SELECT 1 AS one) AS readiness_places`)
            .limit(1),
    ]);

    const hasActiveShippingMethod = activeShippingMethodRows[0]?.id != null;
    const hasActiveDeliveryHierarchy = Boolean(Number(activeHierarchyRows[0]?.hierarchy ?? 0));
    const servesBangladesh = Boolean(Number(activeHierarchyRows[0]?.servesBangladesh ?? 0));
    const issues: ReadinessIssue[] = [];
    if (!hasActiveShippingMethod) issues.push(CHECKOUT_READINESS_SHIPPING_ISSUE);
    // Bangladesh's City/Thana choice matters only where a rate delivers in
    // Bangladesh: a store selling elsewhere never needs Bangladesh's places.
    if (!hasActiveDeliveryHierarchy && servesBangladesh) issues.push(CHECKOUT_READINESS_LOCATION_ISSUE);

    const value = readiness.from(issues);
    return {
        ...value,
        hasActiveShippingMethod,
        hasActiveDeliveryHierarchy,
        alongside: activeShippingMethodRows[0]?.alongside ?? {},
    };
}

export async function getCheckoutReadiness(
    db: Database,
    options: CheckoutReadinessOptions & {
        /** Cartless public config skips delivery blockers; the admin still inspects complete setup. */
        requireDeliverySetup?: boolean;
    } = {},
): Promise<CheckoutReadiness> {
    return (await getCheckoutReadinessAlongside(db, options)).readiness;
}

/**
 * The countries the store's markets sell to that no delivery rate reaches
 * (the storefront's `physicalDeliveryOffered`), each with its market and
 * whether buyers are there already. Nothing in a store that delivers nowhere:
 * it sells what needs no delivery, or its missing rate is an issue of its own.
 * The store's own countries are left out where buyers may collect.
 */
export async function listUndeliveredCountries(db: Database): Promise<UndeliveredCountry[]> {
    const rows = await namedRows<{ countryCode: string; marketId: string; market: string; status: string }>(db.all(sql`
        SELECT country.country_code AS "countryCode", market.id AS "marketId", market.name AS "market", market.status AS "status"
        FROM market_countries AS country
        JOIN markets AS market ON market.id = country.market_id
        WHERE EXISTS (SELECT 1 FROM ${shippingMethods} AS any_rate WHERE any_rate.is_active = 1 AND any_rate.deleted_at IS NULL)
          AND NOT (market.is_backup = 1 AND EXISTS (SELECT 1 FROM ${shippingMethods} AS pickup
            WHERE pickup.is_active = 1 AND pickup.deleted_at IS NULL AND pickup.kind = 'pickup'))
          AND NOT EXISTS (
            SELECT 1 FROM ${shippingMethods} AS rate
            WHERE rate.is_active = 1 AND rate.deleted_at IS NULL AND rate.kind = 'delivery' AND rate.zone_id IS NOT NULL
              AND (EXISTS (SELECT 1 FROM ${deliveryZoneRegions} AS region WHERE region.zone_id = rate.zone_id AND region.country_code = country.country_code)
                OR (country.country_code = ${PLACE_ADDRESS_COUNTRY}
                  AND EXISTS (SELECT 1 FROM ${deliveryZoneLocations} AS place WHERE place.zone_id = rate.zone_id))))
        ORDER BY market.name, country.country_code`), ["countryCode", "marketId", "market", "status"]);
    return rows.map(({ status, ...row }) => ({ ...row, live: status === "active" }));
}

/** `getCheckoutReadiness` with more scalars read in its shipping statement (`alongside`). */
export async function getCheckoutReadinessAlongside(
    db: Database,
    options: CheckoutReadinessOptions & { requireDeliverySetup?: boolean } = {},
    alongside?: Record<string, SQL<unknown>>,
): Promise<{ readiness: CheckoutReadiness; alongside: Record<string, unknown> }> {
    const [{ alongside: read, ...delivery }, signIn] = await Promise.all([
        getCheckoutDeliveryReadiness(db, alongside),
        getCustomerSignInReadiness(db, options),
    ]);
    const value = options.requireDeliverySetup === false ? signIn : mergeReadiness(delivery, signIn);

    return {
        readiness: {
            ...value,
            hasActiveShippingMethod: delivery.hasActiveShippingMethod,
            hasActiveDeliveryHierarchy: delivery.hasActiveDeliveryHierarchy,
            customerSignInRequired: signIn.customerSignInRequired,
            hasUsableCustomerSignIn: signIn.hasUsableCustomerSignIn,
        },
        alongside: read,
    };
}
