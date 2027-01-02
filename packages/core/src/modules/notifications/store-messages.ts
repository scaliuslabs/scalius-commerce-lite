// Store identity for buyer and staff messages (name, logo, language) and the
// one-time-code message built from it.
import { safeBatch, type Database } from "@scalius/database/client";
import { marketCountries, marketPresences, media, orders, storeLanguages, themeSettings } from "@scalius/database/schema";
import { checkoutLanguageBaseCode } from "@scalius/shared/checkout-language";
import { escapeHtml } from "@scalius/shared/html-escape";
import { formatOrderNumberIn } from "@scalius/shared/order-utils";
import { baseLanguage } from "@scalius/shared/locale-format";
import { DELIVERY_HIERARCHY_COUNTRY, isMarketSubfolder, presenceCountry } from "@scalius/shared/markets";
import { readerFormat, type ReaderLocale } from "@scalius/shared/reader-format";
import { normalizeStorefrontOrigin } from "@scalius/shared/storefront-url";
import { presenceLocale, translationChain } from "@scalius/shared/translations";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { storedObjectKeyUrl } from "../../integrations/storage";
import { businessDocument, type BusinessInfo, storeDisplayName } from "../settings";
import { platformDocument } from "../platform";
import { rememberSettingsDocuments, selectSettingsDocuments } from "../../settings-store";
import { qualifiedColumn } from "../../utils/qualified-column";
import { MESSAGE_COPY, type MessageCopy, type MessageLanguage } from "./message-copy";
import { storeHeaderHtml, unlinked, type EmailStore } from "./notification-templates";

export interface StoreIdentity extends EmailStore {
  /** Bangla when the store default language is Bangla, else English. */
  language: MessageLanguage;
  /** The language and country of the store's own pages: its numbers, money and dates (`readerFormat`). */
  reader: ReaderLocale;
  business: BusinessInfo;
  /** True when no business name is set and `name` is the Store URL's host. */
  nameFromAddress: boolean;
}

/** Only the store's display name, for staff emails. A failed read returns null: the email still goes, unbranded. */
export async function readStoreName(db: Database): Promise<string | null> {
  try {
    const rows = await selectSettingsDocuments(db, [businessDocument, platformDocument]);
    const [business, platform] = await Promise.all([businessDocument.fromRows(rows), platformDocument.fromRows(rows)]);
    return storeDisplayName(business.value, platform.value.storefrontUrl);
  } catch {
    return null;
  }
}

function selectStoreLanguage(db: Database) {
  return db.select({
    locale: marketPresences.locale,
    // The store's own country, as its pages take it (`homeCountry`).
    country: sql<string | null>`(SELECT home.country_code FROM ${marketCountries} AS home
      WHERE home.market_id = ${qualifiedColumn(marketPresences.marketId)} ORDER BY home.country_code = ${DELIVERY_HIERARCHY_COUNTRY} DESC, home.country_code LIMIT 1)`,
  }).from(marketPresences)
    .where(and(eq(marketPresences.kind, "subfolder"), eq(marketPresences.value, "")))
    .limit(1);
}

type StoreLanguageRow = Awaited<ReturnType<typeof selectStoreLanguage>>[number];

/** The language and country the store itself writes numbers in: its root presence's. */
const readerOf = (rows: readonly StoreLanguageRow[]): ReaderLocale => ({ language: baseLanguage(rows[0]?.locale ?? "en"), region: rows[0]?.country ?? null });

function languageOf(rows: ReadonlyArray<{ locale: string | null }>): MessageLanguage {
  return checkoutLanguageBaseCode(rows[0]?.locale) === "bn" ? "bn" : "en";
}

/** Bangla when the store default language (the root presence's, MARKETS-DESIGN D9) is Bangla, else English. */
export async function readStoreLanguage(db: Database): Promise<MessageLanguage> {
  return languageOf(await selectStoreLanguage(db));
}

/** The languages a buyer message is written in (`MESSAGE_COPY`). */
const MESSAGE_LANGUAGES: readonly MessageLanguage[] = ["en", "bn"];

/** Where a buyer's message speaks from: its language and the storefront path its links start with. */
export interface BuyerMessageScope {
  /** The words' language. */
  language: MessageLanguage;
  /** Whose numbers, money and dates it writes (`readerFormat`): the page's the buyer was on, also where the words fall back. */
  reader: ReaderLocale;
  /** The presence's path (`/bn`), or "" at the root. */
  path: string;
  /** The presence's locale (`bn`), for the merchant's template in it; null at the root. */
  locale: string | null;
}

