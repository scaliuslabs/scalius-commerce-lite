// The background worker: the one place tokens are refreshed (lib/auth.ts), and
// what decides which tabs have the side panel.
//
// The panel belongs to a tab: only a connected store's dashboard and storefront
// have one (and a dashboard that asked to connect). Chrome hides it on every
// other tab and brings it back, still running, when staff return.
import type { ChatExtensionAnswer, ChatExtensionRequest } from "@scalius/shared/chat-extension";
import { accessToken, normalizeApiOrigin, SignedOutError, type TokenRequest, type TokenResponse } from "./lib/auth";
import { clearOffer, readConnections, readOffer, storeAt, writeOffer } from "./lib/storage";

const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL("")).origin;
// One path for every tab: another one would reload a panel that is open.
const PANEL_PATH = "sidepanel.html";

void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
void chrome.action.disable(); // turned on tab by tab

async function setPanel(tabId: number, enabled: boolean): Promise<void> {
  const panel = chrome.sidePanel.setOptions({ tabId, path: PANEL_PATH, enabled });
  await (enabled ? chrome.action.enable(tabId) : chrome.action.disable(tabId));
  await panel;
}

/** Chrome gives a tab's URL only on the hosts staff allowed when connecting: any other tab has none. */
async function syncTab(tabId: number, url: string | undefined): Promise<void> {
  const [connections, offer] = await Promise.all([readConnections(), readOffer(tabId)]);
  const store = storeAt(connections, url);
  if (store && offer !== undefined) await clearOffer(tabId);
  await setPanel(tabId, store !== undefined || offer !== undefined).catch(() => {}); // the tab may have closed
}

async function syncTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(async (tab) => { if (tab.id !== undefined) await syncTab(tab.id, tab.url); }));
}

chrome.runtime.onInstalled.addListener(() => void syncTabs());
chrome.runtime.onStartup.addListener(() => void syncTabs());
// Every page load: it may be another site now, and Chrome turns the icon back off.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status || change.url) void syncTab(tabId, tab.url);
});
chrome.tabs.onRemoved.addListener((tabId) => void clearOffer(tabId));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.keys(changes).some((key) => key.startsWith("store:"))) void syncTabs();
});

// Only this extension's own pages (the side panel, or the same page opened in a tab) get a token.
chrome.runtime.onMessage.addListener((message: TokenRequest, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.origin !== EXTENSION_ORIGIN || message.type !== "token") return false;
  accessToken(message.apiOrigin, message.force === true).then(
    (token) => sendResponse({ ok: true, token } satisfies TokenResponse),
    (error: unknown) => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      signedOut: error instanceof SignedOutError,
    } satisfies TokenResponse),
  );
  return true;
});

// The dashboard's chat button. Any website can send these (ChatExtensionRequest
// says what that may do); a frame inside a page cannot.
chrome.runtime.onMessageExternal.addListener((message: ChatExtensionRequest, sender, sendResponse) => {
  const { origin, tab } = sender;
  if (!origin || tab?.id === undefined || sender.frameId !== 0) return false;
  const tabId = tab.id;
  const answer = (value: ChatExtensionAnswer) => sendResponse(value);

  if (message?.type === "open-chat") {
    // Nothing is awaited before `open`: the click's user gesture would be gone.
    void setPanel(tabId, true);
    chrome.sidePanel.open({ tabId }).then(
      async () => {
        const connected = storeAt(await readConnections(), origin) !== undefined;
        if (!connected && (await readOffer(tabId)) === undefined) await writeOffer(tabId, "");
        answer({ opened: true, connected });
      },
      () => answer({ opened: false, connected: false }),
    );
    return true;
  }

  if (message?.type === "offer-store") {
    const apiOrigin = typeof message.apiOrigin === "string" ? normalizeApiOrigin(message.apiOrigin) : null;
    if (!apiOrigin) return false;
    void writeOffer(tabId, apiOrigin).then(() => answer({ opened: true, connected: false }));
    return true;
  }
  return false;
});
