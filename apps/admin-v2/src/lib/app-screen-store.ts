// What apps' full screens keep in this browser (packages/shared/src/plugins/screens.ts):
// calls that wait to be sent and values, each under one person and one app.
// The screen's own frame has no storage; it asks the page around it, which
// writes here. A waiting call is on the disk before the screen is told so
// (a strict transaction), survives sign-out, and only its own person sends it.
import type { ScreenDeviceStore } from "@scalius/shared/plugins/screen-host";
import type { ScreenQueuedCall } from "@scalius/shared/plugins/screens";

const DATABASE = "scalius-app-screens";
type StoreName = "values" | "calls";
interface ValueRow { person: string; app: string; key: string; json: string }
interface CallRow { person: string; app: string; id: string; order: number; call: ScreenQueuedCall }

let opening: Promise<IDBDatabase> | null = null;

function database(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("values", { keyPath: ["person", "app", "key"] });
      request.result.createObjectStore("calls", { keyPath: ["person", "app", "id"] });
    };
    request.onsuccess = () => {
      const opened = request.result;
      // The browser closed it (storage cleared, a newer version elsewhere): the next use opens it again.
      const reopen = () => { opened.close(); opening = null; };
      opened.onversionchange = reopen;
      opened.onclose = reopen;
      resolve(opened);
    };
    request.onerror = () => reject(request.error ?? new Error("This browser keeps no data."));
  }).catch((error: unknown) => {
    opening = null;
    throw error;
  });
  return opening;
}

/** Runs one transaction; resolves with what `work`'s last request read, once everything is written. */
async function transact<T>(name: StoreName, mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const opened = await database();
  return new Promise<T>((resolve, reject) => {
    const transaction = opened.transaction(name, mode, { durability: "strict" });
    const request = work(transaction.objectStore(name));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error("Nothing was kept."));
  });
}

/** Every key that starts with these parts (an array sorts after every string). */
const under = (...parts: string[]) => IDBKeyRange.bound(parts, [...parts, []]);

/** One person's storage for one app's screens. */
export function appScreenStore(person: string, app: string): ScreenDeviceStore {
  return {
    async get(key) {
      const row = await transact<ValueRow | undefined>("values", "readonly", (store) => store.get([person, app, key]));
      return row?.json ?? null;
    },
    async set(key, json) {
      await transact("values", "readwrite", (store) => store.put({ person, app, key, json } satisfies ValueRow));
    },
    async remove(key) {
      await transact("values", "readwrite", (store) => store.delete([person, app, key]));
    },
    async keys() {
      return (await transact("values", "readonly", (store) => store.getAllKeys(under(person, app)))).map((key) => (key as string[])[2]!);
    },
    async addCall(call) {
      const rows = await transact<CallRow[]>("calls", "readonly", (store) => store.getAll(under(person, app)));
      const order = Math.max(0, ...rows.map((row) => row.order)) + 1;
      await transact("calls", "readwrite", (store) => store.put({ person, app, id: call.id, order, call } satisfies CallRow));
    },
    async updateCall(call) {
      // Read and written in one transaction: a call removed meanwhile, in this window or another, stays removed.
      const row = await transact<CallRow | undefined>("calls", "readwrite", (store) => {
        const found: IDBRequest<CallRow | undefined> = store.get([person, app, call.id]);
        found.addEventListener("success", () => {
          if (found.result) store.put({ ...found.result, call } satisfies CallRow);
        });
        return found;
      });
      return row !== undefined;
    },
    async calls() {
      const rows = await transact<CallRow[]>("calls", "readonly", (store) => store.getAll(under(person, app)));
      return rows.sort((left, right) => left.order - right.order).map((row) => row.call);
    },
    async removeCall(id) {
      await transact("calls", "readwrite", (store) => store.delete([person, app, id]));
    },
  };
}

/** How many of a person's calls this browser still holds, over every app; 0 when it keeps nothing. */
export async function unsentScreenCalls(person: string): Promise<number> {
  try {
    return await transact("calls", "readonly", (store) => store.count(under(person)));
  } catch {
    return 0;
  }
}

/** Forgets the values a person's screens saved here (what they looked at); calls that wait stay. */
export async function forgetScreenValues(person: string): Promise<void> {
  await transact("values", "readwrite", (store) => store.delete(under(person))).catch(() => undefined);
}
