// src/lib/api/settings.ts

import { getConfiguredSdkClient } from "./transport";
import { getCheckoutLanguagePreset } from "@scalius/shared/checkout-language";
import type {
  SeoSettings,
  CheckoutLanguageData,
} from "./types";
import { coalesceRead } from "@/lib/api/transport";
import { unwrapEnvelope, unwrapData } from "./unwrap";
import {
  getApiV1Seo,
  getApiV1CheckoutLanguagesActive,
} from "@scalius/api-client/sdk";
import { normalizeSeoDiscoverySettings } from "@scalius/shared/seo-discovery";

/**
 * Fetches the global SEO settings for the site.
 * Coalesced per request; the API caches it, validated by its dependencies.
 */
export async function getSeoSettings(): Promise<SeoSettings | null> {
  return coalesceRead(
    "global_seo_settings",
    async () => {
      try {
        const { data } = await getApiV1Seo({
          client: getConfiguredSdkClient(),
        });
        const settings = unwrapEnvelope<SeoSettings>(data);
        if (!settings) return null;
        return {
          ...settings,
          discovery: normalizeSeoDiscoverySettings(settings.discovery),
        };
      } catch (error: unknown) {
        console.error("Error fetching SEO settings:", error);
        return null;
      }
    },
  );
}

/**
 * Fetches the active language configuration for the checkout page.
 * Coalesced per request; the API caches it, validated by its dependencies.
 */
export async function getActiveCheckoutLanguage(): Promise<CheckoutLanguageData | null> {
  return coalesceRead(
    "global_checkout_language",
    async () => {
      try {
        const { data } = await getApiV1CheckoutLanguagesActive({
          client: getConfiguredSdkClient(),
        });
        const language = unwrapData<{ language: CheckoutLanguageData }>(data)?.language ?? null;
        // Every word, completed here on the server in the shop's own language (an API a release behind lacks the newest): the pages hand it to their scripts
        // (window.__CHECKOUT_LANGUAGE__), which then carry no English catalogue of their own.
        return language ? { ...language, languageData: { ...getCheckoutLanguagePreset(language.code), ...language.languageData } } : null;
      } catch (error: unknown) {
        console.error("Error fetching active checkout language:", error);
        return null;
      }
    },
  );
}
