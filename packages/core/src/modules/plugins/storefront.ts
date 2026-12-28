// Storefront reads of the plugin tables (packages/plugin-sdk/docs/apps.md,
// "Storefront surfaces"): the active installations a public render needs (to
// draw app sections and blocks, and to load the scripts of active apps), as
// batch statements, each declaring the keys the generated triggers on the
// plugin tables advance (migration 0110). Inactive, ungranted or unparseable installations
// are never returned: they draw nothing and load nothing.

import type { Database } from "@scalius/database/client";
import { pluginInstallations, type PluginInstallationRow } from "@scalius/database/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { deps } from "../../cache-deps";
import { pluginHasStorefrontModule, type StorefrontExtension, type StorefrontSkinTarget } from "@scalius/shared/plugins";
import { purchaseOptionId } from "@scalius/shared/plugins/ids";
import { scriptConsent, type ScriptConsent } from "@scalius/shared/plugins/script-consent";
import { PIXEL_EVENT_NAMES, type StorefrontAppPixel } from "@scalius/shared/plugins/buyer-events";
import { grantedProtectedData } from "@scalius/shared/plugins/protected-data";
import { STOREFRONT_UI_SLOTS, type StorefrontUiSlot } from "@scalius/shared/plugins/storefront-protocol";
import { pluginPublicSettingValues, resolvePluginSettingValues, storefrontSettingsIn, type StorefrontSettingsSchema } from "@scalius/shared/plugins/settings-schema";
import type { AppLineInputs } from "@scalius/shared/line-properties";
import { withBuyerUploadBounds } from "@scalius/shared/buyer-uploads";
import { localizedAppName, localizedPurchaseOptions, pluginTextChain, type PluginTextContext } from "@scalius/shared/plugins/manifest-text";
import { appLineInputsInLanguage } from "@scalius/shared/plugins/line-input-text";
import { toPluginInstallation, type PluginInstallation } from "./installations";

/**
 * One statement: the active installations, all of them or these ids.
 * Declares `plg:*` for the full list (which apps are active) and `plg:<id>`
 * for each named id (activation, settings, version and removal of each).
 */
export function selectActivePluginInstallations(db: Database, pluginIds?: readonly string[]) {
  if (pluginIds) for (const id of pluginIds) deps.plugin(id);
  else deps.anyPlugin();
  const ids = pluginIds ? [...new Set(pluginIds)] : null;
  return db.select().from(pluginInstallations)
    .where(and(
      eq(pluginInstallations.status, "active"),
      ids ? sql`${pluginInstallations.pluginId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))` : undefined,
    ))
    .orderBy(asc(pluginInstallations.pluginId));
}

/** Active, approved and parseable installations from those rows, by plugin id. */
export function activePluginInstallationsFromRows(rows: readonly PluginInstallationRow[]): Map<string, PluginInstallation> {
  const installations = new Map<string, PluginInstallation>();
  for (const row of rows) {
    const installation = toPluginInstallation(row);
    if (installation && installation.status === "active" && installation.grant) installations.set(installation.pluginId, installation);
  }
  return installations;
}

/** A way to buy a line an active app offers (`checkout.purchaseOptions`), as the product page lists it. */
export interface PluginStorefrontPurchaseOption {
  /** `<app id>.<key>`: what a cart line sends in its `purchaseOptions`. */
  id: string;
  title: string;
  description: string | null;
  /** The app's name (its manifest `name`): the buy form's legend for its options beside another app's. */
  appName: string;
}

/**
 * The purchase options the product page offers: those checkout accepts
 * (`checkoutPurchaseOptions`), so the options of an active app that checkout
 * reads (`selectActiveCheckoutRegistrations`: a checkout function, a
 * storefront extension or a payment provider registered). Plugin id, then
 * manifest order.
 */
