// Translate & adapt (docs/MARKETS-DESIGN.md D9), Shopify's: pick the language
// (and, once the store has another market, one market to adapt for), the kind
// of resource, then an item; its
// fields open beside the list on a computer and in place of it on a phone.
// The editor downloads when the first item opens. The page's state lives in
// its URL, so a link (Settings › Languages, a product's Translate action)
// opens the same item.
import { seededName } from "~/lib/seeded-names";
import { Suspense, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, Languages } from "lucide-react";
import { EmptyState } from "~/components/admin/resource/EmptyState";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Skeleton } from "~/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { usePermissions } from "~/contexts/PermissionContext";
import { useLocale, useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { translationsMessages } from "~/i18n/translations";
import { useDebounce } from "~/hooks/use-debounce";
import { marketsQueryOptions } from "~/lib/api-query-options/markets";
import { storeLanguagesQueryOptions } from "~/lib/api-query-options/store-languages";
import {
  TRANSLATION_EDITOR_TYPES,
  translationResourcesQueryOptions,
  type TranslationEditorType,
} from "~/lib/api-query-options/translations";
import { isTranslationEditorType, type TranslationsSearch } from "~/lib/translation-types";
import { cn } from "@scalius/shared/utils";
import { languageName } from "~/lib/language-name";
import { STATUS_BADGE, TYPE_LABEL_KEYS, translationNavigationKeepsDraft } from "./translation-form";
import { SaveBarProvider } from "~/components/admin/shared/SaveBar";
import { canEditTranslations, readableTranslationTypes } from "./translation-permissions";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { lazy } from "~/lib/lazy";
import { Field } from "~/components/ui/field";

// The editor downloads when the first item opens. Rich text fields use the
// resource pages' own rich text editor, which downloads with the first one.
const TranslationEditor = lazy(() => import("./TranslationEditor").then((module) => ({ default: module.TranslationEditor })));

const text = (value: unknown, max: number) => typeof value === "string" && value && value.length <= max ? value : undefined;

/** The URL's search, checked: anything unknown or malformed is left out. */
function parseTranslationsSearch(search: Record<string, unknown>): TranslationsSearch {
  const page = Number(search.page);
  return {
    ...(isTranslationEditorType(search.type) ? { type: search.type } : {}),
    ...(typeof search.locale === "string" && /^[a-z]{2}$/.test(search.locale) ? { locale: search.locale } : {}),
    ...(text(search.market, 64) ? { market: text(search.market, 64) } : {}),
    ...(text(search.id, 128) ? { id: text(search.id, 128) } : {}),
    ...(text(search.q, 120) ? { q: text(search.q, 120) } : {}),
    ...(Number.isInteger(page) && page > 1 && page <= 10_000 ? { page } : {}),
  };
}

export function TranslationsWorkspace({ search: rawSearch }: { search: Record<string, unknown> }) {
  const search = parseTranslationsSearch(rawSearch);
  const t = useMessages(translationsMessages);
  const r = useMessages(resourceMessages);
  const uiLocale = useLocale();
  const navigate = useNavigate();
  const permissions = usePermissions();
  const languages = useQuery(storeLanguagesQueryOptions());
  const markets = useQuery(marketsQueryOptions());
  const targets = (languages.data ?? []).filter((language) => !language.isDefault);
  // Only the kinds this role may read have a tab, and the first of them opens (a kind it
  // may not read, named in a link, says so instead of asking the API and showing nothing).
  const readable = readableTranslationTypes(permissions.hasPermission);
  const type = search.type ?? readable[0] ?? "product";
  const mayRead = readable.includes(type);
  const locale = targets.some((language) => language.locale === search.locale) ? search.locale! : targets[0]?.locale ?? "";
  const marketId = search.market ?? null;
  const page = search.page ?? 1;
  const [query, setQuery] = useState(search.q ?? "");
  const resources = useQuery({
    ...translationResourcesQueryOptions({ type, locale, marketId, search: search.q ?? "", page }),
    enabled: locale !== "" && mayRead,
  });
  const refused = !mayRead || (resources.error instanceof AdminApiResponseError && resources.error.status === 403);
  const update = (next: Partial<TranslationsSearch>) => {
    const merged: TranslationsSearch = { ...search, ...next };
    const cleaned = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined && value !== "" && value !== null)) as TranslationsSearch;
    void navigate({ to: "/admin/translations", search: cleaned, replace: true });
  };

  // The list follows what is typed, once the typing pauses.
  const settled = useDebounce(query.trim(), 300);
  useEffect(() => {
    if (settled === query.trim() && settled !== (search.q ?? "")) update({ q: settled || undefined, page: undefined });
    // Only a settled search moves the page; `update` and the rest of the address are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);

  const header = <PageHeader title={t("translateTitle")} />;
  if (languages.isError) {
    return (
      <div className="pb-8">
        {header}
        <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
          <p className="text-body">{t("translateLoadFailed")}</p>
          <Button variant="outline" size="sm" onClick={() => void languages.refetch()}>{r("retry")}</Button>
        </Card>
      </div>
    );
  }
  if (languages.isPending) {
    return (
      <div className="pb-8">
        {header}
        <Card className="space-y-3 p-4">{[0, 1, 2].map((index) => <Skeleton key={index} className="h-10 w-full" />)}</Card>
      </div>
    );
  }
  if (targets.length === 0) {
    return (
      <div className="pb-8">
        {header}
        <Card>
          <EmptyState
            icon={Languages}
            title={t("noLanguages")}
            description={t("noLanguagesHelp")}
            action={<Button asChild><Link to="/admin/settings/languages">{t("openLanguages")}</Link></Button>}
          />
        </Card>
      </div>
    );
  }

  const languageOptions = targets.map((language) => ({
    value: language.locale,
    label: languageName(language.locale, uiLocale),
    description: language.published ? t("published") : t("unpublished"),
  }));
  const marketOptions = [
    { value: "", label: t("allMarkets") },
    ...(markets.data ?? []).filter((market) => !market.isBackup).map((market) => ({ value: market.id, label: seededName(market) })),
  ];
  // Adapting for one market only matters once the store has a market besides its primary one.
  const adaptsMarkets = marketOptions.length > 1 || marketId !== null;
  const items = resources.data?.items ?? [];
  const pages = Math.max(1, Math.ceil((resources.data?.total ?? 0) / (resources.data?.limit ?? 25)));
  // An item opens only in a kind this role may read.
  const selected = mayRead ? search.id ?? null : null;

  return (
    // The open item's draft is on the page's save bar: another item, kind,
    // language or market (or another page) asks first; paging and search don't.
    <SaveBarProvider keepsDraft={translationNavigationKeepsDraft} savedMessage={t("saved")}>
    <div className="pb-8">
      {header}
      <p className="mb-4 max-w-3xl text-body text-muted-foreground">{t("translateDescription")}</p>
      <Card className={cn("mb-4 grid gap-3 p-4", adaptsMarkets && "sm:grid-cols-2")}>
        <Field label={t("targetLanguage")}>
          <SearchableSelect
            value={locale}
            options={languageOptions}
            onValueChange={(value) => update({ locale: value, page: undefined })}
          />
        </Field>
        {adaptsMarkets ? (
          <Field label={t("market")} help={t("marketHelp")}>
            <SearchableSelect
              value={marketId ?? ""}
              options={marketOptions}
              onValueChange={(value) => update({ market: value || undefined, page: undefined })}
            />
          </Field>
        ) : null}
      </Card>
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Card className={cn("overflow-clip", selected && "max-lg:hidden")}>
          <div className="border-b p-3">
            <Tabs value={type} onValueChange={(value) => {
              setQuery("");
              update({ type: value as TranslationEditorType, id: undefined, page: undefined, q: undefined });
            }}>
              <TabsList className="flex h-auto flex-wrap justify-start">
                {TRANSLATION_EDITOR_TYPES.filter((each) => readable.includes(each)).map((each) => (
                  <TabsTrigger key={each} value={each}>{t(TYPE_LABEL_KEYS[each] as "typeProduct")}</TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <form
              method="get"
              className="mt-3"
              onSubmit={(event) => event.preventDefault()}
            >
              <Input
                id="translation-search"
                aria-label={t("search")}
                name="q"
                type="search"
                placeholder={t("search")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </form>
          </div>
          {refused ? (
            <div role="status" className="flex flex-col gap-1 p-4">
              <p className="text-body font-medium">{t("noAccessType", { kind: t(TYPE_LABEL_KEYS[type] as "typeProduct") })}</p>
              <p className="text-body text-muted-foreground">{t("noAccessTypeHelp")}</p>
            </div>
          ) : resources.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-3 p-4">
              <p role="alert" className="text-body">{t("resourcesLoadFailed")}</p>
              <Button variant="outline" size="sm" onClick={() => void resources.refetch()}>{r("retry")}</Button>
            </div>
          ) : resources.isPending ? (
            <div className="space-y-2 p-3">{[0, 1, 2, 3].map((index) => <Skeleton key={index} className="h-10 w-full" />)}</div>
          ) : items.length === 0 ? (
            <p className="p-4 text-body text-muted-foreground">{search.q ? t("noResourcesSearch") : t("noResources")}</p>
          ) : (
            <ul className="divide-y">
              {items.map((item) => {
                const status = STATUS_BADGE[item.status];
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      aria-current={item.id === selected ? "true" : undefined}
                      className={cn(
                        "flex min-h-12 w-full items-center gap-2 px-3 py-2 text-start hover:bg-accent",
                        item.id === selected && "bg-accent",
                      )}
                      onClick={() => update({ id: item.id })}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body" title={item.title}>{item.title}</span>
                        {item.type === "shipping_method" && item.subtitle
                          ? <span className="block truncate text-body text-muted-foreground" title={item.subtitle}>{item.subtitle}</span>
                          : null}
                      </span>
                      <Badge variant={status.variant}>{t(status.key as "statusTranslated")}</Badge>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {pages > 1 ? (
            <div className="flex items-center justify-between gap-2 border-t p-3">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => update({ page: page - 1 })}>{t("previous")}</Button>
              <span className="text-body text-muted-foreground">{t("pageOf", { page, pages })}</span>
              <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => update({ page: page + 1 })}>{t("next")}</Button>
            </div>
          ) : null}
        </Card>
        <div className={cn("min-w-0", !selected && "max-lg:hidden")}>
          {selected ? (
            <div className="flex flex-col gap-3">
              <Button variant="ghost" className="self-start lg:hidden" onClick={() => update({ id: undefined })}>
                <ArrowLeft className="size-4" aria-hidden="true" />
                {t("back")}
              </Button>
              <Suspense fallback={<Card className="h-64" />}>
                <TranslationEditor
                  type={type}
                  id={selected}
                  locale={locale}
                  marketId={marketId}
                  canEdit={canEditTranslations(permissions.hasPermission, type)}
                />
              </Suspense>
            </div>
          ) : (
            <Card>
              <EmptyState icon={Languages} title={t("chooseResource")} description={t("chooseResourceHelp")} />
            </Card>
          )}
        </div>
      </div>
    </div>
    </SaveBarProvider>
  );
}
