/**
 * Dashboard copy catalogs (English + Bangla).
 *
 * One dashboard build per language: the build keeps only its language's half
 * of every catalog (scripts/admin-locale-build.mjs), index.html loads the
 * build of the stored language, and switching language stores the choice and
 * reloads once. The other language's half of a catalog loads on demand
 * (`loadMessages`): a `LocaleScope` document (a buyer's invoice) and the
 * bilingual search words. The dev server and tests keep both halves.
 *
 * Each feature owns one catalog module next to its screens:
 *
 *   // src/i18n/orders.ts
 *   export const ordersMessages = defineMessages({
 *     en: { saved: "Order saved", itemCount: "{count} items" },
 *     bn: { saved: "অর্ডার সেভ হয়েছে", itemCount: "{count}টি পণ্য" },
 *   });
 *
 *   const t = useMessages(ordersMessages);
 *   t("itemCount", { count: 3 });
 *
 * `bn` must define every `en` key (checked by the type). Numbers, money,
 * dates and lists go through `@scalius/shared/locale-format` (and
 * `locale-words`) for the dashboard language in the store's country
 * (`formatNumber`, `formatDateTime`, `dashboardNumberLocale`).
 */
import type { ReaderLocale } from "@scalius/shared/reader-format";
import { createContext, createElement, use, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { pluralCategory } from "@scalius/shared/locale-words";
import {
  dateLocale,
  formatDateTime as formatDateTimeIn,
  formatNumber as formatNumberIn,
  numberLocale,
  textDirection,
} from "@scalius/shared/locale-format";
import { getStoreRegion, getStoreTimeZone, useStoreDefaultsVersion } from "~/lib/store-time-zone";

export type Locale = "en" | "bn";

export const LOCALES: ReadonlyArray<{ value: Locale; label: string }> = [
  { value: "en", label: "English" },
  { value: "bn", label: "বাংলা" },
];

/** Defined by a production build: the one language it carries (vite.config.ts). */
declare const __SCALIUS_DASHBOARD_LOCALE__: Locale | undefined;

/** The language this dashboard build carries, or null where both are loaded (the dev server, tests). */
export const BUILD_LOCALE: Locale | null =
  typeof __SCALIUS_DASHBOARD_LOCALE__ === "string" ? __SCALIUS_DASHBOARD_LOCALE__ : null;

/** The half every catalog has in this build: its language's, or English where both are loaded. */
const HOME: Locale = BUILD_LOCALE ?? "en";

/** index.html's loader reads the same key to pick the build (scripts/admin-locale-build.mjs). */
const STORAGE_KEY = "scalius.dashboard.locale";
const listeners = new Set<() => void>();

function readStoredLocale(): Locale {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) === "bn" ? "bn" : "en";
  } catch {
    return "en";
  }
}

let current: Locale = BUILD_LOCALE ?? readStoredLocale();

/** `lang` and `dir` on `<html>`: the dashboard's language and its direction. */
export function applyDocumentLocale(locale: string): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
  document.documentElement.dir = textDirection(locale);
}

applyDocumentLocale(current);

export function getLocale(): Locale {
  return current;
}

/**
 * Stores the dashboard language. A build carries one language, so a change
 * reloads into the other build; the dev server and tests switch in place.
 */
export function setLocale(locale: Locale): void {
  if (locale === current) return;
  let stored = false;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, locale);
    stored = globalThis.localStorage?.getItem(STORAGE_KEY) === locale;
  } catch {
    stored = false;
  }
  if (BUILD_LOCALE !== null) {
    // A reload without the stored choice would load this build again.
    if (stored) globalThis.location.reload();
    return;
  }
  current = locale;
  applyDocumentLocale(locale);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A document written for another reader than the dashboard's (a buyer's invoice): `LocaleScope`. */
const LocaleScopeContext = createContext<{ locale: Locale; reader?: ReaderLocale } | null>(null);