export function activePluginPurchaseOptions(installations: Iterable<PluginInstallation>, language: PluginTextContext | null = null): PluginStorefrontPurchaseOption[] {
  const options: PluginStorefrontPurchaseOption[] = [];
  const sorted = [...installations].sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  for (const { pluginId, manifest } of sorted) {
    const readByCheckout = manifest.functions.length > 0 || manifest.storefront.extensions.length > 0
      || manifest.providers.some((provider) => provider.kind === "payment");
    if (!readByCheckout) continue;
    const chain = language ? pluginTextChain(manifest.translations, language) : [];
    for (const option of localizedPurchaseOptions(manifest.checkout?.purchaseOptions ?? [], chain)) {
      options.push({ id: purchaseOptionId(pluginId, option.key), title: option.title, description: option.description ?? null, appName: localizedAppName(manifest.name, chain) });
    }
  }
  return options;
}

/**
 * The line inputs the product page draws beside the product's own buyer
 * inputs (`checkout.lineInputs`): those checkout accepts (`checkoutLineInputs`),
 * from the same apps as the purchase options, in the page's language
 * (`language`: absent, the manifest's words). Plugin id order.
 */
export function activePluginLineInputs(installations: Iterable<PluginInstallation>, language: PluginTextContext | null = null): AppLineInputs[] {
  const apps: AppLineInputs[] = [];
  const sorted = [...installations].sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  for (const { pluginId, manifest, storedSettings } of sorted) {
    const readByCheckout = manifest.functions.length > 0 || manifest.storefront.extensions.length > 0
      || manifest.providers.some((provider) => provider.kind === "payment");
    // A file input carries the store's bounds, so the buy form draws what checkout enforces.
    // In the page's language (`translations`, through `translationChain()`), as checkout freezes them.
    const chain = language ? pluginTextChain(manifest.translations, language) : [];
    // The merchant's words where an input names a setting for them, as checkout freezes them.
    const inputs = appLineInputsInLanguage(manifest.checkout?.lineInputs ?? [], { settings: manifest.settings, storedSettings }, chain, language)
      .map((input) => withBuyerUploadBounds(input));
    if (readByCheckout && inputs.length > 0) apps.push({ appId: pluginId, inputs });
  }
  return apps;
}

/**
 * The buyer UI slots (`STOREFRONT_UI_SLOTS`) where an active app draws a block: it declares an extension for the
 * slot (`storefront.extensions`) and its approved grant covers it. A page reserves room or waits for a slot's block
 * only where one may come.
 */
export function activePluginBuyerUiSlots(installations: Iterable<PluginInstallation>): StorefrontUiSlot[] {
  const slots = new Set<StorefrontUiSlot>();
  for (const { manifest, grant } of installations) {
    const granted = new Set(grant?.extensions ?? []);
    for (const extension of manifest.storefront.extensions) if (granted.has(extension.target)) slots.add(extension.target as StorefrontUiSlot);
  }
  return STOREFRONT_UI_SLOTS.filter((slot) => slots.has(slot));
}

/** The pages a storefront script may load on (`storefront.scripts[].pages`). */
export type PluginScriptPage = "all" | "home" | "product" | "listing" | "cart" | "checkout" | "order-success";

export interface PluginStorefrontScript {
  pluginId: string;
  src: string;
  placement: "head" | "body-end";
  pages: PluginScriptPage[];
  /** What it waits for before it loads. */
  consent: ScriptConsent;
}

/**
 * The storefront scripts of active apps, only those whose host the approved
 * grant covers (an update that adds a host loads nothing new until it is
 * approved), in plugin id then manifest order.
 */
export function activePluginStorefrontScripts(installations: Iterable<PluginInstallation>): PluginStorefrontScript[] {
  const scripts: PluginStorefrontScript[] = [];
  for (const installation of installations) {
    const granted = new Set(installation.grant?.storefrontScripts ?? []);
    for (const script of installation.manifest.storefront.scripts) {
      let host: string;
      try {
        const url = new URL(script.src);
        if (url.protocol !== "https:") continue;
        host = url.host;
      } catch {
        continue;
      }
      if (!granted.has(host)) continue;
      scripts.push({ pluginId: installation.pluginId, src: script.src, placement: script.placement, pages: [...script.pages], consent: scriptConsent(script.consent) });
    }
  }
  return scripts.sort((left, right) => left.pluginId.localeCompare(right.pluginId));
}

