import { Fragment, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getApiV1AdminProductsBulkEdit, postApiV1AdminProductsBulkEdit } from "@scalius/api-client/sdk";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { PackageSearch } from "lucide-react";
import { cn } from "@scalius/shared/utils";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Skeleton } from "~/components/ui/skeleton";
import { useShownAfter } from "~/components/admin/states/loading-sign";
import { NumberInput } from "~/components/ui/number-input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { LINE_NAME_LINK } from "~/components/ui/link";
import { LINE_NAME_WIDTH, useFitsGrid } from "~/components/admin/shared/LineTable";
import { MoneyInput } from "~/components/admin/shared/MoneyInput";
import { WeightInput, useWeightUnit } from "~/components/admin/product-form/variants/WeightInput";
import { formatWeight } from "~/components/admin/product-form/variants/weight-format";
import { shippingProfilesQuery } from "~/lib/api-query-options/shipping";
import { seededName } from "~/lib/seeded-names";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { Page } from "~/components/admin/resource/Page";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { EmptyState, ErrorState } from "~/components/admin/states";
import { SaveBarProvider, SaveNotCompleted, useSaveBar, problemsAt } from "~/components/admin/shared/SaveBar";
import { pairFromStored, storedFromPair, type PricePair } from "~/components/admin/product-form/compare-at";
import { usePermissions } from "~/contexts/PermissionContext";
import { useCurrency } from "~/hooks/use-currency";
import { apiData, type ApiResult } from "~/lib/api";
import { getServerFnError } from "~/lib/api-helpers";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { kitLineRefusalMessage } from "~/i18n/kit-line-refusals";
import { productBulkEditMessages } from "~/i18n/product-bulk-edit";
import { productListMessages } from "~/i18n/product-list";
import { realtimeMergeMessages } from "~/i18n/realtime-merge";

type BulkProduct = ApiResult<typeof getApiV1AdminProductsBulkEdit>["products"][number];
type BulkSaveRow = NonNullable<Parameters<typeof postApiV1AdminProductsBulkEdit>[0]>["body"]["products"][number];

interface ProductDraft {
  isActive: boolean;
  pair: PricePair;
  /** Null: the default profile (General). */
  profileId: string | null;
  /** SKU id -> on hand. */
  stock: Record<string, number | null>;
  /** Shipped SKU id -> grams (null: no weight). */
  weight: Record<string, number | null>;
}

const DEFAULT_PROFILE = "shp_default";
/** The API's limit: a tonne. */
const MAX_WEIGHT_GRAMS = 1_000_000;
/** Each column's width in the grid, padding included: the fields' own widths below, and room for the name. */
const GRID = { name: LINE_NAME_WIDTH, status: 124, price: 140, compareAt: 140, stock: 108, profile: 156, weight: 124 };

/**
 * A field of a product's card (nothing when the product has none): its name
 * beside its control on a phone, above it where the card has room for three.
 */
function CardField({ label, words = false, children }: {
  label: string;
  /** A sentence in place of a control: it takes the room of two. */
  words?: boolean;
  children: ReactNode;
}) {
  if (children === null || children === undefined) return null;
  return (
    <div className={words ? "@lg:col-span-2 @lg:space-y-1" : "flex items-center justify-between gap-3 @lg:block @lg:space-y-1"}>
      <dt className="text-body text-muted-foreground">{label}</dt>
      <dd className={words ? "text-body @lg:py-2" : "@lg:*:w-full"}>{children}</dd>
    </div>
  );
}

const CARD_FIELDS = "grid gap-2 @lg:grid-cols-3 @lg:gap-x-4 @lg:gap-y-3";

const draftOf = (product: BulkProduct, salePrice: (price: number, discount: object) => number | null): ProductDraft => {
  const discounted = product.discountType === "flat" ? product.discountAmount > 0 : product.discountPercentage > 0;
  return {
    isActive: product.isActive,
    pair: pairFromStored(product.price, discounted ? salePrice(product.price, product) : null),
    profileId: product.shippingProfileId,
    stock: Object.fromEntries(product.skus.map((sku) => [sku.id, sku.onHand])),
    weight: Object.fromEntries(product.skus.filter((sku) => sku.ships).map((sku) => [sku.id, sku.weightGrams])),
  };
};

