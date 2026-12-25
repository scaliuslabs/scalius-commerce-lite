export const analyticsScriptTypes = [
  "google_analytics",
  "google_tag_manager",
  "facebook_pixel",
  "tiktok_pixel",
  "cloudflare_web_analytics",
  "custom",
] as const;

export type AnalyticsScriptType = (typeof analyticsScriptTypes)[number];

/** A stored type as one the dashboard knows; anything else is the merchant's own code. */
export function scriptType(type: string): AnalyticsScriptType {
  return analyticsScriptTypes.includes(type as AnalyticsScriptType) ? (type as AnalyticsScriptType) : "custom";
}