/**
 * Renders its children in `locale` whatever the dashboard's language: their
 * `useMessages` words, and the numbers and dates of `useLocaleFormat`. For a
 * document someone else reads, such as an invoice in the order's language.
 * In another language than the build's, it first loads that language's half
 * of every catalog loaded so far (suspends), so `translate(…, locale)` in the
 * document's helpers reads it too. `reader`: whose numbers and dates it writes,
 * where that is not the words' language (a German buyer's invoice in English words).
 */
export function LocaleScope({ locale, reader, children }: { locale: Locale; reader?: ReaderLocale; children: ReactNode }) {
  const loading = loadLoadedMessages(locale);
  if (loading) use(loading);
  return createElement(LocaleScopeContext.Provider, { value: useMemo(() => ({ locale, reader }), [locale, reader]) }, children);
}

/** The language to write in: a `LocaleScope`'s, else the dashboard's. */
export function useLocale(): Locale {
  const scoped = useContext(LocaleScopeContext);
  const dashboard = useSyncExternalStore(subscribe, getLocale, () => "en" as Locale);
  return scoped?.locale ?? dashboard;
}

type Vars = Record<string, string | number>;

/**
 * Both halves in source, the dev server and tests. A production build keeps
 * only `BUILD_LOCALE`'s: read a catalog through `useMessages`, `translate`,
 * `hasMessage` or `messageHalves`, never `catalog.en` (src/i18n/locale-build.test.ts).
 */
export interface MessageCatalog<K extends string> {
  en: Record<K, string>;
  bn: Record<K, string>;
}

/** The other language's halves of one catalog module, by the order of its `defineMessages` calls. */
type HalvesModule = { default: Array<Partial<Record<Locale, Record<string, string>>>> };
type HalfSource = readonly [load: () => Promise<HalvesModule>, index: number];

const halfSources = new WeakMap<object, HalfSource>();
/** Catalogs whose other half can load, in the order their modules ran. */
const splitCatalogs: Array<MessageCatalog<string>> = [];
const halfLoads = new WeakMap<object, Map<Locale, Promise<void>>>();

/**
 * Declares a catalog. In a production build the transform passes the loader
 * of the other language's half (scripts/admin-locale-build.mjs); source
 * passes the catalog alone.
 */
export function defineMessages<K extends string>(
  catalog: MessageCatalog<K>,
  load?: () => Promise<HalvesModule>,
  index = 0,
): MessageCatalog<K> {
  if (load) {
    halfSources.set(catalog, [load, index]);
    splitCatalogs.push(catalog as MessageCatalog<string>);
  }
  return catalog;
}

function halfOf<K extends string>(catalog: MessageCatalog<K>, locale: Locale): Record<K, string> | undefined {
  return (catalog as Partial<MessageCatalog<K>>)[locale];
}

/**
 * Loads `locale`'s half of `catalog` when this build lacks it. Settles once
 * (a failed load leaves the build's words); the same promise until then.
 */
export function loadMessages(catalog: MessageCatalog<string>, locale: Locale): Promise<void> {
  const byLocale = halfLoads.get(catalog) ?? new Map<Locale, Promise<void>>();
  halfLoads.set(catalog, byLocale);
  let loading = byLocale.get(locale);
  if (!loading) {
    const source = halfSources.get(catalog);
    loading = halfOf(catalog, locale) || !source
      ? Promise.resolve()
      : source[0]()
          .then((module) => {
            const half = module.default[source[1]]?.[locale];
            if (half) (catalog as Partial<MessageCatalog<string>>)[locale] = half;
          })
          .catch(() => undefined)
          .finally(() => tried.set(catalog, new Set([...(tried.get(catalog) ?? []), locale])));
    byLocale.set(locale, loading);
  }
  return loading;
}

/** The languages each catalog's load has settled in: a half that failed is never asked for again in this page. */
const tried = new WeakMap<object, Set<Locale>>();
const scopeLoads = new Map<string, Promise<void>>();