const samePair = (a: PricePair, b: PricePair) => a.price === b.price && a.compareAt === b.compareAt;

/**
 * The cells the merchant touched on one product, and nothing else: every other
 * cell shows the latest read, so a refetch (a realtime catch-up, a save) never
 * turns a colleague's change or a sale into an edit of this one. The edits
 * keep the revision and the values they were made against (`revision`,
 * `from`): a refetch moves the read, never the version the save asserts, so a
 * colleague's save in between is refused by the server, never overwritten. A
 * count keeps the stock version it was typed against.
 */
interface ProductTouches {
  /** The product's aggregateRevision when the first cell was touched: the save asserts it. */
  revision: number;
  /** The row as it read then: what "theirs" is compared with when the revision moves. */
  from: ProductDraft;
  isActive?: boolean;
  pair?: PricePair;
  profileId?: string | null;
  stock?: Record<string, { value: number | null; stockVersion: number }>;
  weight?: Record<string, number | null>;
}

/** The latest read with the touched cells on top. */
const viewOf = (read: ProductDraft, touches: ProductTouches | undefined): ProductDraft => !touches ? read : {
  isActive: touches.isActive ?? read.isActive,
  pair: touches.pair ?? read.pair,
  profileId: touches.profileId !== undefined ? touches.profileId : read.profileId,
  stock: { ...read.stock, ...Object.fromEntries(Object.entries(touches.stock ?? {}).map(([id, count]) => [id, count.value])) },
  weight: { ...read.weight, ...touches.weight },
};

/**
 * Bulk editor (Shopify's "Bulk edit"): the selected products in one grid,
 * status, price and compare-at price of a product without options, its
 * shipping profile, the weight of every shipped SKU, and the on-hand quantity
 * of every SKU at the default location. Save sends only the changed cells,
 * every row in one request (dashboard.products.bulk_edit_save: each product
 * commits alone under its revision, counts go through the stock ledger under
 * the request's key); a store that commits fewer rows per request hands the
 * rest back and they go next. A row that could not be saved keeps its
 * changes and says why; the rest stay saved.
 */
export function ProductBulkEditor({ ids }: { ids: string[] }) {
  const t = useMessages(productBulkEditMessages);
  // Opened without a selection (a bookmark, a typed address): say how to get one.
  if (ids.length === 0) {
    return (
      <Page width="index">
        <PageHeader backTo="/admin/products" title={t("bulkEditTitle")} />
        <EmptyState
          icon={PackageSearch}
          title={t("bulkEditNoSelectionTitle")}
          description={t("bulkEditNoSelectionBody")}
          action={<Button asChild><Link to="/admin/products">{t("bulkEditChooseProducts")}</Link></Button>}
          help={false}
        />
      </Page>
    );
  }
  return (
    <SaveBarProvider savedMessage={t("bulkEditSaved")}>
      <BulkEditorGrid ids={ids} />
    </SaveBarProvider>
  );
}

/** The grid's shape while the selection loads (L2/L3): its real headings, a row per product. */
function BulkEditorSkeleton({ rows, profiles }: { rows: number; profiles: boolean }) {
  return Array.from({ length: Math.min(rows, 50) }, (_, index) => (
    <TableRow key={index} still aria-hidden="true" data-slot="skeleton">
      <TableCell data-name=""><Skeleton className="h-3.5 w-48 max-w-full" /></TableCell>
      <TableCell><Skeleton className="h-9 w-28" /></TableCell>
      <TableCell><Skeleton className="h-9 w-32" /></TableCell>
      <TableCell><Skeleton className="h-9 w-32" /></TableCell>
      <TableCell><Skeleton className="h-9 w-24" /></TableCell>
      {profiles ? <TableCell><Skeleton className="h-9 w-36" /></TableCell> : null}
      <TableCell><Skeleton className="h-9 w-24" /></TableCell>
    </TableRow>
  ));
}

