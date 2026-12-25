import type { AnalyticsConfig } from "@/lib/api";
import { analyticsScriptConsentCategory } from "@scalius/shared/tracking-consent";

const NOSCRIPT = /<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi;

/** A Google tag (GA4 or Tag Manager): it loads under Consent Mode v2 defaults. */
export function isGoogleTagScript(script: Pick<AnalyticsConfig, "type" | "config">): boolean {
  const type = script.type.trim().toLowerCase();
  return type === "google_analytics"
    || type === "google_tag_manager"
    || (type === "custom" && /googletagmanager\.com|\bgtag\s*\(/i.test(script.config));
}

/** Whether a script is held until its category is granted (`gateScriptByConsent`). */
export function waitsForConsent(script: Pick<AnalyticsConfig, "type" | "config" | "consentType">): boolean {
  return analyticsScriptConsentCategory(script) !== null;
}

/** Whether a script makes the page need the consent banner. */
export function scriptNeedsConsent(script: Pick<AnalyticsConfig, "type" | "config" | "consentType">): boolean {
  return waitsForConsent(script) || isGoogleTagScript(script);
}

/**
 * A script that needs consent (audit spec §3.10: a pixel, or custom code the
 * merchant did not mark as necessary) is rendered inside a <template>, where
 * nothing of it runs or loads, a frame or an image included, until the consent
 * runtime puts it on the page once its category is granted. Its <noscript>
 * goes: without JavaScript nobody can consent. Other scripts pass unchanged;
 * Google tags load under Consent Mode defaults.
 */
export function gateScriptByConsent(script: AnalyticsConfig): AnalyticsConfig {
  const category = analyticsScriptConsentCategory(script);
  if (category === null) return script;
  return { ...script, config: `<template data-scalius-consent="${category}">${script.config.replace(NOSCRIPT, "")}</template>` };
}

const CLOUDFLARE_MODULE_PREFIX =
  '<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js"';

/**
 * RUM is observational rather than render-critical. Keep Cloudflare's current
 * module snippet intact while explicitly placing its fetch below buyer images.
 */
export function optimizeAnalyticsScriptDelivery(
  script: AnalyticsConfig,
): AnalyticsConfig {
  if (
    script.type.trim().toLowerCase() !== "cloudflare_web_analytics" ||
    !script.config.includes(CLOUDFLARE_MODULE_PREFIX) ||
    /\bfetchpriority\s*=/i.test(script.config)
  ) {
    return script;
  }

  return {
    ...script,
    config: script.config.replace(
      '<script type="module"',
      '<script type="module" fetchpriority="low"',
    ),
  };
}
