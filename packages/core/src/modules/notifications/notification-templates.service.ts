// Stored customer notification templates (the `notification_templates`
// settings document). Only the copy a merchant changed is stored.

import type { Database } from "@scalius/database/client";
import { ValidationError } from "@scalius/core/errors";
import { SettingsRevisionConflictError } from "../../settings-store";
import { notificationTemplatesDocument } from "./documents";
import type { MessageLanguage } from "./message-copy";
import type { TemplatedNotificationType } from "./notification-types";
import {
  TEMPLATE_LIMITS,
  defaultNotificationTemplates,
  findUnknownVariables,
  resolveNotificationTemplates,
  variablesForEvent,
  type EmailTemplate,
  type NotificationTemplateOverrides,
  type NotificationTemplates,
  type NotificationVariable,
  type SmsTemplate,
} from "./notification-templates";
import { TEMPLATED_NOTIFICATION_TYPES } from "./notification-types";
import { messageLanguageOf, readStoreLanguage, readStoreLocales } from "./store-messages";
import { formatNumber } from "@scalius/shared/locale-format";

/**
 * The templates in effect for a message: the merchant's changes over the
 * defaults of `language` (the store's unless the caller knows the buyer's),
 * and the merchant's version in the buyer's `locale` over those, field by
 * field through `translationChain()`.
 */
export async function getNotificationTemplates(
  db: Database,
  knownLanguage?: MessageLanguage,
  options: { locale?: string | null } = {},
): Promise<{ templates: NotificationTemplates; revision: number; language: MessageLanguage }> {
  const [{ value, revision }, language] = await Promise.all([
    notificationTemplatesDocument.readDetailed(db),
    knownLanguage ?? readStoreLanguage(db),
  ]);
  return { templates: resolveNotificationTemplates(value, language, options.locale), revision, language };
}

/** The editor's view of one language: its templates, and the store's languages to choose from. */
export interface NotificationTemplatesInLanguage {
  templates: NotificationTemplates;
  revision: number;
  /** The message copy (and email frame) of the language shown. */
  language: MessageLanguage;
  /** The language shown: null for the store's default language. */
  locale: string | null;
  defaultLocale: string;
  /** The store's languages (`store_languages`); a template has a version in each. */
  locales: Array<{ locale: string; published: boolean }>;
}

/** The locale a request names, when it is one of the store's other languages; null: the default. */
function otherLocale(locale: string | null | undefined, stored: { defaultLocale: string; locales: Array<{ locale: string }> }): string | null {
  return locale && locale !== stored.defaultLocale && stored.locales.some((each) => each.locale === locale) ? locale : null;
}

/** The templates as the editor shows them in one of the store's languages (the default when none or unknown). */
export async function getNotificationTemplatesInLanguage(db: Database, locale?: string | null): Promise<NotificationTemplatesInLanguage> {
  const [{ value, revision }, storeLanguage, stored] = await Promise.all([
    notificationTemplatesDocument.readDetailed(db),
    readStoreLanguage(db),
    readStoreLocales(db),
  ]);
  const shown = otherLocale(locale, stored);
  const language = shown ? messageLanguageOf({ language: storeLanguage }, shown) : storeLanguage;
  return {
    templates: resolveNotificationTemplates(value, language, shown),
    revision,
    language,
    locale: shown,
    defaultLocale: stored.defaultLocale,
    locales: stored.locales,
  };
}

type Issue = { path: Array<string | number>; message: string };

function checkText(
  issues: Issue[],
  path: Array<string | number>,
  value: string,
  max: number,
  event: TemplatedNotificationType,
): void {
  if (!value.trim()) {
    issues.push({ path, message: "Enter some text." });
    return;
  }
  if (value.length > max) {
    issues.push({ path, message: `Use ${formatNumber(max, "en")} characters or fewer.` });
    return;
  }
  const unknown = findUnknownVariables(value, event);
  if (unknown.length > 0) {
    const names = unknown.map((name) => `{{${name}}}`).join(", ");
    issues.push({
      path,
      message: unknown.length === 1
        ? `${names} isn't a variable this message can use.`
        : `${names} aren't variables this message can use.`,
    });
  }
}

/**
 * Saves one event's email and/or SMS copy. Copy equal to the default of the
 * store's language is not stored, so a later change to the default (or to the
 * checkout language) reaches this store too.
 */
