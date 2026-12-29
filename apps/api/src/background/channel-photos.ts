// How the store gets a buyer's photo from a chat channel (core
// conversations/channel-photos.ts holds the queue and keeps the bytes). The
// provider that delivered the message says where the photo is (`locateMedia`:
// an address and the merchant's token), or the message brought an address; the
// store fetches it itself, on the app's approved hosts and through the one set
// of guards every request of an app passes (plugins/app-request.ts). The app
// never sees the bytes. First tried right after the webhook's answer, then by
// the scheduled drain.
import type { Database } from "@scalius/database/client";
import { runWithReadObserver } from "@scalius/database/read-observer";
import { ChannelPhotoError, keepChannelPhotos, type ChannelPhotoFetcher } from "@scalius/core/modules/conversations";
import { PluginError, getPluginInstallation, writePluginLogs } from "@scalius/core/modules/plugins";
import { storeLimits } from "@scalius/shared/capacity";
import { parseQualifiedProviderId, providerErrorOf, type MessagingMediaAddress } from "@scalius/shared/plugins/providers";
import { createEventWriteObserver } from "../middleware/event-dispatch";
import { requestForApp } from "../plugins/app-request";
import { pluginBridgeAuthority } from "../plugins/host";
import { backgroundAppProviders } from "../plugins/providers/app-providers";
import { publishRealtime, tableChanges } from "../realtime/publish";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { afterResponse, executionContextOf, type BackgroundCaller } from "./after-response";

const LOCATE_TIMEOUT_MS = 8_000;
const FETCH_TIMEOUT_MS = 15_000;

function channelPhotoFetcher(env: Env, db: Database, ctx: ExecutionContext): ChannelPhotoFetcher {
  const providers = backgroundAppProviders(env, db, ctx, getCredentialEncryptionKey(env as unknown as Record<string, unknown>));
  return async ({ providerId, channel, messageId, attachment }, maxBytes) => {
    const { pluginId } = parseQualifiedProviderId(providerId)!;
    const { provider } = await providers.resolve("messaging", providerId);
    const installation = await getPluginInstallation(db, pluginId);
    // Turned off, or waiting for its settings: it may be back within the retries.
    if (!provider || !installation) throw new ChannelPhotoError("unavailable", false);
    const asked = provider.locateMedia !== undefined;
    let address: MessagingMediaAddress | null = attachment.url ? { url: attachment.url } : null;
    if (provider.locateMedia) {
      try {
        address = await provider.locateMedia({ channel, messageId, attachment }, { signal: AbortSignal.timeout(LOCATE_TIMEOUT_MS) });
      } catch (error) {
        throw new ChannelPhotoError("unavailable", providerErrorOf(error)?.category === "declined");
      }
    }
    if (!address) throw new ChannelPhotoError("unavailable", true);
    let response: Response;
    try {
      response = await requestForApp({
        env, db: () => db, pluginId, version: installation.version, authority: pluginBridgeAuthority(installation), paced: false,
      }, address.url, { headers: address.headers, timeoutMs: FETCH_TIMEOUT_MS });
    } catch (error) {
      const refused = error instanceof PluginError && error.pluginCode !== "http_timeout" && error.pluginCode !== "http_failed";
      // An address outside its hosts is the app's to fix: its log names the host, never the address.
      if (refused) await writePluginLogs(db, pluginId, [{ level: "error", source: "host", message: `A buyer's photo was not fetched: ${error.message}` }]).catch(() => undefined);
      throw new ChannelPhotoError("unavailable", refused);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      // An address that came with the message is not renewed: refused once, it stays refused.
      const passes = asked || response.status >= 500 || response.status === 408 || response.status === 429;
      throw new ChannelPhotoError("unavailable", !passes);
    }
    return readAtMost(response, maxBytes);
  };
}

/** The whole body, or `too_large` as soon as it is known to be. */
async function readAtMost(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new ChannelPhotoError("too_large", true);
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw new ChannelPhotoError("unavailable", false); });
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new ChannelPhotoError("too_large", true);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The scheduled drain: due photos, oldest first. The run tells the dashboard what it wrote. */
export function drainChannelPhotos(env: Env, db: Database, ctx: ExecutionContext, limit: number) {
  return keepChannelPhotos(db, env.BUCKET, channelPhotoFetcher(env, db, ctx), { limit });
}

/** The first try, once the channel has its answer; the open thread then shows the photo. Never throws. */
export async function keepPhotosAfterResponse(caller: BackgroundCaller & { env: Env }, db: Database, messageIds: readonly string[]): Promise<void> {
  if (messageIds.length === 0) return;
  await afterResponse(caller, "channel photos", async () => {
    const { env } = caller;
    const writes = createEventWriteObserver();
    await runWithReadObserver(writes, () => keepChannelPhotos(db, env.BUCKET, channelPhotoFetcher(env, db, executionContextOf(caller)), {
      limit: storeLimits().background.channelPhotosPerDrain, messageIds,
    }));
    await publishRealtime(env, tableChanges(writes.realtimeTopics));
  });
}
