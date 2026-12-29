// Independent optional channel choices survive both hydrated and plain form posts.
import { MARKETING_CONTACT_CHANNELS, type MarketingConsentSettings } from "@scalius/shared/customer-marketing";
import type { CheckoutConfig } from "@/lib/api/checkout";
export const MARKETING_CONSENT_FIELD = "marketingConsent";
type ContactChannel = MarketingConsentSettings["checkout"]["channels"][number];
export interface MarketingConsentCheckbox { label: string; language: "en" | "bn"; channels: ContactChannel[] }
export function marketingConsentCheckbox(config: Pick<CheckoutConfig, "marketingConsent"> | null | undefined, languageCode: unknown): MarketingConsentCheckbox | null {
  const consent = config?.marketingConsent;
  if (!consent?.enabled || consent.channels.length === 0) return null;
  const language = typeof languageCode === "string" && /^bn(?:$|[-_])/i.test(languageCode.trim()) ? "bn" : "en";
  const label = consent.label[language]?.trim() || consent.label.en?.trim() || "";
  return label ? { label, language: label === consent.label[language]?.trim() ? language : "en", channels: MARKETING_CONTACT_CHANNELS.filter((channel) => consent.channels.includes(channel)) } : null;
}
/** The box's value: the language of its words, then the ways it names ("bn sms email"). What it says is what is kept. */
export const marketingConsentValue = ({ language, channels }: Pick<MarketingConsentCheckbox, "language" | "channels">): string => [language, ...channels].join(" ");
export function marketingConsentOrderField(input: unknown): { marketingConsent?: { language: "en" | "bn"; channels: ContactChannel[] } } {
  if (!input || typeof input !== "object") return {};
  const value = input instanceof FormData ? input.get(MARKETING_CONSENT_FIELD) : (input as Record<string, unknown>)[MARKETING_CONSENT_FIELD];
  const [language, ...named] = typeof value === "string" ? value.split(" ") : [];
  const channels = MARKETING_CONTACT_CHANNELS.filter((channel) => named.includes(channel));
  return (language === "en" || language === "bn") && channels.length > 0 ? { marketingConsent: { language, channels } } : {};
}
export function marketingConsentFormValues(input: unknown): Record<string, string> {
  const consent = marketingConsentOrderField(input).marketingConsent;
  return consent ? { [MARKETING_CONSENT_FIELD]: marketingConsentValue(consent) } : {};
}
