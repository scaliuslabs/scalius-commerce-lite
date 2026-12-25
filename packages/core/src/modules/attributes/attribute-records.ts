// src/modules/attributes/attribute-records.ts
// Attributes, values and groups as whole records by id, in the trash or not
// (`deletedAt`), with the revision a write takes: what the stable app API
// answers (`AttributeResource`, `AttributeValueResource`,
// `AttributeGroupResource`). One read per call, at most 90 ids.
import { attributeGroups, attributeValues, productAttributes } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { sql } from "drizzle-orm";
import type { AttributeFacetDisplay, AttributeValueType } from "@scalius/shared/catalog-attributes";

import { jsonIdSet } from "./projection-refresh";

export interface AttributeRecord {
    id: string;
    name: string;
    slug: string;
    valueType: AttributeValueType;
    unit: string | null;
    groupId: string | null;
    sortOrder: number;
    filterable: boolean;
    keySpec: boolean;
    highlight: boolean;
    facetDisplay: AttributeFacetDisplay;
    revision: number;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
}

export interface AttributeValueRecord {
    id: string;
    attributeId: string;
    value: string;
    sortOrder: number;
    swatchHex: string | null;
    revision: number;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
}

export interface AttributeGroupRecord {
    id: string;
    name: string;
    sortOrder: number;
    revision: number;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
}

/** Records in the order of `ids`; an unknown id is left out. */
function inIdOrder<T extends { id: string }>(ids: readonly string[], rows: readonly T[]): T[] {
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => byId.get(id) ?? []);
}

/** What a read and a write of one answer. */
export const attributeColumns = {
    id: productAttributes.id,
    name: productAttributes.name,
    slug: productAttributes.slug,
    valueType: productAttributes.valueType,
    unit: productAttributes.unit,
    groupId: productAttributes.groupId,
    sortOrder: productAttributes.sortOrder,
    filterable: productAttributes.filterable,
    keySpec: productAttributes.keySpec,
    highlight: productAttributes.highlight,
    facetDisplay: productAttributes.facetDisplay,
    revision: productAttributes.revision,
    createdAt: productAttributes.createdAt,
    updatedAt: productAttributes.updatedAt,
    deletedAt: productAttributes.deletedAt,
};

export async function readAttributeRecords(db: Database, ids: readonly string[]): Promise<AttributeRecord[]> {
    if (ids.length === 0) return [];
    const rows = await db
        .select(attributeColumns)
        .from(productAttributes)
        .where(sql`${productAttributes.id} IN ${jsonIdSet([...new Set(ids)])}`)
        .all();
    return inIdOrder(ids, rows);
}

/** What a read and a write of one answer. */
export const attributeValueColumns = {
    id: attributeValues.id,
    attributeId: attributeValues.attributeId,
    value: attributeValues.value,
    sortOrder: attributeValues.sortOrder,
    swatchHex: attributeValues.swatchHex,
    revision: attributeValues.revision,
    createdAt: attributeValues.createdAt,
    updatedAt: attributeValues.updatedAt,
    deletedAt: attributeValues.deletedAt,
};

export async function readAttributeValueRecords(db: Database, ids: readonly string[]): Promise<AttributeValueRecord[]> {
    if (ids.length === 0) return [];
    const rows = await db
        .select(attributeValueColumns)
        .from(attributeValues)
        .where(sql`${attributeValues.id} IN ${jsonIdSet([...new Set(ids)])}`)
        .all();
    return inIdOrder(ids, rows);
}

/** What a read and a write of one answer. */
export const attributeGroupColumns = {
    id: attributeGroups.id,
    name: attributeGroups.name,
    sortOrder: attributeGroups.sortOrder,
    revision: attributeGroups.revision,
    createdAt: attributeGroups.createdAt,
    updatedAt: attributeGroups.updatedAt,
    deletedAt: attributeGroups.deletedAt,
};

export async function readAttributeGroupRecords(db: Database, ids: readonly string[]): Promise<AttributeGroupRecord[]> {
    if (ids.length === 0) return [];
    const rows = await db
        .select(attributeGroupColumns)
        .from(attributeGroups)
        .where(sql`${attributeGroups.id} IN ${jsonIdSet([...new Set(ids)])}`)
        .all();
    return inIdOrder(ids, rows);
}
