// An app's files (`ctx.files`, @scalius/shared/plugins/uploads): those it makes
// (schema/app-files.ts) and those staff gave its admin forms or a person one of
// its pages (the uploads store, targets `admin` and `page`), read and handed out
// one way. Only their app reads them: another app's id, a buyer's answer at
// checkout, an ended or a deleted file are the same `files_not_found`. Logs
// carry ids only.
//
// Deleting a file ends it now and leaves its bytes to the sweep a little
// later, so a feed swapped while a reader is in the middle of it is still read
// to its end.
import type { Database } from "@scalius/database/client";
import { appFiles, buyerUploads } from "@scalius/database/schema";
import { sha256Hex } from "@scalius/shared/hash";
import { storeLimits } from "@scalius/shared/capacity";
import {
  pluginUploadReadBounds,
  pluginUploadSlice,
  type PluginFile,
  type PluginFileSlice,
  type PluginFileType,
} from "@scalius/shared/plugins/uploads";
import { PLUGIN_FILE_LIMITS, isTextFile, pluginFileTypeProblem, type CheckedPluginFile } from "@scalius/shared/plugins/app-files";
import { PLUGIN_FILE_ID_PATTERN, PLUGIN_FILE_ID_RULE } from "@scalius/shared/plugins/ids";
import { and, asc, count, eq, gt, inArray, isNotNull, lt, sql, sum } from "drizzle-orm";
import { AppError } from "../../errors";
import { deleteUploads, newBuyerUploadId } from "../buyer-uploads";

/** A refusal of `ctx.files`: the bridge hands `fileCode` to the app as its sealed error code. */
export class AppFileError extends AppError {
    readonly fileCode: "files_invalid" | "files_not_found";

    constructor(code: "files_invalid" | "files_not_found", message: string) {
        super(code === "files_not_found" ? 404 : 422, code, message);
        this.name = "AppFileError";
        this.fileCode = code;
    }
}

/** The job step a run is of, and when the run began (ms): what tells a step run again from the next one. */
export interface AppFileStep {
    step: string;
    startedAt: number;
}

interface Piece {
    key: string;
    bytes: number;
}

/** A file as its app, its staff or its route may read it. */
export interface OwnAppFile extends PluginFile {
    /** Changes with its content. */
    etag: string;
    pieces: Piece[];
}

/** Bytes stay this long after a file ended, for whoever is still reading them. */
const READING_SECONDS = 15 * 60;
/** What a fetched file is stored in pieces of. */
const FETCHED_PIECE_BYTES = 5 * 1024 * 1024;
/** Tries of an append that another one overtook. */
const APPEND_TRIES = 5;

const PREFIX = "private/app-files/";
const prefixOf = (appId: string, id: string) => `${PREFIX}${appId}/${id}/`;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const invalid = (message: string): never => {
    throw new AppFileError("files_invalid", message);
};
const notFound = (): never => {
    throw new AppFileError("files_not_found", "The file was not found: it was deleted, it ended, or it is not this app's.");
};
const mebibytes = (bytes: number) => `${Math.floor(bytes / 1024 ** 2)} MiB`;

function requireFileId(value: unknown): string {
    return typeof value === "string" && PLUGIN_FILE_ID_PATTERN.test(value) ? value : invalid(PLUGIN_FILE_ID_RULE);
}

const newFileId = () => `fil_${newBuyerUploadId().slice(4)}`;
const newPieceKey = () => newBuyerUploadId().slice(4, 16);
type StoredPiece = [key: string, bytes: number];
const storedPieces = (row: { piecesJson: string }) => JSON.parse(row.piecesJson) as StoredPiece[];
const bytesOf = (pieces: readonly StoredPiece[]) => pieces.reduce((total, [, bytes]) => total + bytes, 0);

type AppFileRow = typeof appFiles.$inferSelect;

/** The app's own finished file that has not ended. */
const liveRow = (db: Database, appId: string, id: string, now: number) => db.select().from(appFiles)
    .where(and(eq(appFiles.id, id), eq(appFiles.pluginId, appId), gt(appFiles.expiresAt, now), gt(appFiles.revision, 0))).get();

function viewOf(row: AppFileRow): PluginFile {
    return {
        id: row.id, name: row.name, mediaType: row.mediaType as PluginFileType, sizeBytes: row.sizeBytes, route: null, givenBy: null,
        createdAt: iso(row.createdAt), expiresAt: iso(row.expiresAt),
    };
}

/** A file somebody gave the app itself: staff its admin form, a person its page. A buyer's answer at checkout is read with its order. */
const givenTo = (appId: string, id: string) => and(eq(buyerUploads.id, id), eq(buyerUploads.appId, appId), inArray(buyerUploads.target, ["admin", "page"]), isNotNull(buyerUploads.storedAt))!;

