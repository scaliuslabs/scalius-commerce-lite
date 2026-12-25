// The store's languages (MARKETS-DESIGN D9; Shopify's Settings → Languages):
// one list, `store_languages`. The default language is the backup market's
// root presence locale; a presence names a store language, and only a
// published language's presences are served. The database keeps the rules
// (STORE_LANGUAGE_REQUIRED, STORE_LANGUAGE_DEFAULT_REQUIRED,
// STORE_LANGUAGE_IN_USE); this service turns them into merchant-facing errors.
import { and, asc, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { BACKUP_MARKET_ID, checkoutLanguages, marketPresences, storeLanguages, translations } from "@scalius/database/schema";
import { buildBatchGuard, isBatchGuardError, safeBatch, isDatabaseError, type Database } from "@scalius/database/client";
import { MAX_STORE_LANGUAGES, isStoreLocale } from "@scalius/shared/translations";
import { AppError, ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { removedNamesStatements } from "../../search";

type SQLiteBatchItem = BatchItem<"sqlite">;

/** At most this many languages, published or not. */
export const MAX_STORE_LANGUAGE_ROWS = 50;

export interface StoreLanguage {
  locale: string;
  published: boolean;
  /** The default language: the root presence's (the backup market at the store's own URL). */
  isDefault: boolean;
  /** The subfolders that show pages in it (`en-in`; the root is `''`). */
  presences: string[];
  /**
   * The web addresses buyers read it at now (`''` is the store's own): none
   * while unpublished, else its presences and `/<locale>`, which the store
   * serves in every published language its own market has no other address for
   * (`languageSubfolderServedSql`).
   */
  livePaths: string[];
  /** How many resources have a translation in it (every market). */
  translatedResources: number;
}

function languageInUse(): ConflictError {
  return new ConflictError("A market's web address uses this language. Change that market's language first.");
}

export function storeLanguageWriteError(error: unknown): unknown {
  if (error instanceof AppError) return error;
  if (isBatchGuardError(error, "STORE_LANGUAGE_TOTAL_LIMIT")) return new ValidationError(`A store has at most ${MAX_STORE_LANGUAGE_ROWS} languages. Remove one you don't use first.`);
  if (isBatchGuardError(error, "STORE_LANGUAGE_PUBLISHED_LIMIT")) return new ValidationError(`A store publishes at most ${MAX_STORE_LANGUAGES} languages. Unpublish one first.`);
  if (isBatchGuardError(error, "STORE_LANGUAGE_IN_USE")) return languageInUse();
  if (isBatchGuardError(error, "STORE_LANGUAGE_DEFAULT_REQUIRED")) return new ValidationError("The default language is always published. Choose another default language first.");
  if (isBatchGuardError(error, "STORE_LANGUAGE_REQUIRED")) return new ValidationError("Add the language to the store and publish it first.");
  if (isDatabaseError(error, "unique", ["store_languages_pkey", "store_languages.locale"])) return new ConflictError("The store already has this language.");
  return error;
}

function cleanLocale(locale: string): string {
  const value = locale.trim().toLowerCase();
  if (!isStoreLocale(value)) throw new ValidationError("Choose a language by its two-letter code, such as bn or en.");
  return value;
}

/** Every store language, the default first, then by code. */
export async function listStoreLanguages(db: Database): Promise<StoreLanguage[]> {
  const [languageRows, presenceRows, countRows] = await Promise.all([
    db.select({ locale: storeLanguages.locale, published: storeLanguages.published }).from(storeLanguages).orderBy(asc(storeLanguages.locale)),
    db.select({ value: marketPresences.value, locale: marketPresences.locale, marketId: marketPresences.marketId }).from(marketPresences)
      .where(eq(marketPresences.kind, "subfolder")).orderBy(asc(marketPresences.value)),
    db.select({
      locale: translations.locale,
      count: sql<number>`count(DISTINCT ${translations.resourceType} || ':' || ${translations.resourceId})`,
    }).from(translations).groupBy(translations.locale),
  ]);
  const defaultLocale = presenceRows.find((row) => row.value === "")?.locale ?? null;
  return languageRows.map((row) => {
    const own = presenceRows.filter((presence) => presence.locale === row.locale);
    const presences = own.map((presence) => presence.value);
    const subfolder = own.some((presence) => presence.marketId === BACKUP_MARKET_ID) ? [] : [row.locale];
    return {
      locale: row.locale,
      published: Boolean(row.published),
      isDefault: row.locale === defaultLocale,
      presences,
      livePaths: row.published ? [...new Set([...presences, ...subfolder])] : [],
      translatedResources: Number(countRows.find((count) => count.locale === row.locale)?.count ?? 0),
    };
  }).sort((left, right) => Number(right.isDefault) - Number(left.isDefault) || (left.locale < right.locale ? -1 : 1));
}

/** The default language: the root presence's locale ("en" before any market exists). */
export async function readDefaultStoreLanguage(db: Database): Promise<string> {
  const row = await db.select({ locale: marketPresences.locale }).from(marketPresences)
    .where(and(eq(marketPresences.kind, "subfolder"), eq(marketPresences.value, "")))
    .get();
  return row?.locale ?? "en";
}

/** One store language; a 404 when the store has none by that code. */
export async function getStoreLanguage(db: Database, locale: string): Promise<StoreLanguage> {
  const language = (await listStoreLanguages(db)).find((each) => each.locale === locale);
  if (!language) throw new NotFoundError("The store has no such language.");
  return language;
}

/** Guards and their write must share one transaction; a preflight count cannot enforce a cap. */
function languageLimitGuards(db: Database, locale: string, publish: boolean): SQLiteBatchItem[] {
  return [
    buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${storeLanguages} WHERE ${storeLanguages.locale} = ${locale})
      OR (SELECT count(*) FROM ${storeLanguages}) < ${MAX_STORE_LANGUAGE_ROWS}`, "STORE_LANGUAGE_TOTAL_LIMIT"),
    ...(publish ? [buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${storeLanguages} WHERE ${storeLanguages.locale} = ${locale} AND ${storeLanguages.published} = 1)
      OR (SELECT count(*) FROM ${storeLanguages} WHERE ${storeLanguages.published} = 1) < ${MAX_STORE_LANGUAGES}`, "STORE_LANGUAGE_PUBLISHED_LIMIT")] : []),
  ];
}

