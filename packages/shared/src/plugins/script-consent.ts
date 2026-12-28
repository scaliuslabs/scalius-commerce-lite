/**
 * What an app may say a script of its own is for: `necessary` runs without
 * asking; anything else waits for its category, `marketing` when it says nothing.
 */
export const SCRIPT_CONSENTS = ["necessary", "analytics", "marketing"] as const;
export type ScriptConsent = (typeof SCRIPT_CONSENTS)[number];
/** What a script waits for; an unknown or missing answer is never read as harmless. */
export const scriptConsent = (value: unknown): ScriptConsent => (SCRIPT_CONSENTS.includes(value as ScriptConsent) ? value as ScriptConsent : "marketing");