/** One of the app's files with where its bytes are, or null. */
export async function findAppFile(db: Database, appId: string, idInput: unknown, now = nowSeconds()): Promise<OwnAppFile | null> {
    const id = requireFileId(idInput);
    if (id.startsWith("fil_")) {
        const row = await liveRow(db, appId, id, now);
        if (!row) return null;
        const pieces = storedPieces(row).map(([key, bytes]) => ({ key: prefixOf(appId, id) + key, bytes }));
        return { ...viewOf(row), pieces, etag: `"${(await sha256Hex(`${id}:${row.revision}`)).slice(0, 32)}"` };
    }
    const row = await db.select().from(buyerUploads).where(and(givenTo(appId, id), gt(buyerUploads.expiresAt, now))).get();
    if (!row) return null;
    return {
        id, name: row.filename, mediaType: row.mediaType as PluginFileType, sizeBytes: row.sizeBytes, route: row.fieldKey.slice(appId.length + 1),
        createdAt: iso(row.createdAt), expiresAt: iso(row.expiresAt),
        givenBy: row.target === "page" ? { customerId: row.customerId, orderId: row.orderId } : null,
        pieces: [{ key: row.r2Key, bytes: row.sizeBytes }], etag: `"${row.sha256.slice(0, 32)}"`,
    };
}

/** `ctx.files.get`. */
export async function getAppFile(db: Database, appId: string, id: unknown): Promise<PluginFile | null> {
    const file = await findAppFile(db, appId, id);
    if (!file) return null;
    const { pieces: _pieces, etag: _etag, ...view } = file;
    return view;
}

/** Stores what `source` gives in pieces of at most 5 MiB, held to `room` while it is read. */
async function storePieces(bucket: R2Bucket, prefix: string, mediaType: PluginFileType, source: AsyncIterable<Uint8Array>, room: number): Promise<StoredPiece[]> {
    const pieces: StoredPiece[] = [];
    let held: Uint8Array[] = [];
    let holding = 0;
    let total = 0;
    const store = async () => {
        const body = new Uint8Array(holding);
        let at = 0;
        for (const chunk of held) {
            body.set(chunk, at);
            at += chunk.byteLength;
        }
        if (pieces.length === 0) {
            const problem = pluginFileTypeProblem(mediaType, body);
            if (problem) invalid(problem);
        }
        const key = newPieceKey();
        await bucket.put(prefix + key, body);
        pieces.push([key, holding]);
        held = [];
        holding = 0;
    };
    for await (const chunk of source) {
        total += chunk.byteLength;
        if (total > room) invalid(`The file is larger than the ${mebibytes(room)} an app's file may be on this store.`);
        held.push(chunk);
        holding += chunk.byteLength;
        if (holding >= FETCHED_PIECE_BYTES) await store();
    }
    if (holding > 0) await store();
    return pieces.length > 0 ? pieces : invalid("The file is empty.");
}

async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
    yield bytes;
}

/**
 * `ctx.files.create`: the row first, then the bytes, then the row names them.
 * One that stops halfway is never read and goes with the sweep.
 */
export async function createAppFile(
    db: Database,
    bucket: R2Bucket,
    appId: string,
    file: Pick<CheckedPluginFile, "name" | "mediaType" | "ttlSeconds">,
    source: Uint8Array | AsyncIterable<Uint8Array>,
): Promise<PluginFile> {
    const now = nowSeconds();
    const limits = storeLimits().plugins;
    const kept = await db.select({ files: count(), bytes: sum(appFiles.sizeBytes) }).from(appFiles)
        .where(and(eq(appFiles.pluginId, appId), gt(appFiles.expiresAt, now))).get();
    const room = limits.filesBytes - Number(kept?.bytes ?? 0);
    if ((kept?.files ?? 0) >= PLUGIN_FILE_LIMITS.files || room <= 0) {
        invalid(`The app keeps ${kept!.files} files of ${mebibytes(Number(kept!.bytes ?? 0))}, the most it may: delete old ones with ctx.files.delete, or give them a shorter ttlSeconds.`);
    }
    const id = newFileId();
    const row = { id, pluginId: appId, name: file.name, mediaType: file.mediaType, createdAt: now, expiresAt: now + file.ttlSeconds };
    await db.insert(appFiles).values(row);
    try {
        const pieces = await storePieces(bucket, prefixOf(appId, id), file.mediaType, source instanceof Uint8Array ? once(source) : source, Math.min(room, limits.fileBytes));
        const [made] = await db.update(appFiles).set({ piecesJson: JSON.stringify(pieces), sizeBytes: bytesOf(pieces), revision: 1 })
            .where(and(eq(appFiles.id, id), eq(appFiles.revision, 0), gt(appFiles.expiresAt, nowSeconds()))).returning();
        return viewOf(made ?? notFound());
    } catch (error) {
        await endFiles(db, eq(appFiles.id, id)).catch(() => undefined);
        throw error;
    }
}

