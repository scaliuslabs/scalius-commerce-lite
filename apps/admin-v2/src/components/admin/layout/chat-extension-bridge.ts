// The dashboard's side of the Scalius Chat extension (apps/chrome-extension/src/background.ts).
// Chrome gives a page `chrome.runtime` only when an installed extension takes
// messages from it, so an answer is the proof that the extension is here.
import {
  CHAT_EXTENSION_ID,
  type ChatExtensionAnswer,
  type ChatExtensionRequest,
} from "@scalius/shared/chat-extension";

type PageRuntime = { sendMessage?: (extensionId: string, message: ChatExtensionRequest) => Promise<ChatExtensionAnswer | undefined> };

/** The extension's answer, or null when it is not installed. Sends at once, so a click's user gesture still counts. */
async function askExtension(message: ChatExtensionRequest): Promise<ChatExtensionAnswer | null> {
  const runtime = (globalThis as { chrome?: { runtime?: PageRuntime } }).chrome?.runtime;
  if (!runtime?.sendMessage) return null;
  try {
    return (await runtime.sendMessage(CHAT_EXTENSION_ID, message)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Opens the extension's side panel on this store. A store not connected yet
 * has its address filled in there. `setup`: the extension is not installed, or
 * this store has no address to give it; `refused`: Chrome did not open the panel.
 */
export async function openExtensionChat(storeAddress: () => Promise<string | null>): Promise<"opened" | "setup" | "refused"> {
  const answer = await askExtension({ type: "open-chat" });
  if (!answer) return "setup";
  if (!answer.opened) return "refused";
  if (answer.connected) return "opened";
  const apiOrigin = await storeAddress().catch(() => null);
  return apiOrigin && await askExtension({ type: "offer-store", apiOrigin }) ? "opened" : "setup";
}
