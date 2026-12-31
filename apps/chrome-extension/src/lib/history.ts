// Past chats of a store, to read and go on with. The current chat lives in
// chrome.storage, where every open panel follows it (storage.ts); New chat, or
// opening another one, puts it here first. Kept on this computer only.
import { repairHistory, type ChatMessage } from "./agent";
import { splitPhotos } from "./photos";
import { chatId, currentChatIds, forgetConnection, readChat, removeChat, replaceChat, savedChatId } from "./storage";
import { splitFiles } from "./workspace";
import { deletePast, keepPast, listPast, readPast, sweepWorkspaces, type PastChat } from "./workspace-store";

/** Past chats kept for each store; they hold what buyers wrote, so not for ever. */
export const MAX_PAST_CHATS = 30;
export const PAST_CHAT_DAYS = 90;
const DAY_MS = 86_400_000;

/** A chat's first question, without what the composer added to it. */
export function chatTitle(messages: ChatMessage[]): string {
  const first = messages.find((message) => message.role === "user")?.content ?? "";
  const { text: words, files } = splitFiles(first);
  const { text, photos } = splitPhotos(words);
  const title = text.replace(/\s+/g, " ").trim() || photos[0]?.filename || files[0]?.split("/").at(-1) || "Chat";
  return title.length > 120 ? `${title.slice(0, 120).trimEnd()}…` : title;
}

/** Puts the store's current chat among the past ones; an unwritten one only loses its files. */
async function putAway(apiOrigin: string, spare?: string): Promise<void> {
  const { messages, at } = await readChat(apiOrigin);
  if (messages.length > 0) {
    await keepPast({ id: await chatId(apiOrigin), store: apiOrigin, title: chatTitle(messages), at }, messages, MAX_PAST_CHATS, spare);
    return;
  }
  const id = await savedChatId(apiOrigin);
  if (id) await deletePast([id]);
}

/** Puts the current chat away: the next message starts a new one. */
export async function startNewChat(apiOrigin: string): Promise<void> {
  await putAway(apiOrigin);
  await removeChat(apiOrigin);
}

/** The store's past chats, last written in first. */
export async function pastChats(apiOrigin: string): Promise<PastChat[]> {
  const current = await savedChatId(apiOrigin);
  return (await listPast()).filter((chat) => chat.store === apiOrigin && chat.id !== current).sort((a, b) => b.at - a.at);
}

/**
 * Makes a past chat the current one and returns its messages. Its saved copy
 * stays until it is put away again, so its files always belong to a chat that
 * is saved somewhere (sweepChats).
 */
export async function openPastChat(apiOrigin: string, id: string): Promise<ChatMessage[]> {
  const past = await readPast(id);
  if (!past || past.chat.store !== apiOrigin) throw new Error("This chat was deleted.");
  // Already open: another panel opened it, and its saved copy is the older one.
  if (await savedChatId(apiOrigin) === id) return repairHistory((await readChat(apiOrigin)).messages);
  await putAway(apiOrigin, id);
  const messages = repairHistory(past.messages);
  await replaceChat(apiOrigin, id, messages, past.chat.at);
  return messages;
}

export async function deletePastChat(apiOrigin: string, id: string): Promise<void> {
  if (await savedChatId(apiOrigin) === id) throw new Error("This chat is open in another tab.");
  await deletePast([id]);
}

/** Forgets a store: its sign-in, its chats and their files. */
export async function removeConnection(apiOrigin: string): Promise<void> {
  const current = await savedChatId(apiOrigin);
  const past = (await listPast()).filter((chat) => chat.store === apiOrigin).map((chat) => chat.id);
  await deletePast([...past, ...(current ? [current] : [])]);
  await removeChat(apiOrigin);
  await forgetConnection(apiOrigin);
}

/** Deletes past chats that are too old, and files left behind by chats that are gone. */
export async function sweepChats(now = Date.now()): Promise<void> {
  const open = new Set(await currentChatIds());
  const old = (await listPast()).filter((chat) => chat.at < now - PAST_CHAT_DAYS * DAY_MS && !open.has(chat.id));
  if (old.length > 0) await deletePast(old.map((chat) => chat.id));
  // The current ids first: a chat is saved as past before it stops being current.
  await sweepWorkspaces(async () => [...await currentChatIds(), ...(await listPast()).map((chat) => chat.id)]);
}
