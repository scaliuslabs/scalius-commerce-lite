// A price list's SKU prices, one page at a time: each SKU with its product
// price, its list price (and compare-at price) and its quantity breaks.
// Search finds a product or SKU; "Edit prices" opens the grid.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { IndexPager } from "~/components/admin/data-table/DataTablePagination";
import { LINE_NAME_WIDTH, LineName, LineTable } from "~/components/admin/shared/LineTable";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { Skeleton } from "~/components/ui/skeleton";
import { useDebounce } from "~/hooks/use-debounce";
import { useOrderCurrency } from "~/hooks/use-order-currency";
import { formatNumber, useMessages } from "~/i18n";
import { priceListMessages } from "~/i18n/price-lists";
import { resourceMessages } from "~/i18n/resource";
import { PRICE_LIST_PAGE_SIZE, priceListPricesQueryOptions, type PriceList } from "~/lib/api-query-options/price-lists";

export function PriceListPrices({ list, canEdit, onEdit }: { list: PriceList; canEdit: boolean; onEdit: () => void }) {
  const t = useMessages(priceListMessages);
  const r = useMessages(resourceMessages);
  // Product prices are in the store's currency, list prices in the list's.
  const { fmtIn, storeCurrencyCode } = useOrderCurrency();
  const listMoney = (amount: number) => fmtIn(amount, list.currencyCode);
  const [page, setPage] = useState(1);
  const [typed, setTyped] = useState("");
  const search = useDebounce(typed.trim(), 300);
  // A save of the prices invalidates every page of the list.
  const prices = useQuery(priceListPricesQueryOptions(list.id, page, search));
  const items = prices.data?.items ?? [];
  const total = prices.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PRICE_LIST_PAGE_SIZE));
  const first = (page - 1) * PRICE_LIST_PAGE_SIZE;
  const shown = !prices.isError && items.length > 0;
  const searchable = pages > 1 || Boolean(typed);

  type Variant = (typeof items)[number];
  const productOf = (variant: Variant) => <LineName name={variant.productName} detail={variant.variantLabel} code={variant.sku} />;
  const priceOf = (variant: Variant) => {
    const unit = variant.prices.find((price) => price.minQuantity === 1);
    if (!unit) return <span className="text-muted-foreground">{t("notPricedIn", { currency: list.currencyCode })}</span>;
    return <>{listMoney(unit.amount)}{unit.compareAt ? <s className="block text-muted-foreground">{listMoney(unit.compareAt)}</s> : null}</>;
  };
  const breaksOf = (variant: Variant) => {
    const breaks = variant.prices.filter((price) => price.minQuantity > 1);
    return breaks.length === 0 ? null : (
      <ul className="whitespace-nowrap tabular-nums">
        {breaks.map((price) => (
          <li key={price.minQuantity}>{t("fromUnits", { count: price.minQuantity, price: listMoney(price.amount) })}</li>
        ))}
      </ul>
    );
  };

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-60 space-y-1">
          <CardTitle>{t("pricesTitle")}</CardTitle>
          <CardDescription>{t("pricesDescription", { currency: list.currencyCode })}</CardDescription>
        </div>
        {canEdit ? <Button type="button" variant="outline" size="sm" onClick={onEdit}>{t("editPrices")}</Button> : null}
      </CardHeader>
      {searchable || !shown ? <CardContent className="space-y-3">
        {searchable ? (
          <Input
            type="search"
            prefix={<Search aria-hidden className="size-4" />}
            aria-label={t("searchPrices")}
            placeholder={t("searchPrices")}
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
              setPage(1);
            }}
          />
        ) : null}
        {prices.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-body">{t("loadPricesFailed")}</p>
            <Button variant="outline" size="sm" onClick={() => void prices.refetch()}>{t("retry")}</Button>
          </div>
        ) : prices.isPending ? (
          <div className="space-y-2">{[0, 1, 2].map((index) => <Skeleton key={index} className="h-10 w-full" />)}</div>
        ) : items.length === 0 ? (
          <p className="text-body text-muted-foreground">{search ? t("noMatch") : t("noPrices")}</p>
        ) : null}
      </CardContent> : null}
      {shown ? (
        <>
          <div className="border-t">
            <LineTable
              lines={items}
              rowKey={(variant) => variant.variantId}
              columns={[
                { key: "product", head: t("columnProduct"), width: LINE_NAME_WIDTH, cell: productOf },
                { key: "base", head: t("basePrice"), width: 120, numeric: true, cell: (variant) => <span className="text-muted-foreground">{fmtIn(variant.basePrice, storeCurrencyCode)}</span> },
                { key: "price", head: t("price"), width: 120, numeric: true, cell: priceOf },
                {
                  key: "breaks", head: t("quantityBreaks"), width: 176,
                  cell: (variant) => breaksOf(variant) ?? <span className="text-muted-foreground">{t("noBreaks")}</span>,
                },
              ]}
              stacked={(variant) => (
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    {productOf(variant)}
                    <span className="block text-muted-foreground">{t("basePrice")}: {fmtIn(variant.basePrice, storeCurrencyCode)}</span>
                  </div>
                  <div className="shrink-0 text-end text-body tabular-nums">
                    {priceOf(variant)}
                    <div className="text-muted-foreground">{breaksOf(variant)}</div>
                  </div>
                </div>
              )}
            />
          </div>
          <IndexPager
            label={r("showing", { start: formatNumber(first + 1), end: formatNumber(first + items.length), total: formatNumber(total) })}
            navLabel={r("page", { page: formatNumber(page), pages: formatNumber(pages) })}
            canPrevious={page > 1}
            canNext={page < pages}
            onPrevious={() => setPage(page - 1)}
            onNext={() => setPage(page + 1)}
          />
        </>
      ) : null}
    </Card>
  );
}
