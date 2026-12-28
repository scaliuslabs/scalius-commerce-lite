// Revision claims: a dashboard, agent or app write names each record it
// changes with the revision it read (`{ id, expectedRevision }`), and changes
// all of them or none. One definition per record kind of what that means in
// SQL, what a refusal says and which error code it carries, for every table
// with `id`, `revision` and a `deleted_at` trash.
import { holdRows, buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { AppError, ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

export interface RevisionClaim {
    id: string;
    expectedRevision: number;
}

export type RecordState = "active" | "trashed";

type RevisionedTable = SQLiteTable & { id: SQLiteColumn; revision: SQLiteColumn; deletedAt: SQLiteColumn };

/** The code a stale claim answers: `brand_revision_conflict`. */
const conflictCode = (noun: string) => `${noun}_revision_conflict`;

export class RecordRevisionConflictError extends AppError {
    constructor(noun: string, claim: RevisionClaim, currentRevision: number | null) {
        super(
            409,
            conflictCode(noun),
            `This ${noun} changed while you were editing. Reload the latest ${noun} and try again.`,
            { [`${noun}Id`]: claim.id, expectedRevision: claim.expectedRevision, currentRevision },
        );
        this.name = "RecordRevisionConflictError";
    }
}

export class RecordStateConflictError extends AppError {
    constructor(noun: string, id: string, requiredState: RecordState) {
        super(
            409,
            `${noun}_state_conflict`,
            requiredState === "active"
                ? `This ${noun} is in trash. Restore it before changing it.`
                : `This ${noun} is not in trash. Reload the list and try again.`,
            { [`${noun}Id`]: id, requiredState },
        );
        this.name = "RecordStateConflictError";
    }
}

const capitalized = (noun: string) => noun[0]!.toUpperCase() + noun.slice(1);

/** The claim operations of one record kind. `noun` names it in codes, details and messages. */
export function recordRevisions(spec: { table: RevisionedTable; noun: string; plural: string; limit: number }) {
    const { table, noun, plural, limit } = spec;

    /** The claims, trimmed and checked: at least one, at most `limit`, each record once. */
    function normalize(claims: readonly RevisionClaim[]): RevisionClaim[] {
        if (claims.length === 0) throw new ValidationError(`Select at least one ${noun}.`);
        if (claims.length > limit) throw new ValidationError(`Change at most ${limit} ${plural} at a time.`);
        const normalized = claims.map((claim) => ({ id: claim.id.trim(), expectedRevision: claim.expectedRevision }));
        if (normalized.some((claim) => !claim.id || !Number.isInteger(claim.expectedRevision) || claim.expectedRevision < 1)) {
            throw new ValidationError(`Every ${noun} change requires an ID and positive expected revision.`);
        }
        if (new Set(normalized.map((claim) => claim.id)).size !== normalized.length) {
            throw new ValidationError(`${capitalized(noun)} revision claims must use unique IDs.`);
        }
        return normalized;
    }

    /** `column` is one of the claimed ids. */
    function claimed(column: SQLiteColumn, claims: readonly RevisionClaim[]): SQL {
        return sql`${column} IN (
            SELECT CAST(json_extract(value, '$.id') AS TEXT) FROM json_each(${JSON.stringify(claims)})
        )`;
    }

    const inState = (state: RecordState): SQL => state === "active" ? sql`${table.deletedAt} IS NULL` : sql`${table.deletedAt} IS NOT NULL`;

    /** Every claim names a record at its expected revision, in `state`. */
    function current(claims: readonly RevisionClaim[], state: RecordState): SQL {
        return sql`(
            SELECT count(*)
            FROM json_each(${JSON.stringify(claims)}) AS claim
            INNER JOIN ${table}
                ON ${table.id} = CAST(json_extract(claim.value, '$.id') AS TEXT)
               AND ${table.revision} = CAST(json_extract(claim.value, '$.expectedRevision') AS INTEGER)
            WHERE ${inState(state)}
        ) = ${claims.length}`;
    }

    /**
     * Explains a claimed write that matched nothing: a missing record, a stale
     * revision or the wrong state throws. Returns when the claims are current:
     * another condition refused the write, and the caller names it.
     */
    async function assertCurrent(db: Database, claims: readonly RevisionClaim[], state: RecordState): Promise<void> {
        const rows = await db
            .select({ id: table.id, revision: table.revision, deletedAt: table.deletedAt })
            .from(table)
            .where(claimed(table.id, claims))
            .all() as Array<{ id: string; revision: number; deletedAt: unknown }>;
        const byId = new Map(rows.map((row) => [row.id, row]));
        for (const claim of claims) {
            const row = byId.get(claim.id);
            if (!row) throw new NotFoundError(`${capitalized(noun)} not found`);
            if (row.revision !== claim.expectedRevision) throw new RecordRevisionConflictError(noun, claim, row.revision);
        }
        const wrongState = rows.find((row) => (state === "active") !== (row.deletedAt === null));
        if (wrongState) throw new RecordStateConflictError(noun, wrongState.id, state);
    }

    return {
        normalize,
        claimed,
        current,
        assertCurrent,
        /** The claimed records, each at its expected revision and in `state`, or none: a whole write's WHERE. */
        all(claims: readonly RevisionClaim[], state: RecordState): SQL {
            return sql`${claimed(table.id, claims)} AND ${inState(state)} AND ${current(claims, state)}`;
        },
        /** Inside a batch, after the UPDATE of one claimed record: it changed the record. */
        landed(id: string, expectedRevision: number): SQL {
            return sql`EXISTS (SELECT 1 FROM ${table} WHERE ${table.id} = ${id} AND ${table.revision} = ${expectedRevision + 1})`;
        },
        /** `current` as the first statements of a batch, the records held: a stale claim changes nothing. */
        guard(db: Database, claims: readonly RevisionClaim[], state: RecordState): BatchItem<"sqlite">[] {
            return [...holdRows(db, table, claims.map((claim) => claim.id)), buildBatchGuard(db, current(claims, state), conflictCode(noun))];
        },
        /** After a batch failed: explains the guard's refusal; any other error returns to the caller. */
        async explainGuard(db: Database, claims: readonly RevisionClaim[], state: RecordState, error: unknown): Promise<void> {
            if (isBatchGuardError(error, conflictCode(noun))) await assertCurrent(db, claims, state);
        },
        /** The rows of a write over `all(claims, state)`: every claimed record, or the reason it changed none. */
        async assertWrote(db: Database, claims: readonly RevisionClaim[], state: RecordState, rows: readonly unknown[]): Promise<void> {
            if (rows.length === claims.length) return;
            await assertCurrent(db, claims, state);
            throw new ConflictError(`No ${plural} were changed. Reload the list and try again.`);
        },
    };
}