/** `locale`'s half of every catalog loaded so far, or undefined when each is here (or failed to load). */
function loadLoadedMessages(locale: Locale): Promise<void> | undefined {
  const missing = splitCatalogs.filter((catalog) => !halfOf(catalog, locale) && !tried.get(catalog)?.has(locale));
  if (missing.length === 0) return undefined;
  const key = `${locale}:${splitCatalogs.length}`;
  let loading = scopeLoads.get(key);
  if (!loading) {
    loading = Promise.all(missing.map((catalog) => loadMessages(catalog, locale))).then(() => undefined);
    scopeLoads.set(key, loading);
  }
  return loading;
}

/**
 * Every language's half of `catalogs` (the bilingual search words): loads the
 * ones this build lacks. True when any arrived, so a caller re-renders only then.
 */
export function loadAllLanguages(catalogs: ReadonlyArray<MessageCatalog<string>>): Promise<boolean> {
  const missing = catalogs.flatMap((catalog) => LOCALES.filter((option) => !halfOf(catalog, option.value)).map((option) => [catalog, option.value] as const));
  if (missing.length === 0) return Promise.resolve(false);
  return Promise.all(missing.map(([catalog, locale]) => loadMessages(catalog, locale))).then(() => missing.some(([catalog, locale]) => Boolean(halfOf(catalog, locale))));
}

/** The halves of `catalog` here now: the build's first, then any loaded (search matches words in either language). */
export function messageHalves<K extends string>(catalog: MessageCatalog<K>): Array<Record<K, string>> {
  const home = halfOf(catalog, HOME)!;
  return [home, ...LOCALES.flatMap((option) => (option.value === HOME ? [] : [halfOf(catalog, option.value)].filter((half) => half !== undefined)))];
}

/** Whether `key` names a message of `catalog` (every half has the same keys). */
export function hasMessage<K extends string>(catalog: MessageCatalog<K>, key: string): key is K {
  return Object.hasOwn(halfOf(catalog, HOME)!, key);
}

/** The keys of `catalog`. */
export function messageKeys<K extends string>(catalog: MessageCatalog<K>): K[] {
  return Object.keys(halfOf(catalog, HOME)!) as K[];
}

/** `key` in `locale`, else in the build's language (a half that failed to load). */
function wordOf<K extends string>(catalog: MessageCatalog<K>, key: K, locale: Locale): string {
  return halfOf(catalog, locale)?.[key] ?? halfOf(catalog, HOME)![key];
}

/**
 * The one count syntax in every catalog: `{count, plural, one {# variant} other {# variants}}`.
 * The choice is the language's CLDR plural category of the number
 * (`Intl.PluralRules`), `=0 {…}` matches that exact number, `#` is the
 * number, and a choice may hold `{name}` variables. Bangla needs no choices
 * ("{count}টি ভ্যারিয়েন্ট").
 *
 * Pass the number itself, never `formatNumber(n)`: `t()` writes it in the
 * store's format, and a pre-formatted string ("1,200") has no plural category.
 * A string that is not a plain number still reads, in the `other` choice.
 */
const PLURAL = /\{(\w+), plural, ((?:=?\w+ \{(?:[^{}]|\{\w+\})*\} ?)+)\}/g;
const CHOICE = /(=?\w+) \{((?:[^{}]|\{\w+\})*)\}/g;

function expandPlurals(template: string, vars: Vars, locale: Locale = current): string {
  return template.replace(PLURAL, (match, name: string, body: string) => {
    const value = vars[name];
    if (value === undefined) return match;
    const count = typeof value === "number" ? value : /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : null;
    const choices = new Map(Array.from(body.matchAll(CHOICE), (choice) => [choice[1], choice[2]]));
    const chosen =
      (count === null ? undefined : choices.get(`=${count}`) ?? choices.get(pluralCategory(count, locale))) ??
      choices.get("other") ??
      "";
    return chosen.replaceAll("#", `{${name}}`);
  });
}

