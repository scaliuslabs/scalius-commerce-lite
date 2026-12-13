// src/modules/attributes/revisions.ts
// Revisions of the attributes domain (migration attribute_revisions): an attribute, a value
// of its vocabulary, an attribute group and a category's own attribute set
// each advance theirs with every change (every UPDATE of the row sets
// `nextRevision`). A write that names the revision it read
// (`expectedRevision`) puts `revisionGuard` first in its batch, so a stale
// one changes nothing and answers 409 with the record's own code (each is
// sealed in APP_ERROR_CODES).
import { attributeGroups, attributeValues, categories, productAttributes } from "@scalius/database/schema";
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { eq, sql, type SQL } from "drizzle-orm";
import { AppError, NotFoundError } from "@scalius/core/errors";

import type { AttributeBatchItem } from "./projection-refresh";

/** The record kinds that carry a revision, each with its table, error code and wording. */
const KINDS = {
    attribute: {
        table: productAttributes,
        revision: productAttributes.revision,
        id: productAttributes.id,
        code: "attribute_revision_conflict",
        noun: "attribute",
    },
    attribute_value: {
        table: attributeValues,
        revision: attributeValues.revision,
        id: attributeValues.id,
        code: "attribute_value_revision_conflict",
        noun: "attribute value",
    },
    attribute_group: {
        table: attributeGroups,
        revision: attributeGroups.revision,
        id: attributeGroups.id,
        code: "attribute_group_revision_conflict",
        noun: "attribute group",
    },
    attribute_set: {
        table: categories,
        revision: categories.attributeSetRevision,
        id: categories.id,
        code: "attribute_set_revision_conflict",
        noun: "category's attribute set",
    },
} as const;

export type AttributeRevisionKind = keyof typeof KINDS;

/** The revision a write was based on is stale: 409 with the kind's code, and nothing changed. */
export class AttributeRevisionConflictError extends AppError {
    constructor(kind: AttributeRevisionKind, id: string, expectedRevision: number, currentRevision: number | null) {
        super(
            409,
            KINDS[kind].code,
            `This ${KINDS[kind].noun} changed since it was read. Read it again and retry.`,
            { id, expectedRevision, currentRevision },
        );
        this.name = "AttributeRevisionConflictError";
    }
}

/** `revision + 1`, for the SET of every write to a record of this kind. */
export function nextRevision(kind: AttributeRevisionKind): SQL {
    return sql`${KINDS[kind].revision} + 1`;
}

/**
 * A batch guard (first in the batch): the record exists at `expectedRevision`.
 * Its lifecycle state is checked by the write itself, which reports its own
 * refusal; this guard only says whether the revision is current.
 */
export function revisionGuard(
    db: Database,
    kind: AttributeRevisionKind,
    id: string,
    expectedRevision: number,
): AttributeBatchItem {
    const spec = KINDS[kind];
    return buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${spec.table} WHERE ${spec.id} = ${id} AND ${spec.revision} = ${expectedRevision}
    )`, KINDS[kind].code);
}

/** The guards a write puts first in its batch: one when it names a revision, none otherwise. */
export function revisionGuards(
    db: Database,
    kind: AttributeRevisionKind,
    id: string,
    expectedRevision: number | undefined,
): AttributeBatchItem[] {
    return expectedRevision === undefined ? [] : [revisionGuard(db, kind, id, expectedRevision)];
}

/**
 * Throws the kind's revision conflict (or not_found) when `expectedRevision`
 * is not the record's current one. Used before a write (a fast refusal) and
 * after a guard refused one.
 */
export async function assertRevisionCurrent(
    db: Database,
    kind: AttributeRevisionKind,
    id: string,
    expectedRevision: number | undefined,
): Promise<void> {
    if (expectedRevision === undefined) return;
    const spec = KINDS[kind];
    const row = await db.select({ revision: spec.revision }).from(spec.table).where(eq(spec.id, id)).get();
    if (!row) throw new NotFoundError(`The ${spec.noun} was not found`);
    if (Number(row.revision) !== expectedRevision) {
        throw new AttributeRevisionConflictError(kind, id, expectedRevision, Number(row.revision));
    }
}

/** Whether a batch was refused by the kind's revision guard. */
export function isRevisionGuardError(kind: AttributeRevisionKind, error: unknown): boolean {
    return isBatchGuardError(error, KINDS[kind].code);
}

/** After a batch refused: the kind's revision conflict when its guard raised it; otherwise the error as it is. */
export async function rethrowRevisionConflict(
    db: Database,
    kind: AttributeRevisionKind,
    id: string,
    expectedRevision: number | undefined,
    error: unknown,
): Promise<never> {
    if (expectedRevision !== undefined && isRevisionGuardError(kind, error)) {
        await assertRevisionCurrent(db, kind, id, expectedRevision);
        // Current again by the time it was read: another write came and went; still refuse.
        throw new AttributeRevisionConflictError(kind, id, expectedRevision, null);
    }
    throw error;
}
