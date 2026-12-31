// Past chats, and the files of every chat, on this computer only (IndexedDB:
// chrome.storage holds 10 MB, which one long chat can half fill). All of it is
// kept under the chat's id, so a chat's files go when the chat goes.
import type { ChatMessage } from "./agent";

export type SavedFile = { path: string; bytes: Uint8Array<ArrayBuffer> };
/** Files to write and paths to remove, saved together or not at all. */
export type FileChanges = { put: SavedFile[]; remove: string[] };
export type FileInfo = { path: string; size: number };

/** A chat staff can open again: its first question, and when it was last written in. */
export type PastChat = { id: string; store: string; title: string; at: number };

const DATABASE = "workspaces";
const FILES = "files";
const CHATS = "chats";
/** Apart from CHATS, so listing the chats reads no messages. */
const MESSAGES = "messages";

type Row = { chat: string; path: string; bytes: Uint8Array<ArrayBuffer> };

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transact<T>(names: string[], mode: IDBTransactionMode, run: (store: (name: string) => IDBObjectStore) => Promise<T> | T): Promise<T> {
  const opening = indexedDB.open(DATABASE, 2);
  opening.onupgradeneeded = ({ oldVersion }) => {
    if (oldVersion < 1) opening.result.createObjectStore(FILES, { keyPath: ["chat", "path"] });
    opening.result.createObjectStore(CHATS, { keyPath: "id" });
    opening.result.createObjectStore(MESSAGES, { keyPath: "id" });
  };
  const database = await settled(opening);
  try {
    const transaction = database.transaction(names, mode);
    const finished = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("The files could not be saved."));
    });
    finished.catch(() => undefined); // reported below, or by `run`
    const result = await run((name) => transaction.objectStore(name));
    await finished;
    return result;
  } finally {
    database.close();
  }
}

const withFiles = <T>(mode: IDBTransactionMode, run: (files: IDBObjectStore) => Promise<T> | T) => transact([FILES], mode, (store) => run(store(FILES)));

/** Every path of one chat: an array sorts after any string. */
const ofChat = (chat: string) => IDBKeyRange.bound([chat], [chat, []]);

export function loadFiles(chat: string): Promise<SavedFile[]> {
  return withFiles("readonly", async (files) =>
    (await settled(files.getAll(ofChat(chat)) as IDBRequest<Row[]>)).map(({ path, bytes }) => ({ path, bytes })));
}

export function saveFiles(chat: string, changes: FileChanges): Promise<void> {
  return withFiles("readwrite", (files) => {
    for (const path of changes.remove) files.delete([chat, path]);
    for (const { path, bytes } of changes.put) files.put({ chat, path, bytes } satisfies Row);
  });
}

export async function listFiles(chat: string): Promise<FileInfo[]> {
  return (await loadFiles(chat)).map(({ path, bytes }) => ({ path, size: bytes.byteLength }));
}

export async function readSavedFile(chat: string, path: string): Promise<Uint8Array<ArrayBuffer> | null> {
  return withFiles("readonly", async (files) => (await settled(files.get([chat, path]) as IDBRequest<Row | undefined>))?.bytes ?? null);
}

function deleteWorkspace(chat: string): Promise<void> {
  return withFiles("readwrite", (files) => void files.delete(ofChat(chat)));
}

const EVERYTHING = [CHATS, MESSAGES, FILES];

function drop(store: (name: string) => IDBObjectStore, id: string): void {
  store(CHATS).delete(id);
  store(MESSAGES).delete(id);
  store(FILES).delete(ofChat(id));
}

export function listPast(): Promise<PastChat[]> {
  return transact([CHATS], "readonly", (store) => settled(store(CHATS).getAll() as IDBRequest<PastChat[]>));
}

export function readPast(id: string): Promise<{ chat: PastChat; messages: ChatMessage[] } | null> {
  return transact([CHATS, MESSAGES], "readonly", async (store) => {
    const reads = [store(CHATS).get(id) as IDBRequest<PastChat | undefined>, store(MESSAGES).get(id) as IDBRequest<{ messages: ChatMessage[] } | undefined>] as const;
    const [chat, saved] = await Promise.all([settled(reads[0]), settled(reads[1])]);
    return chat && saved ? { chat, messages: saved.messages } : null;
  });
}

/** Saves a chat, and deletes the store's oldest beyond `most`, but never `spare`. */
export function keepPast(chat: PastChat, messages: ChatMessage[], most: number, spare?: string): Promise<void> {
  return transact(EVERYTHING, "readwrite", async (store) => {
    store(CHATS).put(chat);
    store(MESSAGES).put({ id: chat.id, messages });
    const all = (await settled(store(CHATS).getAll() as IDBRequest<PastChat[]>)).filter((other) => other.store === chat.store);
    for (const old of all.sort((a, b) => b.at - a.at).slice(most)) if (old.id !== spare) drop(store, old.id);
  });
}

/** Deletes chats with their messages and files. */
export function deletePast(ids: string[]): Promise<void> {
  return transact(EVERYTHING, "readwrite", (store) => ids.forEach((id) => drop(store, id)));
}

/**
 * Deletes the files of chats that are gone: a panel closed mid-command can
 * save after its chat was cleared. `liveChats` is asked after the chats with
 * files are listed, and a chat's id is saved before its first file, so a chat
 * just started in another panel is never taken for a gone one.
 */
export async function sweepWorkspaces(liveChats: () => Promise<string[]>): Promise<void> {
  const keys = await withFiles("readonly", (files) => settled(files.getAllKeys() as IDBRequest<IDBValidKey[]> as IDBRequest<unknown> as IDBRequest<Array<[string, string]>>));
  const chats = new Set(keys.map(([chat]) => chat));
  if (chats.size === 0) return;
  const live = new Set(await liveChats());
  for (const chat of chats) if (!live.has(chat)) await deleteWorkspace(chat);
}