/** Adds a language (unpublished unless asked): translate first, then publish. */
export async function addStoreLanguage(db: Database, input: { locale: string; published?: boolean }): Promise<StoreLanguage> {
  const locale = cleanLocale(input.locale);
  try {
    await safeBatch(db, [
      ...languageLimitGuards(db, locale, input.published === true),
      db.insert(storeLanguages).values({ locale, published: input.published === true }),
    ] as never);
  } catch (error) {
    throw storeLanguageWriteError(error);
  }
  return getStoreLanguage(db, locale);
}

/** Publishes or unpublishes a language. Its presences are served only while it is published. */
export async function setStoreLanguagePublished(db: Database, locale: string, published: boolean): Promise<StoreLanguage> {
  const current = await getStoreLanguage(db, cleanLocale(locale));
  if (current.published === published) return current;
  try {
    await safeBatch(db, [
      ...languageLimitGuards(db, current.locale, published),
      db.update(storeLanguages).set({ published, updatedAt: sql`unixepoch()` })
        .where(eq(storeLanguages.locale, current.locale)),
    ] as never);
  } catch (error) {
    throw storeLanguageWriteError(error);
  }
  return getStoreLanguage(db, current.locale);
}

/** Removes a language with its translations and localized handles. A market's web address must not use it. */
export async function removeStoreLanguage(db: Database, locale: string): Promise<void> {
  const current = await getStoreLanguage(db, cleanLocale(locale));
  if (current.presences.length > 0) throw languageInUse();
  try {
    // Its translations go with it, and search forgets their names in the same batch.
    await safeBatch(db, [
      ...removedNamesStatements(db, { locale: current.locale }),
      db.delete(storeLanguages).where(eq(storeLanguages.locale, current.locale)),
    ] as never);
  } catch (error) {
    throw storeLanguageWriteError(error);
  }
}