export async function saveNotificationTemplate(
  db: Database,
  input: {
    event: TemplatedNotificationType;
    email?: EmailTemplate;
    sms?: SmsTemplate;
    /** One of the store's other languages: saves that language's version; absent, the default language's. */
    locale?: string | null;
  },
  options: { expectedRevision: number },
): Promise<{ templates: NotificationTemplates; revision: number; language: MessageLanguage }> {
  const { event } = input;
  const email = input.email && {
    subject: input.email.subject.replace(/[\r\n]+/g, " ").trim(),
    body: input.email.body.replace(/\r\n?/g, "\n").trim(),
  };
  const sms = input.sms && { body: input.sms.body.replace(/\r\n?/g, "\n").trim() };

  const issues: Issue[] = [];
  if (email) {
    checkText(issues, ["email", "subject"], email.subject, TEMPLATE_LIMITS.subject, event);
    checkText(issues, ["email", "body"], email.body, TEMPLATE_LIMITS.emailBody, event);
  }
  if (sms) checkText(issues, ["sms", "body"], sms.body, TEMPLATE_LIMITS.smsBody, event);
  if (issues.length > 0) throw new ValidationError(issues[0]!.message, { issues });

  const [current, language, stored] = await Promise.all([
    notificationTemplatesDocument.readDetailed(db).then((document) => document.value),
    readStoreLanguage(db),
    readStoreLocales(db),
  ]);
  const locale = otherLocale(input.locale, stored);
  if (input.locale && input.locale !== stored.defaultLocale && !locale) {
    throw new ValidationError("That isn't one of the store's languages.", { issues: [{ path: ["locale"], message: "Choose one of the store's languages." }] });
  }
  if (locale) {
    // Another language's version keeps only what differs from its fallback,
    // the default-language template (the merchant's, else the platform's).
    const shownLanguage = messageLanguageOf({ language }, locale);
    const fallback = resolveNotificationTemplates({ email: current.email, sms: current.sms }, shownLanguage);
    const languages = { ...current.languages };
    const version = { email: { ...languages[locale]?.email }, sms: { ...languages[locale]?.sms } };
    if (email) {
      const own = {
        ...(email.subject !== fallback.email[event].subject ? { subject: email.subject } : {}),
        ...(email.body !== fallback.email[event].body ? { body: email.body } : {}),
      };
      if (Object.keys(own).length > 0) version.email[event] = own;
      else delete version.email[event];
    }
    if (sms) {
      if (sms.body !== fallback.sms[event].body) version.sms[event] = { body: sms.body };
      else delete version.sms[event];
    }
    if (Object.keys(version.email).length + Object.keys(version.sms).length > 0) languages[locale] = version;
    else delete languages[locale];
    const { value, revision } = await notificationTemplatesDocument.write(
      db,
      { email: current.email, sms: current.sms, ...(Object.keys(languages).length > 0 ? { languages } : {}) },
      {},
      { expectedRevision: options.expectedRevision },
    );
    return { templates: resolveNotificationTemplates(value, shownLanguage, locale), revision, language: shownLanguage };
  }
  const defaults = defaultNotificationTemplates(language);
  const emailOverrides = { ...current.email };
  const smsOverrides = { ...current.sms };
  if (email) {
    const fallback = defaults.email[event];
    if (email.subject === fallback.subject && email.body === fallback.body) delete emailOverrides[event];
    else emailOverrides[event] = email;
  }
  if (sms) {
    if (sms.body === defaults.sms[event].body) delete smsOverrides[event];
    else smsOverrides[event] = sms;
  }

  const { value, revision } = await notificationTemplatesDocument.write(
    db,
    { email: emailOverrides, sms: smsOverrides, ...(current.languages ? { languages: current.languages } : {}) },
    {},
    { expectedRevision: options.expectedRevision },
  );
  return { templates: resolveNotificationTemplates(value, language), revision, language };
}

// ── One message's template in one language (the app API's resource) ────────

/** One customer message's template in one of the store's languages, as buyers receive it. */
export interface NotificationTemplateView {
  event: TemplatedNotificationType;
  /** The store language it is in (the default language's code for the merchant's main templates). */
  locale: string;
  email: EmailTemplate;
  sms: SmsTemplate;
  /**
   * Whether this language's own copy is stored: in the default language, the
   * merchant changed the platform's words; in another language, it has its
   * own version (otherwise each field falls back to the default language's).
   */
  customized: { email: boolean; sms: boolean };
  /** The `{{variables}}` this message may use. */
  variables: readonly NotificationVariable[];
  /** The templates document's revision: every template change advances it (an update's `expectedRevision`). */
  revision: number;
}