/** Whether a later run of the same job has written since this one began: a step after its own, or its own step run again. */
function olderRun(run: AppFileStep, last: AppFileStep): boolean {
    const [[job, step], [lastJob, lastStep]] = [run, last].map(({ step: at }) => [at.slice(0, at.lastIndexOf(":")), Number(at.slice(at.lastIndexOf(":") + 1))] as const) as [readonly [string, number], readonly [string, number]];
    return job === lastJob && (lastStep > step || (lastStep === step && last.startedAt > run.startedAt));
}

/**
 * `ctx.files.append`: one more piece, under the revision read. A job step that
 * runs again (its run was cut off before the step counted) first drops the
 * pieces its earlier run left, so nothing stands in the file twice; an
 * earlier run still going finds the later one, or a later step, and stops.
 */
export async function appendAppFile(db: Database, bucket: R2Bucket, appId: string, idInput: unknown, bytes: Uint8Array, run: AppFileStep | null): Promise<PluginFile> {
    const id = requireFileId(idInput);
    if (!id.startsWith("fil_")) invalid("A file somebody gave is theirs as they gave it: make a new one with ctx.files.create.");
    const key = newPieceKey();
    const limit = storeLimits().plugins.fileBytes;
    let stored = false;
    try {
        for (let attempt = 0; attempt < APPEND_TRIES; attempt += 1) {
            const row = await liveRow(db, appId, id, nowSeconds()) ?? notFound();
            const all = storedPieces(row);
            const again = run !== null && row.step === run.step;
            if (run !== null && row.step !== null && olderRun(run, { step: row.step, startedAt: row.stepStartedAt! })) invalid("This run was given up, and a later run of the job writes the file.");
            const before = again && row.stepStartedAt !== run.startedAt ? all.slice(0, row.stepPieces!) : all;
            const size = bytesOf(before) + bytes.byteLength;
            if (size > limit) invalid(`The file would be larger than the ${mebibytes(limit)} an app's file may be on this store: start another one.`);
            if (before.length >= PLUGIN_FILE_LIMITS.pieces) invalid(`A file is added to ${PLUGIN_FILE_LIMITS.pieces} times at most: append larger pieces, up to 1 MiB each.`);
            if (!stored) await bucket.put(prefixOf(appId, id) + key, bytes);
            stored = true;
            const [written] = await db.update(appFiles).set({
                piecesJson: JSON.stringify([...before, [key, bytes.byteLength]]),
                sizeBytes: size,
                revision: row.revision + 1,
                step: run?.step ?? null,
                stepStartedAt: run?.startedAt ?? null,
                stepPieces: run === null ? null : again ? row.stepPieces : all.length,
            }).where(and(eq(appFiles.id, id), eq(appFiles.revision, row.revision), gt(appFiles.expiresAt, nowSeconds()))).returning();
            // The pieces dropped stay in the file's folder until it ends: someone may be reading them.
            if (written) return viewOf(written);
        }
        return invalid("Other runs write to this file: let one job write a file, a piece each step.");
    } catch (error) {
        // Only a refused piece goes at once: a write whose answer was lost may have named it. The sweep takes the rest.
        if (stored && error instanceof AppFileError) await bucket.delete(prefixOf(appId, id) + key).catch(() => undefined);
        throw error;
    }
}

/** `ctx.files.read`: one slice of a file of text, from the pieces it lies in. */
export async function readAppFileSlice(db: Database, bucket: R2Bucket | undefined, appId: string, id: unknown, options: unknown): Promise<PluginFileSlice> {
    requireFileId(id);
    const bounds = pluginUploadReadBounds(options);
    if (!bounds.ok) return invalid(bounds.message);
    const file = await findAppFile(db, appId, id) ?? notFound();
    if (!isTextFile(file.mediaType)) invalid(`read answers text, and this is ${file.mediaType}: hand it out by its id (ui.to.file, a route's { file }).`);
    if (bounds.offset > file.sizeBytes) invalid(`offset is at most the file's ${file.sizeBytes} bytes.`);
    const window = new Uint8Array(Math.min(bounds.length, file.sizeBytes - bounds.offset));
    let start = 0;
    for (const piece of file.pieces) {
        const from = Math.max(bounds.offset, start);
        const to = Math.min(bounds.offset + window.byteLength, start + piece.bytes);
        if (from < to) {
            const object = await bucket?.get(piece.key, { range: { offset: from - start, length: to - from } }) ?? notFound();
            window.set(new Uint8Array(await object.arrayBuffer()).subarray(0, to - from), from - bounds.offset);
        }
        start += piece.bytes;
    }
    return pluginUploadSlice(window, bounds.offset, file.sizeBytes)
        ?? invalid("offset falls inside a character: pass 0 or the nextOffset a read answered.");
}

