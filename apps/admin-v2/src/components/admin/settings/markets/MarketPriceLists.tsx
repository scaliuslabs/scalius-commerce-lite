// A market's price lists when its currency changes (docs/MARKETS-DESIGN.md,
// "A second currency"): what every price becomes, before the save. Where the
// lists have prices in the new currency already, the merchant chooses between
// those and today's converted. No change of currency, nothing shown.
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { Skeleton } from "~/components/ui/skeleton";
import { useDebounce } from "~/hooks/use-debounce";
import { formatDateTime, useMessages } from "~/i18n";
import { settingsMarketsMessages } from "~/i18n/settings-markets";
import { getServerFnError } from "~/lib/api-helpers";
import { marketCurrencyPreviewQueryOptions, type MarketCurrencyPreview } from "~/lib/api-query-options/markets";
import { SettingsCard } from "../SettingsPage";
import { marketFormProblems, sellsOwnCurrency, type MarketForm } from "./market-form";
import { money } from "./market-money";

export function MarketPriceLists({ marketId, values, revision, canEdit, onChoice }: {
  marketId: string;
  values: MarketForm;
  revision: number;
  canEdit: boolean;
  onChoice: (choice: MarketForm["listPrices"]) => void;
}) {
  const t = useMessages(settingsMarketsMessages);
  const to = values.currencyCode;
  const places = getDecimalPlaces(to);
  const request = useDebounce(JSON.stringify({
    currencyCode: to,
    listPrices: values.listPrices,
    ...(sellsOwnCurrency(values) ? { fxRateSource: values.fxRateSource, fxRate: values.fxRate?.trim() } : {}),
    ...(values.priceRoundingMinor === null ? {} : { priceRounding: fromMinor(values.priceRoundingMinor, places) }),
    ...(values.priceEndingMinor === null ? {} : { priceEnding: fromMinor(values.priceEndingMinor, places) }),
  }), 300);
  const changes = !values.isBackup && to !== values.savedCurrencyCode;
  const ready = !marketFormProblems(values).rate;
  const preview = useQuery({ ...marketCurrencyPreviewQueryOptions(marketId, revision, request), enabled: changes && ready, placeholderData: keepPreviousData });
  const shown = preview.data?.currencyCode === to ? preview.data : undefined;
  if (!changes || shown?.prices === 0) return null;
  return (
    <SettingsCard title={t("listPricesTitle")}>
      {!ready ? <p className="text-body text-muted-foreground">{t("listPricesNeedRate", { currency: to })}</p>
        : preview.isError ? <p role="alert" className="text-body text-destructive">{getServerFnError(preview.error, t("listPricesFailed"))}</p>
          : !shown ? <Skeleton className="h-60 w-full" />
            : (
              <>
                {shown.earlier ? (
                  <RadioGroup aria-label={t("listPricesTitle")} value={values.listPrices} disabled={!canEdit} onValueChange={(choice) => onChoice(choice as MarketForm["listPrices"])}>
                    {(["earlier", "today"] as const).map((choice) => (
                      <label key={choice} className="flex min-h-11 items-start gap-2 py-3 text-body">
                        <span className="flex h-lh items-center"><RadioGroupItem value={choice} /></span>
                        <span>
                          {t(choice === "earlier" ? "useEarlierPrices" : "convertTodaysPrices", { currency: to, date: formatDateTime(new Date(shown.earlier!.changedAt), { dateStyle: "long" }) })}
                          <span className="block text-muted-foreground">{t(choice === "earlier" ? "useEarlierPricesHelp" : "convertTodaysPricesHelp", { currency: to })}</span>
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                ) : null}
                <PreviewRows preview={shown} />
              </>
            )}
    </SettingsCard>
  );
}

function PreviewRows({ preview }: { preview: MarketCurrencyPreview }) {
  const t = useMessages(settingsMarketsMessages);
  const { fromCurrencyCode: from, currencyCode: to, prices, converted, samples, compareAtDropped } = preview;
  return (
    <div className="space-y-3 text-body">
      <p>
        {t("listPricesOnSave", { count: prices, from, to })}
        {converted > 0 ? <span className="text-muted-foreground"> {t("listRate", { count: converted, from, to, rate: preview.rate })}</span> : null}
      </p>
      <ul className="divide-y divide-border" aria-label={t("previewTitle")}>
        {samples.map((row, index) => (
          <li key={index} className="flex items-start justify-between gap-4 py-2">
            <span className="min-w-0">
              <span className="block font-medium wrap-anywhere">{row.productName}</span>
              {row.variantLabel || row.minQuantity > 1 ? (
                <span className="block text-muted-foreground">
                  {[row.variantLabel, row.minQuantity > 1 ? t("fromQuantity", { count: row.minQuantity }) : null].filter(Boolean).join(" · ")}
                </span>
              ) : null}
            </span>
            <span className="shrink-0 text-end tabular-nums">
              <span className="block">
                {row.todayMinor === null ? null : <span className="text-muted-foreground">{money(from, row.todayMinor)} → </span>}
                <span className="font-medium">{money(to, row.amountMinor)}</span>
              </span>
              {row.exactMinor === null || row.exactMinor === row.amountMinor ? null : <span className="block text-muted-foreground">{t("roundedFrom", { amount: money(to, row.exactMinor) })}</span>}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground">
        {[
          prices > samples.length ? t("previewSample", { shown: samples.length, count: prices }) : null,
          compareAtDropped > 0 ? t("compareAtDropped", { count: compareAtDropped }) : null,
          t("oldPricesKept", { currency: from }),
        ].filter(Boolean).join(" ")}
      </p>
    </div>
  );
}