function templateViews(
  value: NotificationTemplateOverrides,
  revision: number,
  storeLanguage: MessageLanguage,
  stored: { defaultLocale: string; locales: Array<{ locale: string }> },
  locale: string,
  events: readonly TemplatedNotificationType[],
): NotificationTemplateView[] {
  const shown = otherLocale(locale, stored);
  const language = shown ? messageLanguageOf({ language: storeLanguage }, shown) : storeLanguage;
  const templates = resolveNotificationTemplates(value, language, shown);
  const own = shown ? value.languages?.[shown] : undefined;
  return events.map((event) => ({
    event,
    locale: shown ?? stored.defaultLocale,
    email: templates.email[event],
    sms: templates.sms[event],
    customized: shown
      ? { email: Object.keys(own?.email?.[event] ?? {}).length > 0, sms: Object.keys(own?.sms?.[event] ?? {}).length > 0 }
      : { email: value.email[event] !== undefined, sms: value.sms[event] !== undefined },
    variables: variablesForEvent(event),
    revision,
  }));
}

/**
 * Every message's template in each of the store's languages (or one), the
 * default language first, then by language and message. A language the
 * store does not have is refused (400).
 */
export async function listNotificationTemplateViews(db: Database, options: { locale?: string | null } = {}): Promise<NotificationTemplateView[]> {
  const [{ value, revision }, storeLanguage, stored] = await Promise.all([
    notificationTemplatesDocument.readDetailed(db, {}, { skipCache: true }),
    readStoreLanguage(db),
    readStoreLocales(db),
  ]);
  const all = [stored.defaultLocale, ...stored.locales.map((each) => each.locale).filter((locale) => locale !== stored.defaultLocale)];
  if (options.locale && !all.includes(options.locale)) {
    throw new ValidationError("That isn't one of the store's languages.", { issues: [{ path: ["locale"], message: "Choose one of the store's languages." }] });
  }
  return (options.locale ? [options.locale] : all)
    .flatMap((locale) => templateViews(value, revision, storeLanguage, stored, locale, TEMPLATED_NOTIFICATION_TYPES));
}

/** One message's template in one of the store's languages (the default when none is named). */
export async function getNotificationTemplateView(db: Database, event: TemplatedNotificationType, locale?: string | null): Promise<NotificationTemplateView> {
  const [{ value, revision }, storeLanguage, stored] = await Promise.all([
    notificationTemplatesDocument.readDetailed(db, {}, { skipCache: true }),
    readStoreLanguage(db),
    readStoreLocales(db),
  ]);
  if (locale && locale !== stored.defaultLocale && !otherLocale(locale, stored)) {
    throw new ValidationError("That isn't one of the store's languages.", { issues: [{ path: ["locale"], message: "Choose one of the store's languages." }] });
  }
  return templateViews(value, revision, storeLanguage, stored, locale ?? stored.defaultLocale, [event])[0]!;
}

/**
 * Changes one message's email and/or SMS wording in one language under the
 * revision read; a field left out keeps its current wording (the
 * language's own, else its fallback), so only what differs is stored.
 */
export async function updateNotificationTemplate(
  db: Database,
  input: {
    event: TemplatedNotificationType;
    locale?: string | null;
    email?: Partial<EmailTemplate>;
    sms?: Partial<SmsTemplate>;
  },
  options: { expectedRevision: number },
): Promise<NotificationTemplateView> {
  const current = await getNotificationTemplateView(db, input.event, input.locale);
  if (current.revision !== options.expectedRevision) {
    throw new SettingsRevisionConflictError(notificationTemplatesDocument.key, options.expectedRevision, current.revision);
  }
  await saveNotificationTemplate(db, {
    event: input.event,
    locale: input.locale,
    ...(input.email ? { email: { ...current.email, ...input.email } } : {}),
    ...(input.sms ? { sms: { ...current.sms, ...input.sms } } : {}),
  }, options);
  return getNotificationTemplateView(db, input.event, input.locale);
}
