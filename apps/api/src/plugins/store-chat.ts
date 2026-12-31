// The app that turned the store's chat on (`admin.storeChat`): its secret
// setting holds the OpenRouter key every model call of the chat is made with
// (agent-access/chat.ts). Several may ask; the first by id with a key gives it.
import { getDb } from "@scalius/database/client";
import {
  activePluginInstallationsFromRows,
  readPluginRuntimeSettings,
  selectActivePluginInstallations,
} from "@scalius/core/modules/plugins";

export async function readStoreChatKey(env: Env): Promise<string | null> {
  const installations = activePluginInstallationsFromRows(await selectActivePluginInstallations(getDb(env)));
  for (const installation of installations.values()) {
    const field = installation.manifest.admin.storeChat?.openrouterKey;
    if (!field) continue;
    const { values, unreadableSecrets } = await readPluginRuntimeSettings(installation, env.CREDENTIAL_ENCRYPTION_KEY);
    if (unreadableSecrets.includes(field)) console.error(`[store-chat] ${installation.pluginId}: its OpenRouter key cannot be read`);
    const key = values[field];
    if (typeof key === "string" && key.trim()) return key.trim();
  }
  return null;
}