/**
 * Makes a language the default: the root presence's locale (published if it
 * was not). The checkout copy buyers read at the root follows: the copy of
 * that language, preferring the one in use at checkout (`is_active` moves to
 * it when one exists).
 */
export async function setDefaultStoreLanguage(db: Database, locale: string): Promise<StoreLanguage> {
  const current = await getStoreLanguage(db, cleanLocale(locale));
  if (current.isDefault) return current;
  try {
    await safeBatch(db, [
      ...ensureStoreLanguageWrites(db, [current.locale], { publish: true }),
      db.update(marketPresences).set({ locale: current.locale })
        .where(and(eq(marketPresences.marketId, BACKUP_MARKET_ID), eq(marketPresences.kind, "subfolder"), eq(marketPresences.value, ""))),
      ...checkoutCopyFollowsDefaultWrites(db, current.locale),
    ] as never);
  } catch (error) {
    throw storeLanguageWriteError(error);
  }
  return getStoreLanguage(db, current.locale);
}

/**
 * Makes languages available to a presence in its transaction. Draft presences
 * add unpublished languages; only an explicit publish promotes one. Existing
 * published languages stay published. Both caps include earlier writes in this batch.
 */
export function ensureStoreLanguageWrites(db: Database, locales: readonly string[], options: { publish?: boolean } = {}): SQLiteBatchItem[] {
  return [...new Set(locales.map(cleanLocale))].flatMap((locale) => {
    const publish = options.publish === true;
    const insert = db.insert(storeLanguages).values({ locale, published: publish });
    return [
      ...languageLimitGuards(db, locale, publish),
      (publish
        ? insert.onConflictDoUpdate({ target: storeLanguages.locale, set: { published: true, updatedAt: sql`unixepoch()` } })
        : insert.onConflictDoNothing({ target: storeLanguages.locale })) as unknown as SQLiteBatchItem,
    ];
  });
}

/**
 * The checkout copy in use (`is_active`) moves to the new default language's
 * copy, when the store has one; otherwise it stays (the read picks the copy
 * by language first, so the root shows the default language's copy anyway).
 */
export function checkoutCopyFollowsDefaultWrites(db: Database, locale: string): SQLiteBatchItem[] {
  const hasCopy = sql`EXISTS (SELECT 1 FROM ${checkoutLanguages} AS default_copy WHERE default_copy.deleted_at IS NULL AND lower(substr(default_copy.code, 1, 2)) = ${locale})`;
  return [
    db.update(checkoutLanguages).set({ isActive: false })
      .where(and(eq(checkoutLanguages.isActive, true), hasCopy)) as unknown as SQLiteBatchItem,
    db.update(checkoutLanguages).set({ isActive: true })
      .where(sql`${checkoutLanguages.id} = (SELECT chosen_copy.id FROM ${checkoutLanguages} AS chosen_copy
        WHERE chosen_copy.deleted_at IS NULL AND lower(substr(chosen_copy.code, 1, 2)) = ${locale}
        ORDER BY chosen_copy.is_default DESC, chosen_copy.id LIMIT 1)`) as unknown as SQLiteBatchItem,
  ];
}

/**
 * The checkout copy put in use (`is_active`, Settings → Checkout languages)
 * is the default language's copy, so its language becomes the default
 * language (published, at the root): the writes that follow it, none for a
 * code that names no two-letter language.
 */
export function defaultLanguageFollowsCopyWrites(db: Database, code: string): SQLiteBatchItem[] {
  const locale = code.trim().toLowerCase().slice(0, 2);
  if (!isStoreLocale(locale)) return [];
  return [
    ...ensureStoreLanguageWrites(db, [locale], { publish: true }),
    db.update(marketPresences).set({ locale })
      .where(and(eq(marketPresences.marketId, BACKUP_MARKET_ID), eq(marketPresences.kind, "subfolder"), eq(marketPresences.value, ""))) as unknown as SQLiteBatchItem,
  ];
}