function interpolate(template: string, vars?: Vars, locale: Locale = current): string {
  if (!vars) return template;
  const expanded = template.includes(", plural,") ? expandPlurals(template, vars, locale) : template;
  return expanded.replace(/\{(\w+)\}/g, (match, name: string) => {
    if (!(name in vars)) return match;
    const value = vars[name]!;
    return typeof value === "number" ? formatNumberIn(value, numberLocale(locale, getStoreRegion())) : value;
  });
}

/** One word outside a component: in the dashboard's language, or `locale`'s (a `LocaleScope`'s document). */
export function translate<K extends string>(catalog: MessageCatalog<K>, key: K, vars?: Vars, locale: Locale = current): string {
  return interpolate(wordOf(catalog, key, locale), vars, locale);
}

/** Catalog label for `${prefix}${value}`, or the raw value made readable ("dead_lettered" → "Dead lettered"). */
export function catalogLabel<K extends string>(
  catalog: MessageCatalog<K>,
  t: (key: K) => string,
  prefix: string,
  value: string,
): string {
  const key = `${prefix}${value.toLowerCase()}`;
  if (hasMessage(catalog, key)) return t(key);
  const text = value.replace(/[_-]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Returns `t(key, vars)` for one catalog; re-renders when the locale changes. */
export function useMessages<K extends string>(catalog: MessageCatalog<K>): (key: K, vars?: Vars) => string {
  const locale = useLocale();
  // A `LocaleScope` in the language this build lacks: that half loads first.
  if (!halfOf(catalog, locale) && halfSources.has(catalog)) use(loadMessages(catalog as MessageCatalog<string>, locale));
  // Dates in copy are store time and numbers the store country's: a screen
  // re-renders once they are known (`formatDateTime` reads them), like a
  // language change.
  const storeDefaults = useStoreDefaultsVersion();
  // Stable per catalog, language, zone and country, so memoised columns and
  // callbacks that use it survive re-renders.
  return useCallback(
    (key: K, vars?: Vars) => interpolate(wordOf(catalog, key, locale), vars, locale),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [catalog, locale, storeDefaults],
  );
}

/** The locale the dashboard writes numbers in: its language in the store's country (lakhs in Bangladesh). */
export function dashboardNumberLocale(): string {
  return numberLocale(current, getStoreRegion());
}

/** The locale the dashboard writes dates in. */
export function dashboardDateLocale(): string {
  return dateLocale(current, getStoreRegion());
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return formatNumberIn(value, dashboardNumberLocale(), options);
}

/**
 * An instant in store time. Bangla has no localised AM/PM in Intl ("৫:৫২ AM"),
 * so the Bangla dashboard shows the 24-hour clock.
 */
export function formatDateTime(date: Date, options?: Intl.DateTimeFormatOptions): string {
  return formatDateTimeIn(date, dashboardDateLocale(), { timeZone: getStoreTimeZone(), ...(current === "bn" && { hourCycle: "h23" }), ...options });
}

/**
 * `formatNumber` and `formatDateTime` in the language being written
 * (`useLocale`: a `LocaleScope`'s, else the dashboard's), in store time and
 * the store country's format, or as the scope's `reader` reads them.
 */
export function useLocaleFormat() {
  const locale = useLocale();
  const scoped = useContext(LocaleScopeContext)?.reader;
  const storeDefaults = useStoreDefaultsVersion();
  return useMemo(() => {
    const reader = scoped ?? { language: locale, region: getStoreRegion() };
    const numbers = numberLocale(reader.language, reader.region);
    return {
      locale,
      reader,
      numberLocale: numbers,
      formatNumber: (value: number, options?: Intl.NumberFormatOptions) => formatNumberIn(value, numbers, options),
      formatDateTime: (date: Date, options?: Intl.DateTimeFormatOptions) =>
        formatDateTimeIn(date, dateLocale(reader.language, reader.region), { timeZone: getStoreTimeZone(), ...(reader.language === "bn" && { hourCycle: "h23" }), ...options }),
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locale, scoped, storeDefaults]);
}
