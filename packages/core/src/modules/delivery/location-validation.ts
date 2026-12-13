import type { Database } from "@scalius/database/client";
import { deliveryZoneLocations, placeAddressFieldSql, places } from "@scalius/database/schema";
import { ValidationError } from "@scalius/core/errors";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { addressPlaceCountrySql } from "./places";
import { qualifiedColumn } from "../../utils/qualified-column";

/**
 * The city, thana or area is missing, or was removed or turned off since the
 * buyer picked it. `details.field` names the level so the storefront can clear
 * that choice and ask again at the field.
 */
export const DELIVERY_LOCATION_UNAVAILABLE_REASON = "delivery_location_unavailable";

function locationUnavailable(message: string, field: "city" | "zone" | "area"): ValidationError {
    return new ValidationError(message, { reason: DELIVERY_LOCATION_UNAVAILABLE_REASON, field });
}

export interface DeliveryLocationSelectionInput {
    city: string;
    zone: string;
    area?: string | null;
}

export interface ResolvedDeliveryLocationNames {
    cityName: string;
    zoneName: string;
    areaName: string | null;
}

export interface ActiveDeliveryLocationRow {
    id: string;
    name: string;
    type: "city" | "zone" | "area";
    parentId: string | null;
    isActive: boolean;
    deletedAt: Date | number | null;
    /** The delivery zone this location is assigned to, if any. */
    deliveryZoneId?: string | null;
    /** Carrier mappings ride in the existing place read. */
    externalIds?: string | null;
}

function isChosen(id: string | null | undefined): id is string {
    return typeof id === "string" && id.trim().length > 0;
}

function deliveryLocationIds(data: DeliveryLocationSelectionInput): string[] {
    return [data.city, data.zone, data.area].filter(isChosen);
}

export function selectActiveDeliveryLocationRowsByIds(
    db: Database,
    rawLocationIds: readonly string[],
) {
    const locationIds = [...new Set(rawLocationIds.map((id) => id.trim()).filter(Boolean))];
    // Bangladesh places only: the adapter reads a place's field from its level.
    const query = db
        .select({
            id: places.id,
            name: places.name,
            externalIds: places.externalIds,
            type: placeAddressFieldSql,
            parentId: places.parentId,
            isActive: places.isActive,
            deletedAt: places.deletedAt,
            deliveryZoneId: sql<string | null>`(SELECT ${deliveryZoneLocations.zoneId} FROM ${deliveryZoneLocations} WHERE ${deliveryZoneLocations.locationId} = ${qualifiedColumn(places.id)})`,
        })
        .from(places);

    if (locationIds.length === 0) return query.limit(0);

    return query.where(
        and(
            inArray(places.id, locationIds),
            addressPlaceCountrySql,
            eq(places.isActive, true),
            isNull(places.deletedAt),
        ),
    );
}

export function selectActiveDeliveryLocationRows(db: Database, data: DeliveryLocationSelectionInput) {
    return selectActiveDeliveryLocationRowsByIds(db, deliveryLocationIds(data));
}

export function resolveActiveDeliveryLocationNamesFromRows(
    data: DeliveryLocationSelectionInput,
    rows: ActiveDeliveryLocationRow[],
): ResolvedDeliveryLocationNames {
    const locationMap = new Map(rows.map((location) => [location.id, location]));
    // A level that was never chosen is not one that "is no longer available".
    if (!isChosen(data.city)) throw locationUnavailable("Choose a city.", "city");
    const city = locationMap.get(data.city);
    if (!city || city.type !== "city" || city.parentId !== null || city.isActive !== true || city.deletedAt != null) {
        throw locationUnavailable("Selected city is no longer available for checkout.", "city");
    }

    if (!isChosen(data.zone)) throw locationUnavailable("Choose a thana in the chosen city.", "zone");
    const zone = locationMap.get(data.zone);
    if (!zone || zone.type !== "zone" || zone.parentId !== city.id || zone.isActive !== true || zone.deletedAt != null) {
        throw locationUnavailable("Selected thana is no longer available for the chosen city.", "zone");
    }

    const area = data.area ? locationMap.get(data.area) : null;
    if (data.area && (!area || area.type !== "area" || area.parentId !== zone.id || area.isActive !== true || area.deletedAt != null)) {
        throw locationUnavailable("Selected area is no longer available for the chosen thana.", "area");
    }

    return {
        cityName: city.name,
        zoneName: zone.name,
        areaName: area?.name ?? null,
    };
}

export async function resolveActiveDeliveryLocationNames(
    db: Database,
    data: DeliveryLocationSelectionInput,
): Promise<ResolvedDeliveryLocationNames> {
    const rows = await selectActiveDeliveryLocationRows(db, data);
    return resolveActiveDeliveryLocationNamesFromRows(data, Array.isArray(rows) ? rows as ActiveDeliveryLocationRow[] : []);
}
