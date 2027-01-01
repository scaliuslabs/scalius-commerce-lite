// The files of an app's `public/` folder a saved theme names (an empty cart's
// icon, a phone tab's: `storefrontThemeAssetRefs`), as addresses. A shop keeps
// the theme it took from an older release, and a newer one may have dropped or
// renamed a file: such a file is never asked for, and its place falls back to
// what the store draws without it. Only a theme that names files costs
// anything here, and each file is looked up once (a release's files never change).

import { storefrontExtensionBase } from "@scalius/shared/plugins/storefront-protocol";
import { readStorefrontExtensions } from "@scalius/shared/plugins/storefront-components";
import { storefrontThemeAssetRefs, type StorefrontThemeAssetHolder } from "@scalius/shared/storefront-theme";
import { getWorkerEnv } from "@/lib/api/runtime";
import type { PrivateAssetUrl } from "../private-pages/html";
import { readExtensionFile } from "./files";

/** A file that was not there is asked for again after this long (ms): the API may only have been out of reach. */
const GONE_MS = 60_000;
const KEPT = 200;
/** Answers only, never a request's own promise: another request may not wait for it. */
const known = new Map<string, { there: boolean; until: number }>();

async function isThere(store: string, app: string, release: string, path: string): Promise<boolean> {
  const key = `${store} ${app} ${release} ${path}`;
  const kept = known.get(key);
  if (kept && kept.until > Date.now()) return kept.there;
  const there = await readExtensionFile((getWorkerEnv() ?? {}) as { BACKEND_API?: Fetcher }, store, app, release, path).then((file) => file !== null, () => false);
  if (known.size >= KEPT) known.clear();
  known.set(key, { there, until: there ? Infinity : Date.now() + GONE_MS });
  return there;
}

/** The addresses of the files `theme` names, from the store's active apps (the layout's `appExtensions`). */
export async function themeFileUrls(theme: StorefrontThemeAssetHolder, appExtensions: unknown, store: string): Promise<PrivateAssetUrl> {
  const refs = storefrontThemeAssetRefs(theme);
  if (refs.length === 0) return () => null;
  const releases = new Map(readStorefrontExtensions(appExtensions).map(({ pluginId, release }) => [pluginId, release]));
  const urls = new Map<string, string>();
  await Promise.all(refs.map(async ([, { app, file }]) => {
    const release = releases.get(app);
    if (!release || !(await isThere(store, app, release, `public/${file}`))) return;
    urls.set(`${app}/${file}`, `${storefrontExtensionBase(app, release)}public/${file.split("/").map(encodeURIComponent).join("/")}`);
  }));
  return ({ app, file }) => urls.get(`${app}/${file}`) ?? null;
}
