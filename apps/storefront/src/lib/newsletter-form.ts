import { type MARKETING_CONTACT_CHANNELS, newsletterMarketingConsentText } from "@scalius/shared/customer-marketing";
// The newsletter signup form's model, shared by the homepage section, the
// newsletter-grey footer and the /newsletter page: which fields it asks for
// (the theme's newsletter section settings, else phone + optional e-mail),
// its words in the store's language, and where it posts. The form is a plain
// POST to the storefront endpoint (works without JavaScript); the endpoint
// answers a 303 to /newsletter with a status flag, or JSON for the script.
import type {
  StorefrontNewsletterEmailField,
  StorefrontSection,
  StorefrontSectionOf,
} from "@scalius/shared/storefront-theme";
import {
  isNewsletterStatus,
  newsletterCopy,
  type NewsletterCopy,
  type NewsletterLanguage,
  type NewsletterStatus,
} from "@/lib/newsletter-copy";
import { setRetryAt } from "@/lib/rate-limit-wait";

export const NEWSLETTER_SUBSCRIBE_ENDPOINT = "/api/newsletter/subscribe";
/** The country the form's page reads a bare number in (`pagePhoneCountry`). */
export const NEWSLETTER_PHONE_COUNTRY_FIELD = "phoneCountry";
export const NEWSLETTER_RESULT_PATH = "/newsletter";
export const NEWSLETTER_CONFIRM_PATH = "/newsletter/confirm";
export const NEWSLETTER_UNSUBSCRIBE_PATH = "/newsletter/unsubscribe";

type NewsletterSettings = StorefrontSectionOf<"newsletter">["settings"];

type NewsletterChannel = (typeof MARKETING_CONTACT_CHANNELS)[number];

export interface NewsletterFormModel {
  language: NewsletterLanguage;
  copy: NewsletterCopy;
  heading: string;
  text: string;
  buttonLabel: string;
  /** The channels the form signs up for: only those the store can send by, each taken when its contact is filled in. The phone is asked for when one of them needs it. */
  channels: readonly NewsletterChannel[];
  /** How the form asks for the e-mail. */
  email: StorefrontNewsletterEmailField;
  /** The consent line under the form (the channels it subscribes). */
  consentLine: string;
}

/** The first newsletter section on the theme's homepage: the store's signup settings. */
export function themeNewsletterSettings(sections: readonly StorefrontSection[]): NewsletterSettings | null {
  const section = sections.find((each) => each.type === "newsletter");
  return section?.type === "newsletter" ? section.settings : null;
}

/**
 * The form for these settings (none: phone and an optional e-mail) in the store's language. SMS is offered only while
 * the store `sendsSms`; a form left with no channel for a phone asks for the e-mail alone.
 */
export function newsletterFormModel(
  settings: Partial<NewsletterSettings> | null | undefined,
  language: NewsletterLanguage,
  sendsSms: boolean,
): NewsletterFormModel {
  const copy = newsletterCopy(language);
  const phoneChannels: NewsletterChannel[] = [...(sendsSms ? ["sms" as const] : []), ...(settings?.whatsapp === true ? ["whatsapp" as const] : [])];
  const email = phoneChannels.length === 0 ? "required" : settings?.email ?? "optional";
  const channels = [...phoneChannels.filter((channel) => channel === "sms"), ...(email === "hidden" ? [] : ["email" as const]), ...phoneChannels.filter((channel) => channel === "whatsapp")];
  return {
    language,
    copy,
    heading: settings?.heading?.trim() || copy.heading,
    text: settings?.text?.trim() || copy.text,
    buttonLabel: settings?.buttonLabel?.trim() || copy.button,
    email,
    channels,
    consentLine: newsletterMarketingConsentText(language, channels),
  };
}

/** Where a form post lands: the result page with only the outcome (and a rate limit's end) in the URL. */
export function newsletterResultPath(status: NewsletterStatus, retryAfterSeconds?: number): string {
  const url = setRetryAt(new URL(`${NEWSLETTER_RESULT_PATH}?${new URLSearchParams({ status })}`, "https://storefront.invalid"), status === "rate_limited" ? retryAfterSeconds : undefined);
  return `${url.pathname}${url.search}`;
}

export function readNewsletterStatus(search: URLSearchParams): NewsletterStatus | null {
  const status = search.get("status");
  return isNewsletterStatus(status) ? status : null;
}
