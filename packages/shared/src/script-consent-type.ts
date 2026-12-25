// The question a merchant answers about their own code. Apart from
// `./tracking-consent`: the dashboard's list of scripts asks only this.

/** What the merchant says their own code is for: what a buyer must allow before it loads. */
export const SCRIPT_CONSENT_TYPES = ["necessary", "analytics", "marketing"] as const;
export type ScriptConsentType = (typeof SCRIPT_CONSENT_TYPES)[number];

/** Whether the merchant must still say what a script is for: custom code, whose text says nothing reliable. */
export function scriptNeedsConsentType(script: { type: string; consentType?: string | null }): boolean {
  return script.type.trim().toLowerCase() === "custom" && !SCRIPT_CONSENT_TYPES.includes(script.consentType as ScriptConsentType);
}