function BulkEditorGrid({ ids }: { ids: string[] }) {
  const t = useMessages(productBulkEditMessages);
  const product = useMessages(productListMessages);
  const merge = useMessages(realtimeMergeMessages);
  const { code, salePrice, fmt } = useCurrency();
  const weightUnit = useWeightUnit();
  const fieldErrors = useMessages(fieldErrorMessages);
  const decimalPlaces = getDecimalPlaces(code);
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const canEdit = hasPermission(PERMISSIONS.PRODUCTS_EDIT);
  const canStock = hasPermission(PERMISSIONS.PRODUCTS_ADJUST_STOCK);
  // The choices need the profiles list; without it the column shows nothing to pick.
  const profiles = useQuery({ ...shippingProfilesQuery, enabled: hasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW) });
  const profileOptions = (profiles.data ?? []).map((profile) => ({
    value: profile.id,
    label: profile.isDefault
      ? product("shippingProfileDefault", { name: seededName(profile) })
      : profile.freeShipping ? product("shippingProfileFree", { name: seededName(profile) }) : seededName(profile),
  }));
  const query = useQuery({
    queryKey: [...queryKeys.products.all, "bulk-edit", ids.join(",")],
    queryFn: () => apiData(getApiV1AdminProductsBulkEdit({ query: { ids: ids.join(",") } })),
    enabled: ids.length > 0,
    staleTime: 0,
  });
  const loaded = useMemo(() => query.data?.products ?? [], [query.data]);
  const base = useMemo(
    () => Object.fromEntries(loaded.map((product) => [product.id, draftOf(product, (price, discount) => salePrice(price, discount))])),
    [loaded, salePrice],
  );
  const [edits, setEdits] = useState<Record<string, ProductTouches>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  // A save split over requests: how far it got (each row is sent until it has an answer, never again after).
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  // One retry key per exact request body: a repeat of a save whose answer was lost replays it.
  const retryKeys = useRef(new Map<string, string>());
  const draft = (id: string) => viewOf(base[id]!, edits[id]);
  // The first touch of a row pins the revision and values the edits are made against.
  const pinned = (current: Record<string, ProductTouches>, product: BulkProduct): ProductTouches =>
    current[product.id] ?? { revision: product.aggregateRevision, from: base[product.id]! };
  const touch = (product: BulkProduct, patch: Pick<ProductTouches, "isActive" | "pair" | "profileId">) =>
    setEdits((current) => ({ ...current, [product.id]: { ...pinned(current, product), ...patch } }));
  const touchWeight = (product: BulkProduct, skuId: string, grams: number | null) =>
    setEdits((current) => {
      const row = pinned(current, product);
      return { ...current, [product.id]: { ...row, weight: { ...row.weight, [skuId]: grams } } };
    });
  const touchStock = (product: BulkProduct, skuId: string, value: number | null) =>
    setEdits((current) => {
      const row = pinned(current, product);
      const counts = row.stock ?? {};
      // The version the count was typed against: the read the merchant saw when they first typed it.
      const stockVersion = counts[skuId]?.stockVersion ?? product.skus.find((sku) => sku.id === skuId)!.stockVersion;
      return { ...current, [product.id]: { ...row, stock: { ...counts, [skuId]: { value, stockVersion } } } };
    });
  /** Someone saved the product since its edits began: the save is refused until the merchant chooses. */
  const movedUnder = (product: BulkProduct) => edits[product.id] !== undefined && edits[product.id]!.revision !== product.aggregateRevision
    && changedIds.has(product.id);
  /**
   * Keep mine: the edits move onto the latest revision, keeping ONLY what the
   * merchant changed from the read they edited; everything else (the other half
   * of a price pair, a cell touched back to its value) takes the latest read, so
   * the next save never writes back a colleague's value the merchant never typed.
   */
  const keepMine = (product: BulkProduct) => {
    setEdits((current) => {
      const row = current[product.id];
      if (!row) return current;
      const latest = base[product.id]!;
      const from = row.from;
      const kept: ProductTouches = { revision: product.aggregateRevision, from: latest, ...(row.stock ? { stock: row.stock } : {}) };
      if (row.isActive !== undefined && row.isActive !== from.isActive) kept.isActive = row.isActive;
      if (row.profileId !== undefined && row.profileId !== from.profileId) kept.profileId = row.profileId;
      if (row.pair) {
        const price = row.pair.price !== from.pair.price ? row.pair.price : latest.pair.price;
        const compareAt = row.pair.compareAt !== from.pair.compareAt ? row.pair.compareAt : latest.pair.compareAt;
        if (!samePair({ price, compareAt }, latest.pair)) kept.pair = { price, compareAt };
      }
      const weight = Object.entries(row.weight ?? {}).filter(([skuId, grams]) => grams !== from.weight[skuId]);
      if (weight.length > 0) kept.weight = Object.fromEntries(weight);
      return { ...current, [product.id]: kept };
    });
    setFailures(({ [product.id]: _, ...rest }) => rest);
  };
  /** Take theirs: the row's edits are dropped and it shows the latest save. */
  const takeTheirs = (product: BulkProduct) => {
    setEdits(({ [product.id]: _, ...rest }) => rest);
    setFailures(({ [product.id]: _, ...rest }) => rest);
  };

  /** The other save's value of each cell the merchant touched that it changed too. */
  const theirValues = (row: BulkProduct): string[] => {
    const touches = edits[row.id];
    const latest = base[row.id];
    if (!touches || !latest) return [];
    const line = (field: string, value: string) => t("bulkEditTheirValue", { field, value });
    const money = (value: number | null) => (value === null ? merge("emptyValue") : fmt(value));
    const lines: string[] = [];
    if (touches.isActive !== undefined && latest.isActive !== touches.from.isActive) {
      lines.push(line(t("bulkEditStatus"), latest.isActive ? product("statusActive") : product("statusDraft")));
    }
    if (touches.pair && latest.pair.price !== touches.from.pair.price) lines.push(line(t("bulkEditPrice"), money(latest.pair.price)));
    if (touches.pair && latest.pair.compareAt !== touches.from.pair.compareAt) lines.push(line(t("bulkEditCompareAt"), money(latest.pair.compareAt)));
    if (touches.profileId !== undefined && latest.profileId !== touches.from.profileId) {
      lines.push(line(t("bulkEditShippingProfile"), profileOptions.find((option) => option.value === (latest.profileId ?? DEFAULT_PROFILE))?.label ?? merge("emptyValue")));
    }
    for (const skuId of Object.keys(touches.weight ?? {})) {
      const grams = latest.weight[skuId];
      if (grams !== touches.from.weight[skuId]) lines.push(line(t("bulkEditWeight"), grams === null || grams === undefined ? merge("emptyValue") : formatWeight(grams, weightUnit)));
    }
    return lines;
  };

  const changed = loaded.filter((product) => Object.keys(rowOf(product)).some((key) => key === "base" || key === "skus"));
  const changedIds = new Set(changed.map((product) => product.id));
  const priceProblem = (product: BulkProduct) => {
    const pair = draft(product.id).pair;
    if (product.hasOptions || samePair(pair, base[product.id]!.pair)) return null;
    if (pair.price === null || !Number.isFinite(pair.price) || pair.price < 0) return t("bulkEditPriceRequired");
    return storedFromPair(pair, decimalPlaces).problem ? t("bulkEditCompareAtHigher") : null;
  };
  const weightInvalid = (grams: number | null | undefined) => grams !== null && grams !== undefined && (!Number.isFinite(grams) || grams < 0 || grams > MAX_WEIGHT_GRAMS);
  const stockInvalid = (count: number | null | undefined) => count === null || count === undefined || count < 0;
  const problems = problemsAt(Object.fromEntries(changed.flatMap((product) => {
    const { stock, weight } = draft(product.id);
    return [
      [`bulk-price-${product.id}`, priceProblem(product)],
      ...product.skus.flatMap((sku) => [
        [`bulk-stock-${sku.id}`, sku.trackInventory && stockInvalid(stock[sku.id]) && fieldErrors("atLeast", { min: 0 })],
        [`bulk-weight-${sku.id}`, weightInvalid(weight[sku.id]) && t("bulkEditWeightInvalid", { max: formatWeight(MAX_WEIGHT_GRAMS, weightUnit) })],
      ]),
    ];
  })));

  /** A product as the save takes it: only the touched cells that differ from the latest read. */
  function rowOf(product: BulkProduct): BulkSaveRow {
    const was = base[product.id]!;
    const touches: Partial<ProductTouches> = edits[product.id] ?? {};
    const patch: NonNullable<BulkSaveRow["base"]> = {};
    if (touches.isActive !== undefined && touches.isActive !== was.isActive) patch.isActive = touches.isActive;
    if (!product.hasOptions && touches.pair && !samePair(touches.pair, was.pair)) {
      const stored = storedFromPair(touches.pair, decimalPlaces);
      // A missing price never gets here: the save bar stays invalid until it is entered.
      if (stored.price !== null) patch.price = stored.price;
      patch.discountType = "flat";
      patch.discountAmount = stored.discounted ? stored.discountAmount : 0;
      patch.discountPercentage = 0;
    }
    if (touches.profileId !== undefined && touches.profileId !== was.profileId) patch.shippingProfileId = touches.profileId;
    const skus = product.skus.flatMap((sku) => {
      const change: NonNullable<BulkSaveRow["skus"]>[number] = { id: sku.id };
      const grams = touches.weight?.[sku.id];
      if (sku.ships && touches.weight && sku.id in touches.weight && grams !== was.weight[sku.id]) change.weightGrams = grams === null || grams === undefined ? null : Math.round(grams);
      const count = touches.stock?.[sku.id];
      // Sent with the version it was counted against: a sale since refuses it, never books it back.
      if (sku.trackInventory && count && count.value !== null && (count.value !== was.stock[sku.id] || count.stockVersion !== sku.stockVersion)) {
        change.onHand = count.value;
        change.expectedStockVersion = count.stockVersion;
      }
      return Object.keys(change).length > 1 ? [change] : [];
    });
    return {
      id: product.id,
      // The revision the edits were made against, never one a refetch read since.
      expectedAggregateRevision: touches.revision ?? product.aggregateRevision,
      ...(Object.keys(patch).length > 0 ? { base: patch } : {}),
      ...(skus.length > 0 ? { skus } : {}),
    };
  }

  const save = async () => {
    const problems: Record<string, string> = {};
    const saved = new Set<string>();
    // Counts refused because the stock moved: shown again from the latest read, to count again.
    const recount: Array<[string, string]> = [];
    // One request for every row; rows the store could not take in one come back as `remaining` and go next.
    let pending = changed.map(rowOf);
    const total = pending.length;
    let first = true;
    while (pending.length > 0) {
      if (!first) setProgress({ done: total - pending.length, total });
      first = false;
      let outcome: ApiResult<typeof postApiV1AdminProductsBulkEdit>;
      try {
        const body = { products: pending };
        const text = JSON.stringify(body);
        const key = retryKeys.current.get(text) ?? crypto.randomUUID();
        retryKeys.current.set(text, key);
        outcome = await apiData(postApiV1AdminProductsBulkEdit({
          body,
          // The same body again (its answer was lost) replays the first answer; nothing is booked twice.
          headers: { "idempotency-key": key },
        }));
      } catch (error) {
        const message = getServerFnError(error, t("bulkEditRowFailed"));
        for (const row of pending) problems[row.id] = message;
        break;
      }
      for (const result of outcome.results) {
        if (result.status === "saved") {
          saved.add(result.id);
          continue;
        }
        if (result.code === "stock_version_conflict") {
          const skuId = /^skus\.(.+)\.onHand$/.exec(result.field ?? "")?.[1];
          if (skuId) recount.push([result.id, skuId]);
        }
        problems[result.id] = result.code === "product_revision_conflict" ? t("bulkEditRowChanged")
          : result.code === "stock_version_conflict" ? t("bulkEditStockChanged")
            // A count on a bundle: the dashboard's sentence, in its language, not the server's.
            : kitLineRefusalMessage(result.code) ?? (result.message || t("bulkEditRowFailed"));
      }
      const remaining = new Set(outcome.remaining);
      const next = pending.filter((row) => remaining.has(row.id));
      // A request that took nothing would loop: say so on the rows instead.
      if (next.length === pending.length) {
        for (const row of next) problems[row.id] = t("bulkEditRowFailed");
        break;
      }
      pending = next;
    }
    setProgress(null);
    setEdits((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([id]) => !saved.has(id)));
      for (const [id, skuId] of recount) {
        const { [skuId]: _, ...counts } = next[id]?.stock ?? {};
        if (next[id]) next[id] = { ...next[id], stock: counts };
      }
      return next;
    });
    setFailures(problems);
    await queryClient.invalidateQueries({ queryKey: queryKeys.products.all });
    const failed = Object.keys(problems).length;
    if (failed > 0) throw new SaveNotCompleted(t("bulkEditSomeFailed", { count: failed }));
  };

  useSaveBar({
    label: t("bulkEditTitle"),
    dirty: changed.length > 0,
    problems,
    save,
    discard: () => { setEdits({}); setFailures({}); },
  });

  const statusOptions = [
    { value: "active", label: product("statusActive") },
    { value: "draft", label: product("statusDraft") },
  ];

  /** One product's controls, laid out as a grid row (wide screens) or a stacked card (phones). */
  const partsOf = (product: BulkProduct) => {
    const next = draft(product.id);
    const problem = priceProblem(product);
    const single = !product.hasOptions ? product.skus[0] : undefined;
    const weightCell = (sku: BulkProduct["skus"][number] | undefined, label: string) => !sku || !sku.ships ? null : (
      <WeightInput
        id={`bulk-weight-${sku.id}`}
        className="w-24"
        aria-label={t("bulkEditWeightFor", { name: label })}
        disabled={!canEdit}
        grams={next.weight[sku.id] ?? null}
        aria-invalid={weightInvalid(next.weight[sku.id]) || undefined}
        onGramsChange={(grams) => touchWeight(product, sku.id, grams)}
      />
    );
    const ships = product.skus.some((sku) => sku.ships);
    const stockCell = (sku: BulkProduct["skus"][number] | undefined, label: string) => !sku ? <span className="text-muted-foreground">—</span>
      : !sku.trackInventory ? <span className="text-muted-foreground">{t("bulkEditNotTracked")}</span>
        : (
          <NumberInput
            id={`bulk-stock-${sku.id}`}
            integer
            className="w-24"
            aria-label={t("bulkEditOnHandFor", { name: label })}
            disabled={!canStock}
            value={next.stock[sku.id] ?? null}
            aria-invalid={stockInvalid(next.stock[sku.id]) || undefined}
            onValueChange={(value) => touchStock(product, sku.id, value)}
          />
        );
    return {
      heading: (
        <>
          <Link to="/admin/products/$productId/edit" params={{ productId: product.id }} className={cn(LINE_NAME_LINK, "text-body font-medium text-link")}>
            {product.name}
          </Link>
          {single ? <p className="font-mono text-body text-muted-foreground">{single.sku}</p> : null}
          {movedUnder(product) ? (
            <div role="alert" className="mt-1 space-y-1">
              <p className="text-body text-destructive">{t("bulkEditChangedElsewhere")}</p>
              {(() => {
                const theirs = theirValues(product);
                return theirs.length > 0
                  ? <ul className="text-body text-muted-foreground">{theirs.map((value) => <li key={value}>{value}</li>)}</ul>
                  : <p className="text-body text-muted-foreground">{t("bulkEditTheirOther")}</p>;
              })()}
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => keepMine(product)}>{merge("keepYours")}</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => takeTheirs(product)}>{merge("keepTheirs")}</Button>
              </div>
            </div>
          ) : failures[product.id] ? <p role="alert" className="text-body text-destructive">{failures[product.id]}</p> : null}
        </>
      ),
      status: (
        <SearchableSelect
          triggerClassName="w-28"
          ariaLabel={t("bulkEditStatusFor", { name: product.name })}
          disabled={!canEdit}
          value={next.isActive ? "active" : "draft"}
          onValueChange={(value) => touch(product, { isActive: value === "active" })}
          options={statusOptions}
        />
      ),
      price: product.hasOptions ? null : (
        <>
          <MoneyInput
            id={`bulk-price-${product.id}`}
            currencyCode={code}
            className="w-32"
            aria-label={t("bulkEditPriceFor", { name: product.name })}
            aria-invalid={problem ? true : undefined}
            disabled={!canEdit}
            value={next.pair.price}
            onValueChange={(price) => touch(product, { pair: { ...next.pair, price } })}
          />
          {problem ? <p className="text-body text-destructive">{problem}</p> : null}
        </>
      ),
      compareAt: product.hasOptions ? null : (
        <MoneyInput
          currencyCode={code}
          className="w-32"
          aria-label={t("bulkEditCompareAtFor", { name: product.name })}
          disabled={!canEdit}
          value={next.pair.compareAt}
          onValueChange={(compareAt) => touch(product, { pair: { ...next.pair, compareAt } })}
        />
      ),
      stock: product.hasOptions ? null : stockCell(single, product.name),
      profile: ships && profileOptions.length > 1 ? (
        <SearchableSelect
          triggerClassName="w-36"
          ariaLabel={t("bulkEditShippingProfileFor", { name: product.name })}
          disabled={!canEdit}
          value={next.profileId ?? DEFAULT_PROFILE}
          onValueChange={(value) => touch(product, { profileId: value === DEFAULT_PROFILE ? null : value })}
          options={profileOptions}
        />
      ) : null,
      weight: product.hasOptions ? null : weightCell(single, product.name),
      variants: product.hasOptions ? product.skus.map((sku) => ({
        sku,
        stock: stockCell(sku, `${product.name} ${sku.label ?? ""}`),
        weight: weightCell(sku, `${product.name} ${sku.label ?? ""}`),
      })) : [],
    };
  };

  // The profiles say whether they get a column: waiting for them keeps the others from moving once drawn.
  const pending = query.isPending || (profiles.isLoading && profiles.failureCount === 0);
  const frame = useRef<HTMLDivElement>(null);
  // Every product ships by the one profile there is: a column of nothing to choose is no column.
  const showProfiles = profileOptions.length > 1;
  const { profile, ...always } = GRID;
  const grid = useFitsGrid(frame, Object.values(always).reduce((sum, width) => sum + width, showProfiles ? profile : 0));
  const skeletonShown = useShownAfter(pending);
  // Products deleted (or put in trash) since they were chosen are not in the read.
  const missing = pending ? 0 : Math.max(0, ids.length - loaded.length);

  return (
    <Page width="index">
      <PageHeader backTo="/admin/products" title={t("bulkEditTitle")} meta={t("bulkEditMeta", { count: pending ? ids.length : loaded.length })} />
      {query.isError ? (
        <ErrorState onRetry={() => void query.refetch()} />
      ) : !pending && loaded.length === 0 ? (
        <EmptyState
          icon={PackageSearch}
          title={t("bulkEditGoneTitle")}
          description={t("bulkEditGoneBody")}
          action={<Button asChild><Link to="/admin/products">{t("bulkEditChooseProducts")}</Link></Button>}
          help={false}
        />
      ) : (
        <Card className="overflow-clip p-0" aria-busy={pending || undefined}>
          <span className="sr-only" role="status" aria-live="polite">{pending && skeletonShown ? t("bulkEditLoading") : ""}</span>
          {progress ? <p className="px-4 pt-3 text-body text-muted-foreground" role="status">{t("bulkEditSaving", progress)}</p> : null}
          {missing > 0 ? (
            <Alert className="m-4"><AlertDescription>{t("bulkEditSomeGone", { count: missing })}</AlertDescription></Alert>
          ) : null}
          <div ref={frame} className="@container">
            {grid ? (
              <Table compact>
                <TableHeader>
                  <TableRow>
                    <TableHead data-name="">{t("bulkEditProduct")}</TableHead>
                    <TableHead>{t("bulkEditStatus")}</TableHead>
                    <TableHead>{t("bulkEditPrice")}</TableHead>
                    <TableHead>{t("bulkEditCompareAt")}</TableHead>
                    <TableHead>{t("bulkEditOnHand")}</TableHead>
                    {showProfiles ? <TableHead>{t("bulkEditShippingProfile")}</TableHead> : null}
                    <TableHead>{t("bulkEditWeight")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className={cn(pending && !skeletonShown && "invisible")}>
                  {pending ? <BulkEditorSkeleton rows={ids.length} profiles={showProfiles} /> : null}
                  {loaded.map((product) => {
                    const part = partsOf(product);
                    return (
                      <Fragment key={product.id}>
                        <TableRow>
                          <TableCell data-name="">{part.heading}</TableCell>
                          <TableCell>{part.status}</TableCell>
                          {product.hasOptions ? (
                            <TableCell colSpan={2}><span className="text-muted-foreground">{t("bulkEditPricesPerVariant")}</span></TableCell>
                          ) : (
                            <>
                              <TableCell>{part.price}</TableCell>
                              <TableCell>{part.compareAt}</TableCell>
                            </>
                          )}
                          <TableCell>{part.stock}</TableCell>
                          {showProfiles ? <TableCell>{part.profile}</TableCell> : null}
                          <TableCell>{part.weight}</TableCell>
                        </TableRow>
                        {part.variants.map((variant) => (
                          <TableRow key={variant.sku.id}>
                            <TableCell data-name="" colSpan={4}>
                              <div className="ps-5">
                                <p>{variant.sku.label}</p>
                                <p className="font-mono wrap-anywhere text-muted-foreground">{variant.sku.sku}</p>
                              </div>
                            </TableCell>
                            <TableCell>{variant.stock}</TableCell>
                            {showProfiles ? <TableCell /> : null}
                            <TableCell>{variant.weight}</TableCell>
                          </TableRow>
                        ))}
                      </Fragment>
                    );
                  })}
                </TableBody>
              </Table>
            ) : (
              // Too narrow for the grid (a phone, a tablet, a small laptop): one card per product, nothing off screen.
              <ul className="divide-y">
                {pending && skeletonShown ? ids.slice(0, 50).map((id) => (
                  <li key={id} aria-hidden="true" data-slot="skeleton" className="space-y-3 p-4">
                    <Skeleton className="h-3.5 w-48 max-w-full" />
                    <Skeleton className="h-24 w-full" />
                  </li>
                )) : null}
                {loaded.map((product) => {
                  const part = partsOf(product);
                  return (
                    <li key={product.id} className="space-y-3 p-4" data-slot="bulk-edit-card">
                      <div>{part.heading}</div>
                      <dl className={CARD_FIELDS}>
                        <CardField label={t("bulkEditStatus")}>{part.status}</CardField>
                        {product.hasOptions ? <CardField words label={t("bulkEditPrice")}>{t("bulkEditPricesPerVariant")}</CardField> : null}
                        <CardField label={t("bulkEditPrice")}>{part.price}</CardField>
                        <CardField label={t("bulkEditCompareAt")}>{part.compareAt}</CardField>
                        <CardField label={t("bulkEditOnHand")}>{part.stock}</CardField>
                        <CardField label={t("bulkEditShippingProfile")}>{part.profile}</CardField>
                        <CardField label={t("bulkEditWeight")}>{part.weight}</CardField>
                      </dl>
                      {part.variants.map((variant) => (
                        <div key={variant.sku.id} className="space-y-2 border-s ps-3 @lg:grid @lg:grid-cols-3 @lg:items-end @lg:gap-x-4 @lg:space-y-0 @lg:border-s-0 @lg:ps-0">
                          <div className="min-w-0 text-body">
                            <p>{variant.sku.label}</p>
                            <p className="font-mono wrap-anywhere text-muted-foreground">{variant.sku.sku}</p>
                          </div>
                          <dl className="space-y-2 @lg:contents @lg:space-y-0">
                            <CardField label={t("bulkEditOnHand")}>{variant.stock}</CardField>
                            <CardField label={t("bulkEditWeight")}>{variant.weight}</CardField>
                          </dl>
                        </div>
                      ))}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {!canStock ? (
            <Alert className="m-4"><AlertDescription>{t("bulkEditNoStockPermission")}</AlertDescription></Alert>
          ) : null}
        </Card>
      )}
    </Page>
  );
}
