// One record per connected store, under its own key, so two extension pages
// writing different stores never overwrite each other.
import type { AuthorizationServerMetadata, OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/client";
import type { ChatMessage } from "./agent";

export type StoredTokens = { accessToken: string; refreshToken?: string; expiresAt: number };

export type StoreOrigins = {
  dashboardOrigin: string;
  /** Null while the store has no storefront address. */
  storefrontOrigin: string | null;
};

export type StoreConnection = StoreOrigins & {
  apiOrigin: string;
  /** The dashboard's host, shown in the header. */
  label: string;
  metadata: AuthorizationServerMetadata;
  client: OAuthClientInformationFull;
  /** Null once the grant ended (revoked, expired): sign in again. */
  tokens: StoredTokens | null;
};

const STORE_PREFIX = "store:";

export function tokensFrom(tokens: OAuthTokens, previousRefreshToken?: string, now = Date.now()): StoredTokens {
  return {
    accessToken: tokens.access_token,
    // A refresh answer without a new refresh token keeps the old one.
    ...(tokens.refresh_token ?? previousRefreshToken ? { refreshToken: tokens.refresh_token ?? previousRefreshToken } : {}),
    expiresAt: now + (tokens.expires_in ?? 3600) * 1000,
  };
}

export async function readConnection(apiOrigin: string): Promise<StoreConnection | null> {
  const key = STORE_PREFIX + apiOrigin;
  const value = (await chrome.storage.local.get(key))[key] as StoreConnection | undefined;
  return value ?? null;
}

export async function readConnections(): Promise<StoreConnection[]> {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all)
    .filter(([key]) => key.startsWith(STORE_PREFIX))
    .map(([, value]) => value as StoreConnection);
}

export async function writeConnection(connection: StoreConnection): Promise<void> {
  await chrome.storage.local.set({ [STORE_PREFIX + connection.apiOrigin]: connection });
}

/** The connected store whose dashboard or storefront `url` is on. */
export function storeAt(connections: StoreConnection[], url: string | undefined): StoreConnection | undefined {
  if (!url || !URL.canParse(url)) return undefined;
  const { origin } = new URL(url);
  return connections.find((connection) => connection.dashboardOrigin === origin || connection.storefrontOrigin === origin);
}

/**
 * A tab whose dashboard asked for the chat before its store is connected: the
 * API address to fill in there ("" until the page has given it). Kept until
 * the store is connected, staff cancel or the tab closes.
 */
export function offerKey(tabId: number): string {
  return `offer:${tabId}`;
}

export async function readOffer(tabId: number): Promise<string | undefined> {
  return (await chrome.storage.session.get(offerKey(tabId)))[offerKey(tabId)] as string | undefined;
}

export async function writeOffer(tabId: number, apiOrigin: string): Promise<void> {
  await chrome.storage.session.set({ [offerKey(tabId)]: apiOrigin });
}

export async function clearOffer(tabId: number): Promise<void> {
  await chrome.storage.session.remove(offerKey(tabId));
}

export function chatKey(apiOrigin: string): string {
  return `chat:${apiOrigin}`;
}

const CHAT_ID_PREFIX = "chat-id:";

export function chatIdKey(apiOrigin: string): string {
  return CHAT_ID_PREFIX + apiOrigin;
}

function chatTimeKey(apiOrigin: string): string {
  return `chat-at:${apiOrigin}`;
}

/** A store's current chat as it was last saved. */
export async function readChat(apiOrigin: string): Promise<{ messages: ChatMessage[]; at: number }> {
  const [chat, time] = [chatKey(apiOrigin), chatTimeKey(apiOrigin)];
  const saved = await chrome.storage.local.get([chat, time]);
  return { messages: (saved[chat] as ChatMessage[] | undefined) ?? [], at: (saved[time] as number | undefined) ?? Date.now() };
}

export async function saveChat(apiOrigin: string, messages: ChatMessage[]): Promise<void> {
  await chrome.storage.local.set({ [chatKey(apiOrigin)]: messages, [chatTimeKey(apiOrigin)]: Date.now() });
}

/** Makes another chat the store's current one, in one write: every open panel sees it as one change. */
export async function replaceChat(apiOrigin: string, id: string, messages: ChatMessage[], at: number): Promise<void> {
  await chrome.storage.local.set({ [chatKey(apiOrigin)]: messages, [chatIdKey(apiOrigin)]: id, [chatTimeKey(apiOrigin)]: at });
}

/** Leaves the store without a current chat: the next message starts a new one. */
export async function removeChat(apiOrigin: string): Promise<void> {
  await chrome.storage.local.remove([chatKey(apiOrigin), chatIdKey(apiOrigin), chatTimeKey(apiOrigin)]);
}

export async function forgetConnection(apiOrigin: string): Promise<void> {
  await chrome.storage.local.remove(STORE_PREFIX + apiOrigin);
}

/** The id of every store's current chat. */
export async function currentChatIds(): Promise<string[]> {
  return Object.entries(await chrome.storage.local.get(null))
    .flatMap(([key, id]) => (key.startsWith(CHAT_ID_PREFIX) ? [id as string] : []));
}

/** The id of a store's current chat; undefined before its first message. */
export async function savedChatId(apiOrigin: string): Promise<string | undefined> {
  const key = chatIdKey(apiOrigin);
  return (await chrome.storage.local.get(key))[key] as string | undefined;
}

/** The id of a store's current chat, made with its first message; every panel on the store shares it. */
export async function chatId(apiOrigin: string): Promise<string> {
  const saved = await savedChatId(apiOrigin);
  if (saved) return saved;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ [chatIdKey(apiOrigin)]: id });
  return id;
}

/**
 * Takes a store's chat for one turn; null while another panel (the dashboard's
 * tab and the storefront's each have one) is answering in it. Chrome lets go
 * of it when the panel closes. `waitMs` gives a turn just stopped the time to end.
 */
export function holdChat(apiOrigin: string, waitMs = 0): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    const how: LockOptions = waitMs > 0 ? { signal: AbortSignal.timeout(waitMs) } : { ifAvailable: true };
    navigator.locks.request(chatKey(apiOrigin), how, (lock) => {
      if (!lock) return resolve(null);
      return new Promise<void>((release) => resolve(release));
    }).catch(() => resolve(null));
  });
}