/**
 * Active apps with storefront components, as the layout payload lists them
 * (`appExtensions`, `StorefrontExtension`): their release, the component
 * sections, components and skins their storefront module
 * draws (with the settings schemas the storefront resolves), islands,
 * stylesheet and browser hosts, and the app settings it declares public in
 * the page's language (`language`; absent: each setting's own value), as the
 * parts' text defaults are. The
 * settings ride the installation row the layout already reads (`plg:<id>`).
 * An app whose approved grant does not cover storefront code (approved
 * before it asked) is left out until a Super Admin approves the update.
 */
export function activePluginStorefrontExtensions(installations: Iterable<PluginInstallation>, language: PluginTextContext | null = null): StorefrontExtension[] {
  const extensions: StorefrontExtension[] = [];
  for (const installation of installations) {
    const storefront = installation.manifest.storefront;
    const ships = pluginHasStorefrontModule(storefront) || storefront.islands.length > 0 || storefront.stylesheet;
    if (!ships || installation.grant?.storefrontCode !== true) continue;
    const granted = new Set(installation.grant.storefrontConnect);
    const settingsOf = (settings: StorefrontSettingsSchema) => storefrontSettingsIn(settings, [language?.locale, language?.defaultLocale]);
    const resourceSections = storefront.sections.filter((section) => section.reads.some((read) =>
      Object.values(read.where ?? {}).some((filter) => filter !== null && typeof filter === "object" && "key" in filter))).map((section) => section.type);
    extensions.push({
      pluginId: installation.pluginId,
      version: installation.version,
      source: installation.source,
      release: installation.bundleSha256,
      sections: storefront.sections.map((section) => section.type),
      sectionSettings: Object.fromEntries(storefront.sections.map((section) => [section.type, settingsOf(section.settings)])),
      ...(resourceSections.length > 0 ? { resourceSections } : {}),
      // A skin draws on the buyer's own pages only once a Super Admin approved that (`storefrontBuyerPages`).
      skins: storefront.skins.map((skin) => ({
        id: skin.id, target: skin.target as StorefrontSkinTarget, settings: settingsOf(skin.settings),
        ...(skin.buyerPages === true && installation.grant?.storefrontBuyerPages === true ? { buyerPages: true as const } : {}),
      })),
      components: storefront.components.map((component) => ({ type: component.type, targets: [...component.targets], settings: settingsOf(component.settings), ...(component.reads.length > 0 ? { reads: true as const } : {}) })),
      islands: storefront.islands.map((island) => island.name),
      stylesheet: storefront.stylesheet,
      connect: storefront.connect.filter((host) => granted.has(host)),
      // The settings it declares public, in the page's language: a price or a policy link its parts show.
      ...((settings) => Object.keys(settings).length > 0 ? { settings } : {})(pluginPublicSettingValues(installation.manifest.settings, installation.storedSettings, language)),
    });
  }
  return extensions.sort((left, right) => left.pluginId.localeCompare(right.pluginId));
}

/**
 * The pixels of active apps whose approved grant covers one
 * (`storefrontPixel`), as the layout lists them (`appPixels`): the consent
 * category, the events it hears, the protected data its scopes reveal, its
 * approved hosts and the values of the settings it names (never a secret).
 * Plugin id order.
 */
export function activePluginPixels(installations: Iterable<PluginInstallation>): StorefrontAppPixel[] {
  const pixels: StorefrontAppPixel[] = [];
  for (const installation of installations) {
    const pixel = installation.manifest.storefront.pixel;
    const grant = installation.grant;
    if (!pixel || grant?.storefrontPixel !== true) continue;
    const granted = new Set(grant.storefrontConnect);
    const values = resolvePluginSettingValues(installation.manifest.settings, installation.storedSettings);
    const settings: StorefrontAppPixel["settings"] = {};
    for (const key of pixel.settings) {
      const field = installation.manifest.settings.find((setting) => setting.key === key);
      const value = values[key];
      if (!field || field.type === "secret") continue;
      settings[key] = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
    }
    pixels.push({
      pluginId: installation.pluginId,
      release: installation.bundleSha256,
      consent: pixel.consent,
      events: [...(pixel.events ?? PIXEL_EVENT_NAMES)],
      protectedData: [...grantedProtectedData(grant.scopes)],
      connect: installation.manifest.storefront.connect.filter((host) => granted.has(host)),
      settings,
    });
  }
  return pixels.sort((left, right) => left.pluginId.localeCompare(right.pluginId));
}
