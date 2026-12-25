/**
 * Every inline script the storefront's own code can emit, and their hashes:
 * the `script-src` of every page policy (middleware-helper/csp-handler.ts).
 *
 * An inline script is constant code. A value it needs rides on its own
 * element (`document.currentScript`) or in a JSON block beside it
 * (components/WindowGlobals.astro), never in its code, so the set below is
 * fixed per build and the policy is known before the page body is rendered,
 * streamed or cached. A function that builds a script from a value is listed
 * with each of its few possible results. A script added to a page without
 * being listed here is blocked by the browser, and the page render test
 * (route-tests/content-security-policy.render.test.ts) fails.
 *
 * The store's own analytics snippets are not here: their hashes come from the
 * saved settings, per request (lib/analytics-csp.ts).
 */
import { cspHashSource, htmlScriptBlocks } from "@scalius/shared/http-security";
import { CONSENT_REGIMES } from "@scalius/shared/tracking-consent";
// Astro renders these from its own @astrojs/runtime; inline-script-policy.test.ts
// proves the storefront's copy is the same file.
import islandScript from "@astrojs/runtime/_internal/server/astro-island.prebuilt.js";
import islandScriptDev from "@astrojs/runtime/_internal/server/astro-island.prebuilt-dev.js";
import loadDirective from "@astrojs/runtime/client/load.prebuilt.js";
import { CART_COLUMN_PLACE_SCRIPT, CART_EARLY_CONTROLS_SCRIPT, CART_FIRST_PAINT_SCRIPT, CART_LOADING_LINES_SCRIPT, CHECKOUT_PART_WATCH_SCRIPT, CART_PICKUP_CHOICE_SCRIPT, CART_QUICK_BUY_NOTICE_SCRIPT, CART_SUMMARY_FOLD_SCRIPT } from "./cart/cart-page-scripts";
import { CATALOG_SHELF_VIEW_RESTORE_SCRIPT, CATALOG_VIEW_RESTORE_SCRIPT } from "./catalog-paging";
import { colorSchemeBootScript } from "./color-scheme";
import {
  ACCOUNT_WORKSPACE_MEASURE_SCRIPT,
  AD_CLICK_ID_SCRIPT,
  BUYER_CHROME_STATE_SCRIPT,
  CHECKOUT_FIRST_PAINT_SCRIPT,
  FOOTER_MENU_FOLD_SCRIPT,
  GIFT_CARD_EARLY_APPLY_SCRIPT,
  HOMEPAGE_PHONE_REORDER_SCRIPT,
  REACT_REFRESH_PREAMBLE,
  SIGNED_IN_HINT_SCRIPT,
  SKIN_CHOICE_PREPAINT_SCRIPT,
  STALE_ASSET_RECOVERY_SCRIPT,
  URL_TOKEN_SCRUB_SCRIPT,
  VARIANT_PREPAINT_SCRIPT,
  WINDOW_GLOBALS_SCRIPT,
} from "./inline-boot-scripts";
import { PARTYTOWN_BOOTSTRAP_SCRIPT } from "./partytown-config";
import { RECENTLY_VIEWED_RECORD_SCRIPT, RECENTLY_VIEWED_RENDER_SCRIPT } from "./recently-viewed";
import { LIBRARY_PREVIEW_SCRIPT } from "./theme-preview-library";
import { THEME_PREVIEW_BRIDGE_SCRIPT } from "./theme-preview-bridge";
import { CONSENT_HELD_CODE_SCRIPT, CONSENT_RUNTIME_SCRIPT, consentBootScript } from "@/components/consent/consent-scripts";

/** The `client:` directives the storefront's islands use; each adds Astro's directive script. */
export const ISLAND_DIRECTIVES = ["load"] as const;

const BOOLEANS = [true, false] as const;