/**
 * The language and links of a message to a buyer who ordered (or wrote, or
 * subscribed) on `presence`: the presence's language through the one
 * fallback chain (`translationChain`: the page locale, then the store
 * default), and links into that presence. Without a presence (the root, a
 * staff order, an older order) it is the store's default language at the root.
 */
export function buyerMessageScope(store: Pick<StoreIdentity, "language" | "reader">, presence: string | null | undefined): BuyerMessageScope {
  const scoped = isMarketSubfolder(presence) ? presence : null;
  const locale = scoped ? presenceLocale(scoped) : null;
  const reader = scoped && locale ? { language: locale, region: presenceCountry(scoped) } : store.reader;
  return { language: messageLanguageOf(store, locale), reader, path: scoped ? `/${scoped}` : "", locale };
}

/** The message copy a locale reads (`MESSAGE_COPY`), through `translationChain`: the locale, then the store's. */
export function messageLanguageOf(store: Pick<StoreIdentity, "language">, locale: string | null | undefined): MessageLanguage {
  const chain = translationChain(
    MESSAGE_LANGUAGES.map((each) => ({ locale: each, marketId: null, fields: {} })),
    { locale: locale || store.language, marketId: null, defaultLocale: store.language },
  );
  return (chain[0]?.locale as MessageLanguage | undefined) ?? store.language;
}

/** The store's languages (the one list, `store_languages`) and its default locale (the root presence's). */
export async function readStoreLocales(db: Database): Promise<{ defaultLocale: string; locales: Array<{ locale: string; published: boolean }> }> {
  const [rootRows, languageRows] = await safeBatch(db, [
    selectStoreLanguage(db),
    db.select({ locale: storeLanguages.locale, published: storeLanguages.published }).from(storeLanguages).orderBy(storeLanguages.locale),
  ]) as [Array<{ locale: string | null }>, Array<{ locale: string; published: boolean | number }>];
  const defaultLocale = checkoutLanguageBaseCode(rootRows[0]?.locale) || "en";
  return { defaultLocale, locales: languageRows.map((row) => ({ locale: row.locale, published: Boolean(row.published) })) };
}

/**
 * The scope of a message about an order (`buyerMessageScope` of the order's
 * presence), read in one round trip with the store's language. Without an
 * order, the store's language at the root.
 */
export async function readOrderMessageScope(db: Database, orderId: string | null): Promise<BuyerMessageScope & { presence: string | null; storeLanguage: MessageLanguage; storeCountry: string | null }> {
  const [languageRows, orderRows] = await safeBatch(db, [
    selectStoreLanguage(db),
    db.select({ presence: orders.presence }).from(orders).where(eq(orders.id, orderId ?? "")).limit(1),
  ]) as [StoreLanguageRow[], Array<{ presence: string | null }>];
  const storeLanguage = languageOf(languageRows);
  const presence = orderId ? orderRows[0]?.presence ?? null : null;
  const reader = readerOf(languageRows);
  return { ...buyerMessageScope({ language: storeLanguage, reader }, presence), presence, storeLanguage, storeCountry: reader.region };
}

/**
 * An absolute storefront link in the buyer's presence: the Store URL's
 * origin, the presence's path (`/bn`), then `path`. Null when the Store URL
 * is not an absolute http(s) address. Every buyer message's link (order
 * pages, downloads, reviews, gift-card balance) is built here.
 */
