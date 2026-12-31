// The Scalius chat extension for Chrome (apps/chrome-extension): staff chat
// with their store through the dashboard MCP server. Its ID is fixed by the
// public `key` in apps/chrome-extension/public/manifest.json, so the API can
// allow exactly this one extension origin, and the dashboard can find it.
// A Chrome Web Store listing assigns its own key: change both together.

export const CHAT_EXTENSION_ID = "eggmcghcboinoebananbbekjagijgooc";
export const CHAT_EXTENSION_ORIGIN = `chrome-extension://${CHAT_EXTENSION_ID}`;
/** Where its sign-in ends (`chrome.identity.getRedirectURL()`): Chrome hands this address to this extension only. */
export const CHAT_EXTENSION_REDIRECT_URI = `https://${CHAT_EXTENSION_ID}.chromiumapp.org/`;

/** Where every dashboard serves the packed extension (scripts/admin-chat-extension.mjs), signed in or not. */
export const CHAT_EXTENSION_DOWNLOAD_PATH = "/scalius-chat.zip";

/**
 * What a dashboard page may ask the extension (`externally_connectable`).
 * Any website can send these, so neither reads anything from the extension
 * nor connects a store: a store is connected only by the staff member
 * pressing Connect in the panel, then approving on the store's consent page.
 */
export type ChatExtensionRequest =
  /** Open the side panel in the sending tab, on that dashboard's store if it is connected. */
  | { type: "open-chat" }
  /** Fill in this store's API address in that panel's connect form. */
  | { type: "offer-store"; apiOrigin: string };

export type ChatExtensionAnswer = { opened: boolean; connected: boolean };
