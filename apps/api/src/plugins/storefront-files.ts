// An installed app's storefront files in R2 (packages/plugin-sdk/docs/storefront.md):
// its storefront module, stylesheet, islands and public files, stored by the
// upload or registry install after `verifyStorefrontFiles`, beside an index
// of their digests. The storefront reads them through the public file route
// (immutable, by release) and its isolate loader reads the module. A file is
// served only for the app's current release and only when its bytes still
// match the index. Bundled apps never come here: their files are compiled
// into the storefront. A release's `buyer-chrome.css` (the store's reading of
// its stylesheet for the buyer's own pages) is served only under a mark of
// this checker's version for those exact bytes (buyer-chrome-check.ts).

import { installedPluginAsset } from "./listing";
import type { Database } from "@scalius/database/client";
import { getPluginInstallation } from "@scalius/core/modules/plugins";
import { getSystemKv } from "@scalius/core/utils/system-kv";
import { BUYER_CHROME_CSS_VERSION } from "@scalius/shared/plugins/buyer-chrome-css";
import { buyerChromeMarkAllows, buyerChromeMarkKey, readBuyerChromeMark } from "@scalius/shared/plugins/buyer-chrome-mark";
import { pluginAssetContentType } from "@scalius/shared/plugins/manifest";
import { checkPaymentMark } from "@scalius/shared/plugins/assets";
import { sha256Hex } from "@scalius/shared/plugins/registry";
import { paymentMarkUrl, PAYMENT_MARK_PATH, STOREFRONT_BUYER_CHROME_FILE, STOREFRONT_FILE_PATH, storefrontFileContentType } from "@scalius/shared/plugins/storefront-protocol";

/** Where one storefront file of a release is stored (private prefix: never served by the media host). */
export function pluginStorefrontFileKey(pluginId: string, version: string, sha256: string, path: string): string {
  return `private/plugins/${pluginId}/${version}/${sha256}/storefront/${path}`;
}

/** The release's storefront file digests, written last by the install. */
export function pluginStorefrontIndexKey(pluginId: string, version: string, sha256: string): string {
  return `private/plugins/${pluginId}/${version}/${sha256}/storefront.json`;
}

export interface StorefrontFile {
  bytes: Uint8Array;
  contentType: string;
  /** `buyer-chrome.css` only: the checker version whose mark allows these bytes. */
  checker?: number;
}

/**
 * One storefront file of an installed app's current release, checked against
 * the release's index; null when the app, the release or the file is not
 * there (a bundled app's files are the storefront's own), or, for
 * `buyer-chrome.css`, when this checker's mark does not allow its bytes
 * (`unmarked`: the maintenance check's own read, before it marks them).
 */
export async function readPluginStorefrontFile(
  env: Pick<Env, "BUCKET">,
  db: Database,
  pluginId: string,
  release: string,
  path: string,
  options: { unmarked?: boolean } = {},
): Promise<StorefrontFile | null> {
  const markOf = PAYMENT_MARK_PATH.exec(path)?.[1];
  if (markOf) return readPaymentMark(env, db, pluginId, release, markOf, path);
  const contentType = storefrontFileContentType(path);
  if (!contentType || !STOREFRONT_FILE_PATH.test(path) || !/^[0-9a-f]{64}$/.test(release)) return null;
  const installation = await getPluginInstallation(db, pluginId);
  if (!installation || installation.source === "bundled" || installation.bundleSha256 !== release) return null;
  const indexObject = await env.BUCKET.get(pluginStorefrontIndexKey(pluginId, installation.version, release));
  if (!indexObject || !("text" in indexObject)) return null;
  let digest: unknown;
  try {
    digest = (JSON.parse(await indexObject.text()) as Record<string, unknown>)[path];
  } catch {
    return null;
  }
  if (typeof digest !== "string") return null;
  const object = await env.BUCKET.get(pluginStorefrontFileKey(pluginId, installation.version, release, path));
  if (!object || !("arrayBuffer" in object)) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (await sha256Hex(bytes) !== digest) return null;
  if (path !== STOREFRONT_BUYER_CHROME_FILE || options.unmarked) return { bytes, contentType };
  const mark = readBuyerChromeMark(await getSystemKv(db, buyerChromeMarkKey(pluginId, release)));
  return buyerChromeMarkAllows(mark, digest) ? { bytes, contentType, checker: BUYER_CHROME_CSS_VERSION } : null;
}

/** A payment provider's mark, from its app's `icon` (a bundled app's too), checked as the packer checks it; null when it may not stand at checkout. */
async function readPaymentMark(env: Pick<Env, "BUCKET">, db: Database, pluginId: string, release: string, providerId: string, path: string): Promise<StorefrontFile | null> {
  const installation = await getPluginInstallation(db, pluginId);
  const provider = installation?.manifest.providers.find(({ kind, id }) => kind === "payment" && id === providerId);
  if (!installation || installation.bundleSha256 !== release || !provider?.icon || paymentMarkUrl(pluginId, release, provider)?.endsWith(`/${path}`) !== true) return null;
  const file = await installedPluginAsset(env, installation, provider.icon);
  const contentType = pluginAssetContentType(provider.icon);
  if (!file?.deployed || !contentType || await checkPaymentMark(provider.icon, file.bytes) !== null) return null;
  return { bytes: file.bytes, contentType };
}