/** A file's bytes as one stream, a piece opened as the one before it ends; null when they are gone. */
export async function openAppFile(bucket: R2Bucket | undefined, file: Pick<OwnAppFile, "id" | "pieces">): Promise<ReadableStream<Uint8Array> | null> {
    const open = async (index: number) => (await bucket?.get(file.pieces[index]!.key))?.body as ReadableStream<Uint8Array> | undefined;
    const first = await open(0);
    if (!first || file.pieces.length === 1) return first ?? null;
    let index = 0;
    let reader = first.getReader();
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            for (;;) {
                const { done, value } = await reader.read();
                if (!done) return controller.enqueue(value);
                index += 1;
                if (index === file.pieces.length) return controller.close();
                const next = await open(index);
                // Cut off, so whoever reads it knows it is not whole.
                if (!next) throw new Error(`File ${file.id} lost a piece`);
                reader = next.getReader();
            }
        },
        cancel: (reason) => reader.cancel(reason),
    });
}

const endFiles = (db: Database, which: ReturnType<typeof and>) => {
    const now = nowSeconds();
    return db.update(appFiles).set({ expiresAt: now }).where(and(which, gt(appFiles.expiresAt, now))).returning({ id: appFiles.id });
};

/** `ctx.files.delete`: false when there was none. */
export async function deleteAppFile(db: Database, bucket: R2Bucket | undefined, appId: string, idInput: unknown): Promise<boolean> {
    const id = requireFileId(idInput);
    if (id.startsWith("fil_")) return (await endFiles(db, and(eq(appFiles.id, id), eq(appFiles.pluginId, appId), gt(appFiles.revision, 0)))).length > 0;
    return (await deleteUploads(db, bucket, and(givenTo(appId, id), gt(buyerUploads.expiresAt, nowSeconds()))!)).ended.length > 0;
}

/** Ends every file the app made or was given on its pages, in the batch that deletes the app's data; the sweeps remove them. */
export const endAppFilesStatements = (db: Database, appId: string) => [
    db.update(appFiles).set({ expiresAt: sql`unixepoch()` }).where(and(eq(appFiles.pluginId, appId), gt(appFiles.expiresAt, sql`unixepoch()`))),
    db.update(buyerUploads).set({ expiresAt: sql`unixepoch()` })
        // One still on its way ends by itself: it finds the app gone when its bytes are there (buyer-uploads/store.ts).
        .where(and(eq(buyerUploads.appId, appId), eq(buyerUploads.target, sql.raw("'page'")), isNotNull(buyerUploads.storedAt), gt(buyerUploads.expiresAt, sql`unixepoch()`))),
];

/** Whether a file waits to be removed: one column of the cron's one due-work statement, one step of an index. */
export const appFileDueProbe = (db: Database) => db.select({ id: appFiles.id }).from(appFiles)
    .where(lt(appFiles.expiresAt, sql`unixepoch() - ${READING_SECONDS}`)).limit(1);

/** Removes files that ended, oldest first: everything under the file's own prefix, then its row, so a run cut off is taken up again. */
export async function sweepAppFiles(db: Database, bucket: R2Bucket | undefined, options: { now?: number; limit: number }): Promise<number> {
    if (!bucket) return 0;
    const due = await db.select({ id: appFiles.id, appId: appFiles.pluginId }).from(appFiles)
        .where(lt(appFiles.expiresAt, (options.now ?? nowSeconds()) - READING_SECONDS))
        .orderBy(asc(appFiles.expiresAt)).limit(options.limit).all();
    let removed = 0;
    for (const { id, appId } of due) {
        try {
            const listed = await bucket.list({ prefix: prefixOf(appId, id) });
            if (listed.objects.length > 0) await bucket.delete(listed.objects.map((object) => object.key));
            // More than one page: the rest next time.
            if (listed.truncated) continue;
            await db.delete(appFiles).where(eq(appFiles.id, id));
            removed += 1;
        } catch (error) {
            console.error(`[app-files] ${id} not removed:`, error instanceof Error ? error.name : "unknown error");
        }
    }
    return removed;
}
