// Settings › Markets (docs/MARKETS-DESIGN.md D4), Shopify's markets page. A
// store with one market sees a sentence about it (where it sells, in what
// currency and language) and one way to grow: "Sell in another country". The
// table, with each market's status, countries and currency, appears once a
// second market exists (a phone lists them as rows); the web address column
// only when a market has one.
import { seededName } from "~/lib/seeded-names";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { formatList } from "@scalius/shared/locale-words";
import { StatusBadge } from "~/components/admin/resource/StatusBadge";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { usePermissions } from "~/contexts/PermissionContext";
import { useMediaQuery } from "~/hooks/use-media-query";
import { getLocale, useMessages } from "~/i18n";
import { settingsMarketsMessages } from "~/i18n/settings-markets";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { marketsQueryOptions, type Market } from "~/lib/api-query-options/markets";
import { languageName } from "~/lib/language-name";
import { SettingsCard, SettingsCardLoading } from "../SettingsPage";
import { SettingsLoadFailure } from "../SettingsLoadFailure";
import { CreateMarketDialog } from "./CreateMarketDialog";
import { countryName } from "~/lib/country-name";
import { countriesTakenByOthers, marketPresencePaths } from "./market-form";

function PrimaryBadge() {
  const t = useMessages(settingsMarketsMessages);
  return <Badge variant="info">{t("primary")}</Badge>;
}

/** A market as one row that opens it, with a chevron to say so. */
function MarketRow({ market, badge, children }: { market: Market; badge?: ReactNode; children: ReactNode }) {
  return (
    <Link
      to="/admin/settings/markets/$marketId"
      params={{ marketId: market.id }}
      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-start outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="break-words text-body font-medium text-foreground">{seededName(market)}</span>
          {market.isBackup ? <PrimaryBadge /> : null}
          {badge}
        </span>
        {children}
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden="true" />
    </Link>
  );
}

/** The one-market view: where it sells, in what currency and language. */
function SoleMarket({ market }: { market: Market }) {
  const t = useMessages(settingsMarketsMessages);
  const locale = getLocale();
  const vars = {
    currency: market.currencyCode,
    language: languageName(market.presence?.locale ?? locale, locale),
  };
  return (
    <MarketRow market={market}>
      <span className="block text-body text-muted-foreground">
        {market.countries.length > 0
          ? t("soleSummary", { ...vars, countries: formatList(market.countries.map(countryName), locale) })
          : t("soleSummaryEverywhere", vars)}
      </span>
      <span className="block text-body text-muted-foreground">{t("sellElsewhereHelp")}</span>
    </MarketRow>
  );
}

/** The markets on a phone: a row each, with the table's facts under the name. */
function MarketRows({ markets }: { markets: Market[] }) {
  const t = useMessages(settingsMarketsMessages);
  return (
    <ul className="divide-y border-t">
      {markets.map((market) => (
        <li key={market.id}>
          <MarketRow market={market} badge={<StatusBadge status={market.status}>{t(market.status)}</StatusBadge>}>
            <span className="block break-words text-body text-muted-foreground">
              {[
                market.countries.length > 0 ? market.countries.map(countryName).join(", ") : t("noCountries"),
                market.currencyCode,
                ...(market.isBackup ? [] : marketPresencePaths(market)),
              ].join(" · ")}
            </span>
          </MarketRow>
        </li>
      ))}
    </ul>
  );
}

export function MarketsList() {
  const t = useMessages(settingsMarketsMessages);
  const { hasPermission } = usePermissions();
  // The markets permission, or store settings editing, which includes it.
  const canEdit = hasPermission(ADMIN_PERMISSIONS.SETTINGS_MARKETS_EDIT) || hasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
  const { data, isError, refetch } = useQuery(marketsQueryOptions());
  const [creating, setCreating] = useState(false);
  const phone = useMediaQuery("(max-width: 639px)");

  if (isError) return <SettingsLoadFailure title={t("loadFailed")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;

  const sole = data.length === 1 ? data[0]! : null;
  const showAddress = data.some((market) => !market.isBackup && market.presence);
  return (
    <>
      <SettingsCard
        id="markets"
        title={t("title")}
        description={sole ? t("description") : t("descriptionMany")}
        action={canEdit ? <Button type="button" size="sm" onClick={() => setCreating(true)}>{sole ? t("sellElsewhere") : t("add")}</Button> : null}
        rows={
          sole ? (
            <SoleMarket market={sole} />
          ) : phone ? (
            <MarketRows markets={data} />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead data-pin="primary">{t("market")}</TableHead>
                  <TableHead>{t("status")}</TableHead>
                  <TableHead>{t("countries")}</TableHead>
                  <TableHead>{t("currency")}</TableHead>
                  {showAddress ? <TableHead>{t("webAddress")}</TableHead> : null}
                  <TableHead data-pin="actions"><span className="sr-only">{t("open")}</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.map((market) => {
                  const paths = marketPresencePaths(market);
                  return (
                    <TableRow key={market.id} density="default" className="relative">
                      <TableCell data-pin="primary">
                        <span className="flex items-center gap-2">
                          <Link
                            to="/admin/settings/markets/$marketId"
                            params={{ marketId: market.id }}
                            className="break-words font-medium text-foreground after:absolute after:inset-0 hover:underline"
                          >
                            {seededName(market)}
                          </Link>
                          {market.isBackup ? <PrimaryBadge /> : null}
                        </span>
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={market.status}>{t(market.status)}</StatusBadge>
                      </TableCell>
                      <TableCell>
                        <span title={market.countries.length > 0 ? market.countries.map(countryName).join(", ") : t("noCountries")} className="line-clamp-2 min-w-40 break-words">
                          {market.countries.length > 0 ? market.countries.map(countryName).join(", ") : t("noCountries")}
                        </span>
                      </TableCell>
                      <TableCell>{market.currencyCode}</TableCell>
                      {showAddress ? (
                        <TableCell>
                          {market.isBackup || paths.length === 0
                            ? <span className="text-muted-foreground">—</span>
                            : <span className="flex flex-wrap gap-1">{paths.map((path) => <code key={path}>{path}</code>)}</span>}
                        </TableCell>
                      ) : null}
                      <TableCell data-pin="actions">
                        <ChevronRight className="size-4 text-muted-foreground rtl:rotate-180" aria-hidden="true" />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )
        }
      />
      {sole ? null : (
        <p className="px-1 text-body text-muted-foreground">
          {t("priceListsHint")} <Link to="/admin/price-lists" className="text-link hover:underline">{t("priceListsLink")}</Link>.
        </p>
      )}
      <CreateMarketDialog open={creating} onOpenChange={setCreating} taken={countriesTakenByOthers(data, null)} />
    </>
  );
}
