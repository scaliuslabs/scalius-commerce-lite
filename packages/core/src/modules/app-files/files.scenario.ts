// What an app's files must do on every database (files.d1.test.ts, files.postgres-native.test.ts).
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { appendAppFile, createAppFile, deleteAppFile, findAppFile, getAppFile, openAppFile, readAppFileSlice, sweepAppFiles } from "./index";

/** R2 in memory: ranged reads, lists by prefix. */
export function memoryBucket() {
    const objects = new Map<string, Uint8Array>();
    const bucket = {
        put: async (key: string, value: Uint8Array) => void objects.set(key, value.slice()),
        get: async (key: string, options?: { range?: { offset: number; length: number } }) => {
            const bytes = objects.get(key);
            if (!bytes) return null;
            const part = options?.range ? bytes.slice(options.range.offset, options.range.offset + options.range.length) : bytes.slice();
            return { arrayBuffer: async () => part.buffer, body: new Response(part).body };
        },
        delete: async (keys: string | string[]) => void [keys].flat().forEach((key) => objects.delete(key)),
        list: async ({ prefix }: { prefix: string }) => ({ objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false }),
    };
    return { objects, bucket: bucket as unknown as R2Bucket };
}

const APP = "acme.books";
const utf8 = (text: string) => new TextEncoder().encode(text);
const csv = { name: "sales", mediaType: "text/csv" as const, ttlSeconds: 3_600 };

export async function fileScenario(db: Database): Promise<void> {
    const { objects, bucket } = memoryBucket();
    const contentOf = async (id: string) => new Response(await openAppFile(bucket, (await findAppFile(db, APP, id))!)).text();

    // A job writes a file a piece each step; the run of step 2 is cut off after it wrote, and step 2 runs again.
    const file = await createAppFile(db, bucket, APP, csv, utf8("অর্ডার,টাকা\n"));
    expect(file).toMatchObject({ name: "sales", mediaType: "text/csv", route: null });
    const step = (number: number, startedAt: number) => ({ step: `job_1:${number}`, startedAt });
    await appendAppFile(db, bucket, APP, file.id, utf8("1001,500\n"), step(1, 1_000));
    await appendAppFile(db, bucket, APP, file.id, utf8("1002,100\n"), step(2, 2_000));
    await appendAppFile(db, bucket, APP, file.id, utf8("1003,100\n"), step(2, 2_000));
    await appendAppFile(db, bucket, APP, file.id, utf8("1002,200\n"), step(2, 3_000));
    // The run that was thought dead is not: it may not write behind the later one.
    await expect(appendAppFile(db, bucket, APP, file.id, utf8("1003,100\n"), step(2, 2_000))).rejects.toThrow("later run of the job writes the file");
    await appendAppFile(db, bucket, APP, file.id, utf8("1003,200\n"), step(2, 3_000));
    const whole = "অর্ডার,টাকা\n1001,500\n1002,200\n1003,200\n";
    const written = await appendAppFile(db, bucket, APP, file.id, utf8("শেষ,0\n"), step(3, 4_000));
    // Nor behind the next step's piece: the run that was given up goes on after the job did.
    for (const [number, startedAt] of [[2, 2_000], [2, 3_000], [1, 1_000]] as const) {
        await expect(appendAppFile(db, bucket, APP, file.id, utf8("1003,200\n"), step(number, startedAt))).rejects.toThrow("later run of the job writes the file");
    }
    expect(await contentOf(file.id)).toBe(`${whole}শেষ,0\n`);
    expect(written.sizeBytes).toBe(utf8(`${whole}শেষ,0\n`).byteLength);

    // Slices of whole lines across the pieces join back to the file, whatever their length.
    for (const length of [40, 57, 100]) {
        let text = "";
        for (let offset = 0, done = false; !done;) {
            const slice = await readAppFileSlice(db, bucket, APP, file.id, { offset, length });
            text += slice.text;
            ({ nextOffset: offset, done } = slice);
        }
        expect(text).toBe(`${whole}শেষ,0\n`);
    }

    // Two at once: both pieces are in it, once each.
    await Promise.all(["a\n", "b\n"].map((line) => appendAppFile(db, bucket, APP, file.id, utf8(line), null)));
    expect([...(await contentOf(file.id)).slice(-4)].sort().join("")).toBe("\n\nab");

    // Another app finds, writes and deletes nothing.
    expect(await getAppFile(db, "acme.other", file.id)).toBeNull();
    await expect(readAppFileSlice(db, bucket, "acme.other", file.id, {})).rejects.toMatchObject({ fileCode: "files_not_found" });
    await expect(appendAppFile(db, bucket, "acme.other", file.id, utf8("x"), null)).rejects.toMatchObject({ fileCode: "files_not_found" });
    expect(await deleteAppFile(db, bucket, "acme.other", file.id)).toBe(false);

    // Deleted while someone reads it: gone for everyone else, whole for them, and its bytes go a little later, dropped pieces included.
    const reader = await openAppFile(bucket, (await findAppFile(db, APP, file.id))!);
    expect(await deleteAppFile(db, bucket, APP, file.id)).toBe(true);
    expect(await deleteAppFile(db, bucket, APP, file.id)).toBe(false);
    expect(await getAppFile(db, APP, file.id)).toBeNull();
    await expect(appendAppFile(db, bucket, APP, file.id, utf8("x"), null)).rejects.toMatchObject({ fileCode: "files_not_found" });
    expect(await sweepAppFiles(db, bucket, { limit: 10 })).toBe(0);
    expect(await new Response(reader).text()).toContain(whole);
    const kept = await createAppFile(db, bucket, APP, csv, utf8("kept"));
    expect(await sweepAppFiles(db, bucket, { limit: 10, now: Math.floor(Date.now() / 1000) + 1_000 })).toBe(1);
    expect([...objects.keys()].every((key) => key.startsWith(`private/app-files/${APP}/${kept.id}/`))).toBe(true);
    expect(objects.size).toBe(1);
}