/** Every inline script the storefront's own code can emit (the dev-only ones under `astro dev`). */
export function storefrontInlineScripts(development = import.meta.env.DEV): string[] {
  return [
    AD_CLICK_ID_SCRIPT,
    STALE_ASSET_RECOVERY_SCRIPT,
    VARIANT_PREPAINT_SCRIPT,
    SKIN_CHOICE_PREPAINT_SCRIPT,
    SIGNED_IN_HINT_SCRIPT,
    BUYER_CHROME_STATE_SCRIPT,
    WINDOW_GLOBALS_SCRIPT,
    HOMEPAGE_PHONE_REORDER_SCRIPT,
    ACCOUNT_WORKSPACE_MEASURE_SCRIPT,
    URL_TOKEN_SCRUB_SCRIPT,
    CHECKOUT_FIRST_PAINT_SCRIPT,
    GIFT_CARD_EARLY_APPLY_SCRIPT,
    FOOTER_MENU_FOLD_SCRIPT,
    CART_FIRST_PAINT_SCRIPT,
    CART_EARLY_CONTROLS_SCRIPT,
    CART_QUICK_BUY_NOTICE_SCRIPT,
    CART_LOADING_LINES_SCRIPT,
    CART_PICKUP_CHOICE_SCRIPT,
    CHECKOUT_PART_WATCH_SCRIPT,
    CART_COLUMN_PLACE_SCRIPT,
    CART_SUMMARY_FOLD_SCRIPT,
    CATALOG_SHELF_VIEW_RESTORE_SCRIPT,
    CATALOG_VIEW_RESTORE_SCRIPT,
    RECENTLY_VIEWED_RECORD_SCRIPT,
    RECENTLY_VIEWED_RENDER_SCRIPT,
    PARTYTOWN_BOOTSTRAP_SCRIPT,
    THEME_PREVIEW_BRIDGE_SCRIPT,
    LIBRARY_PREVIEW_SCRIPT,
    CONSENT_HELD_CODE_SCRIPT,
    CONSENT_RUNTIME_SCRIPT,
    ...CONSENT_REGIMES.flatMap((regime) => BOOLEANS.map((google) => consentBootScript(regime, { google }))),
    ...BOOLEANS.flatMap((toggle) => BOOLEANS.map((remember) => colorSchemeBootScript({ scheme: "system", toggle }, remember))),
    // Astro's island runtime (its development build where Node runs Astro in development) and the directives the islands use.
    islandScript,
    islandScriptDev,
    loadDirective,
    ...(development ? [REACT_REFRESH_PREAMBLE] : []),
  ].filter(Boolean);
}

let hashes: ReadonlyMap<string, string> | null = null;

/**
 * Every listed inline script by its hash source, kept per isolate. The map is
 * kept, never the promise: a promise belongs to the request that made it and
 * may never settle once that request is gone.
 */
async function scriptsByHash(): Promise<ReadonlyMap<string, string>> {
  return hashes ??= new Map(await Promise.all(storefrontInlineScripts().map(async (code) => [await cspHashSource(code), code] as const)));
}

/** The hash sources of every listed inline script. */
export async function storefrontInlineScriptHashes(): Promise<string[]> {
  return [...(await scriptsByHash()).keys()];
}

/**
 * A finished page's policy without the hashes of the storefront's own scripts
 * the page does not hold: it allows exactly what the page runs, about 1.7 KB
 * smaller on every answer from the page cache (a live page holds 8 to 14 of
 * the 42). Every other source stays, the store's saved scripts included (one
 * waiting for consent runs later). Nothing adds one of the storefront's own
 * scripts to a page after it is written.
 */
export async function policyOfWrittenPage(policy: string, html: string): Promise<string> {
  const scripts = await scriptsByHash();
  // One pass over the page's scripts, not a search of the page per listed script.
  const held = new Set(htmlScriptBlocks(html).map((block) => block.body));
  const unused = (source: string) => scripts.has(source) && !held.has(scripts.get(source)!);
  return policy.split("; ").map((directive) => directive.split(" ").filter((source) => !unused(source)).join(" ")).join("; ");
}