export function buyerStorefrontLink(storefrontUrl: string | null | undefined, presence: string | null | undefined, path: string): string | null {
  const origin = normalizeStorefrontOrigin(storefrontUrl);
  if (!origin) return null;
  const scoped = isMarketSubfolder(presence) ? `/${presence}` : "";
  return `${origin}${scoped}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * What a message takes from the live theme: its button colour, and its logo as
 * the original upload (mail clients get the file as uploaded, not a WebP
 * rendition). No row while the store has published no theme.
 */
function selectPublishedLook(db: Database) {
  return db.select({
    accent: sql<string | null>`json_extract(${themeSettings.colors}, '$.tokens.colors.primary')`,
    objectKey: media.objectKey,
    kind: media.kind,
  }).from(themeSettings).leftJoin(media, and(
    sql`${media.id} = json_extract(${themeSettings.colors}, '$.brand.logo')`,
    notInArray(media.status, ["deleting", "deleted"]),
  )).where(eq(themeSettings.id, "default")).limit(1);
}

const RUN_IDENTITY = Symbol("scalius.runStoreIdentity");

/** What a run's first message read of the store, for its later ones. */
interface RunStoreIdentity {
  results?: readonly unknown[];
}

const runIdentityOf = (db: Database | undefined) => (db as unknown as { [RUN_IDENTITY]?: RunStoreIdentity } | undefined)?.[RUN_IDENTITY];

/**
 * A handle for one run that sends many messages: they all speak for one
 * store, so its identity is read with the first and shared by the rest. What
 * may change between two messages (a blocked provider, a template) is still
 * read for each (`withScopedReads`).
 */
export function withRunStoreIdentity(db: Database): Database {
  return Object.create(db, { [RUN_IDENTITY]: { value: {} satisfies RunStoreIdentity } }) as Database;
}

/** The statements a store identity is read from, for a caller's own batch (`resolveStoreIdentity`); none once the run holds it. */
export function storeIdentityStatements(db: Database) {
  if (runIdentityOf(db)?.results) return [];
  return [
    selectSettingsDocuments(db, [businessDocument, platformDocument]),
    selectPublishedLook(db),
    selectStoreLanguage(db),
  ];
}

/**
 * The store identity from the results of `storeIdentityStatements`, in order.
 * With `db`, a scoped handle keeps the documents it read (`withScopedReads`)
 * and a run keeps them all (`withRunStoreIdentity`).
 */
export async function resolveStoreIdentity(results: readonly unknown[], db?: Database): Promise<StoreIdentity> {
  const run = runIdentityOf(db);
  if (run && results.length > 0) run.results = results;
  const [rows, lookRows, languageRows] = (run?.results ?? results) as [
    Awaited<ReturnType<typeof selectSettingsDocuments>>,
    Array<{ accent: string | null; objectKey: string | null; kind: string | null }>,
    StoreLanguageRow[],
  ];
  if (db) rememberSettingsDocuments(db, [businessDocument, platformDocument], rows);
  const [business, platform] = await Promise.all([
    businessDocument.fromRows(rows),
    platformDocument.fromRows(rows),
  ]);
  const look = lookRows[0];
  const logo = look?.kind === "image" ? look.objectKey : null;
  const name = storeDisplayName(business.value, platform.value.storefrontUrl);
  const logoUrl = logo ? storedObjectKeyUrl(logo, { source: "store logo", publicUrl: platform.value.mediaUrl.trim() || undefined }) : null;
  return {
    name,
    // Messages leave the request (queues, cron): the Platform media URL makes the logo absolute.
    logoUrl: logoUrl === null ? null : absoluteHttpUrl(logoUrl),
    accent: look?.accent ?? null,
    language: languageOf(languageRows),
    reader: readerOf(languageRows),
    business: business.value,
    nameFromAddress: name !== null && !storeDisplayName(business.value, ""),
  };
}

/** The store's name, logo and message language: one round trip. */
export async function readStoreIdentity(db: Database): Promise<StoreIdentity> {
  const statements = storeIdentityStatements(db);
  return resolveStoreIdentity(statements.length > 0 ? await safeBatch(db, statements) : [], db);
}

/**
 * Who writes the store's papers (an invoice, a purchase order): its details,
 * with the theme's logo where it chose none of its own for them, the theme's
 * colour, and the country whose dates and digits it writes.
 */
export async function readLetterhead(db: Database): Promise<{ business: BusinessInfo; accent: string | null; country: string | null }> {
  const { business, logoUrl, accent, reader } = await readStoreIdentity(db);
  return { business: business.invoiceLogoUrl ? business : { ...business, invoiceLogoUrl: logoUrl ?? "" }, accent, country: reader.region };
}

/** What an app is told of the store: its name and message language, not its logo or colours. One round trip. */
export async function readStoreNameAndLanguage(db: Database): Promise<Pick<StoreIdentity, "name" | "language">> {
  const [rows, languageRows] = await safeBatch(db, [
    selectSettingsDocuments(db, [businessDocument, platformDocument]),
    selectStoreLanguage(db),
  ]) as [Awaited<ReturnType<typeof selectSettingsDocuments>>, Array<{ locale: string | null }>];
  const [business, platform] = await Promise.all([businessDocument.fromRows(rows), platformDocument.fromRows(rows)]);
  return { name: storeDisplayName(business.value, platform.value.storefrontUrl), language: languageOf(languageRows) };
}

function absoluteHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * One code message for every buyer code purpose. Sign-in and sign-up share one
 * flow and one wording; payment recovery and order lookup name their action.
 */
export function composeAuthOtpMessage(
  store: Pick<StoreIdentity, "name" | "logoUrl" | "language" | "reader">,
  input: { purpose: string | undefined; code: string; name: string; orderNumber?: number | null; maskedPhone?: string | null },
) {
  const copy = MESSAGE_COPY[store.language];
  if (input.purpose === "phone_changed") return composePhoneChangedNotice(store, copy, input.name, input.maskedPhone ?? "");
  if (input.purpose === "phone_change") return composePhoneChangeCode(store, copy, input.code, input.name, input.maskedPhone ?? "");
  const intro = copy.otp.intro[
    input.purpose === "order_payment_recovery" || input.purpose === "order_lookup" ? input.purpose : "sign_in"
  ](store.name, input.orderNumber ? formatOrderNumberIn(input.orderNumber, "", readerFormat(store.reader).locale) : null);
  const greeting = copy.greeting(unlinked(input.name.trim()));
  const subject = copy.otp.subject(input.code, store.name).replace(/[\r\n]+/g, " ");
  const html = `<!doctype html><html lang="${store.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#ffffff;">
<div role="main" style="max-width:560px;margin:0 auto;padding:24px 20px;overflow-wrap:anywhere;background:#ffffff;color:#202124;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;">
${storeHeaderHtml(store)}
<p style="margin:0 0 8px;">${escapeHtml(greeting)}</p><p style="margin:0 0 24px;">${escapeHtml(intro)}</p>
<p style="margin:0 0 24px;padding:20px;background:#f1f3f4;border-radius:8px;text-align:center;font-size:32px;font-weight:700;letter-spacing:8px;font-family:'Courier New',monospace;">${escapeHtml(input.code)}</p>
<p style="margin:0 0 8px;">${escapeHtml(copy.otp.expires)}</p>
<p style="margin:0;color:#5f6368;font-size:14px;">${escapeHtml(copy.otp.ignore)}</p>
</div></body></html>`;
  return {
    subject,
    html,
    text: [store.name, greeting, intro, input.code, copy.otp.expires, copy.otp.ignore].filter(Boolean).join("\n\n"),
    sms: copy.otp.sms(input.code, store.name),
    fromName: store.name ?? undefined,
  };
}

function plainEmail(store: Pick<StoreIdentity, "name" | "logoUrl" | "language" | "reader">, subject: string, paragraphs: string[], code: string | null): string {
  return `<!doctype html><html lang="${store.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#ffffff;">
<div role="main" style="max-width:560px;margin:0 auto;padding:24px 20px;overflow-wrap:anywhere;background:#ffffff;color:#202124;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;">
${storeHeaderHtml(store)}
${paragraphs.map((text, index) => `<p style="margin:0 0 ${index === paragraphs.length - 1 ? 0 : 16}px;">${escapeHtml(text)}</p>`).join("\n")}
${code ? `<p style="margin:16px 0 0;padding:20px;background:#f1f3f4;border-radius:8px;text-align:center;font-size:32px;font-weight:700;letter-spacing:8px;font-family:'Courier New',monospace;">${escapeHtml(code)}</p>` : ""}
</div></body></html>`;
}

/** A phone change's code: names the new number's last digits and says not to share it. Never a sign-in wording. */
function composePhoneChangeCode(store: Pick<StoreIdentity, "name" | "logoUrl" | "language" | "reader">, copy: MessageCopy, code: string, name: string, phone: string) {
  const subject = copy.otp.phoneChange.subject(code, store.name).replace(/[\r\n]+/g, " ");
  const greeting = copy.greeting(unlinked(name.trim()));
  const intro = copy.otp.phoneChange.intro(store.name, phone);
  return {
    subject,
    html: plainEmail(store, subject, [greeting, intro, copy.otp.expires, copy.otp.phoneChange.warning], code),
    text: [store.name, greeting, intro, code, copy.otp.expires, copy.otp.phoneChange.warning].filter(Boolean).join("\n\n"),
    sms: copy.otp.phoneChange.sms(code, store.name, phone),
    fromName: store.name ?? undefined,
  };
}

/** The notice that the sign-in phone changed: no code. */
function composePhoneChangedNotice(store: Pick<StoreIdentity, "name" | "logoUrl" | "language" | "reader">, copy: MessageCopy, name: string, phone: string) {
  const subject = copy.otp.phoneChanged.subject(store.name).replace(/[\r\n]+/g, " ");
  const greeting = copy.greeting(unlinked(name.trim()));
  const body = copy.otp.phoneChanged.body(store.name, phone);
  return {
    subject,
    html: plainEmail(store, subject, [greeting, body], null),
    text: [store.name, greeting, body].filter(Boolean).join("\n\n"),
    sms: copy.otp.phoneChanged.sms(store.name, phone),
    fromName: store.name ?? undefined,
  };
}
