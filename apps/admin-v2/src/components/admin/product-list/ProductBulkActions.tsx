import { Suspense, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { ChevronDown } from "lucide-react";
import {
  postApiV1AdminCollectionsByIdProducts,
  postApiV1AdminProductsBulkUpdate,
} from "@scalius/api-client/sdk";
import { normalizeCollectionConfig } from "@scalius/core/modules/collections/browser";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { LayoutField } from "~/components/admin/layouts/LayoutField";
import { inChunks, useResourceMutation } from "~/components/admin/resource/ResourceListPage";
import { BulkMenuItem } from "~/components/admin/data-table/BulkMenuItem";
import type { BulkRun } from "~/components/admin/data-table/BulkSelection";
import type { BulkTarget } from "~/lib/bulk-selection";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { MAX_LABEL_SKUS } from "~/components/admin/barcode-labels/barcode-label-search";
import { apiData } from "~/lib/api";
import { getServerFnError } from "~/lib/api-helpers";
import { queryKeys } from "~/lib/query-keys";
import { productVariantsQueryOptions } from "~/lib/api-query-options/products";
import { categoryFormOptionsQueryOptions } from "~/lib/api-query-options/categories";
import { collectionsQueryOptions } from "~/lib/api-query-options/collections";
import { useMessages } from "~/i18n";
import { productListMessages } from "~/i18n/product-list";
import { resourceMessages } from "~/i18n/resource";
import type { ProductListItem } from "./product-columns";
import { downloadPagedExport } from "~/components/admin/store-transfer/export-download";
import { useCommand } from "~/lib/use-command";
import { lazy } from "~/lib/lazy";

/** Products the bulk editor opens at once (its read's limit). */
const BULK_EDIT_MAX = 50;

// Sales channels (MARKETS-DESIGN D6): the publish dialog loads with its first use.
const PublicationsDialog = lazy(() => import("./PublicationsDialog").then((module) => ({ default: module.PublicationsDialog })));

type Picker = "category" | "addToCollection" | "removeFromCollection" | "layout";

const INVALIDATE = [
  queryKeys.products.all,
  queryKeys.collections.all,
  queryKeys.categories.all,
  queryKeys.dashboard.all,
] as const;

const claims = (rows: ProductListItem[]) =>
  rows.map((row) => ({ id: row.id, expectedAggregateRevision: row.aggregateRevision }));

/**
 * The products list's bulk actions (Polaris IndexTable): two promoted status
 * actions and a menu for collections and category, each in a small dialog.
 * On "all matching" products the status, category and channel actions send
 * the list's `filter` and the API walks the products itself; collections and
 * labels act on ticked rows only. A layout goes the way a category does.
 */
export function ProductBulkActions({ target, filter, done, run }: {
  target: BulkTarget<ProductListItem>;
  filter: Record<string, unknown>;
  done: () => void;
  run: BulkRun;
}) {
  const t = useMessages(productListMessages);
  const r = useMessages(resourceMessages);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [publishing, setPublishing] = useState<"publish" | "unpublish" | null>(null);
  const [choice, setChoice] = useState("");
  const [layout, setLayout] = useState<string | null>(null);
  const rows = target.kind === "rows" ? target.rows : [];
  const matching = target.kind === "matching";
  // Collections, labels, the editor and the file take the ticked rows: on every match they stay, and say so.
  const tickedOnly = matching ? r("tickedRowsOnly") : undefined;
  const count = matching ? target.count : rows.length;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  /** Runs one change on the selection: ticked rows by claim, or every match on the server. */
  const update = async (changes: { isActive?: boolean; categoryId?: string; layout?: string | null }, label: string) => {
    let changed = 0;
    const skipped: string[] = [];
    if (matching) {
      const totals = await run.matching(label, async (cursor) => {
        const result = await apiData(postApiV1AdminProductsBulkUpdate({ body: { ...changes, matching: { filter, ...(cursor ? { cursor } : {}) } } }));
        skipped.push(...result.skipped.map((row) => row.name));
        return result.matching ?? { processed: 0, skipped: 0, next: null };
      });
      return { ...totals, changed: totals.processed, skipped };
    }
    await inChunks(rows, async (chunk) => {
      const result = await apiData(postApiV1AdminProductsBulkUpdate({ body: { products: claims(chunk), ...changes } }));
      changed += result.products.length;
      skipped.push(...result.skipped.map((row) => row.name));
    });
    return { changed, skipped, stopped: false };
  };

  const setStatus = useResourceMutation(async (isActive: boolean) => {
    const { changed, skipped, stopped } = await update({ isActive }, t(isActive ? "settingActive" : "settingDraft"));
    if (stopped) {
      toast.warning(t(isActive ? "bulkActivated" : "bulkDrafted", { count: changed }), { description: r("bulkStopped", { count: changed }) });
      return;
    }
    // Products without a price stay as they were; say which, and whether anything changed.
    if (skipped.length === 0) {
      toast.success(t(isActive ? "bulkActivated" : "bulkDrafted", { count: changed }));
      return;
    }
    const why = skipped.length > 1
      ? t("needsPriceMore", { name: skipped[0]!, count: skipped.length - 1 })
      : t("needsPrice", { name: skipped[0]! });
    if (changed === 0) toast.error(t("nothingChanged"), { description: why });
    else toast.warning(t("bulkActivated", { count: changed }), { description: why });
  }, INVALIDATE);
  // Setting live products as draft hides them from the store: confirm first, naming how many.
  const liveCount = matching ? count : rows.filter((row) => row.isActive).length;
  const [confirmDraft, setConfirmDraft] = useState(false);
  const printLabels = useCommand({
    mutationFn: async () => {
      const variantIds: string[] = [];
      for (const row of rows) {
        const { variants } = await queryClient.fetchQuery(productVariantsQueryOptions(row.id));
        variantIds.push(...variants.filter((variant) => !variant.deletedAt).map((variant) => variant.id));
        if (variantIds.length >= MAX_LABEL_SKUS) break;
      }
      return variantIds.slice(0, MAX_LABEL_SKUS);
    },
    onSuccess: (variantIds) => void navigate({ to: "/admin/inventory/labels", search: { variants: variantIds.join(",") } }),
    onError: (error) => toast.error(getServerFnError(error, r("actionFailed"))),
  });

  const { data: categoryData } = useQuery({ ...categoryFormOptionsQueryOptions(), enabled: picker === "category" });
  const { data: collectionData } = useQuery({
    ...collectionsQueryOptions({ page: 1, limit: 100 }),
    enabled: picker === "addToCollection" || picker === "removeFromCollection",
  });
  // Only hand-picked collections take products; automatic ones follow their rule.
  const manualCollections = (collectionData?.collections ?? [])
    .filter((collection) => normalizeCollectionConfig(collection.config).source === "manual");
  const options = picker === "category"
    ? (categoryData?.categories ?? []).map((category) => ({ value: category.id, label: category.name }))
    : manualCollections.map((collection) => ({ value: collection.id, label: collection.name }));

  const change = useResourceMutation(async ({ kind, id }: { kind: Picker; id: string }) => {
    if (kind === "layout") return update({ layout }, t("changingLayout"));
    if (kind === "category") {
      return update({ categoryId: id }, t("changingCategory"));
    }
    let expectedRevision = manualCollections.find((collection) => collection.id === id)?.revision ?? 1;
    await inChunks(rows, async (chunk) => {
      const ids = chunk.map((row) => row.id);
      const result = await apiData(postApiV1AdminCollectionsByIdProducts({
        path: { id },
        body: { expectedRevision, ...(kind === "addToCollection" ? { add: ids } : { remove: ids }) },
      }));
      expectedRevision = result.collection.revision;
    });
  }, INVALIDATE);

  const open = (next: Picker) => {
    setChoice("");
    setLayout(null);
    setPicker(next);
  };
  const busy = setStatus.isPending || change.isPending;
  // The Shopify product CSV of the ticked products (Settings → Import and export has the whole catalogue).
  const exporting = useCommand({
    mutationFn: () => downloadPagedExport("products", undefined, rows.map((row) => row.id)),
    onSuccess: () => toast.success(t("exported")),
    onError: () => toast.error(t("exportFailed")),
  });
  const openBulkEditor = () => {
    if (rows.length > BULK_EDIT_MAX) {
      toast.error(t("bulkEditTooMany", { count: BULK_EDIT_MAX }));
      return;
    }
    void navigate({ to: "/admin/products/bulk-edit", search: { ids: rows.map((row) => row.id).join(",") } });
  };

  return (
    <>
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => setStatus.mutate({ variables: true }, { onSuccess: done })}
      >
        {t("setActive")}
      </Button>
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => (liveCount > 0 ? setConfirmDraft(true) : setStatus.mutate({ variables: false }, { onSuccess: done }))}
      >
        {t("setDraft")}
      </Button>
      <ConfirmDialog
        open={confirmDraft}
        onOpenChange={setConfirmDraft}
        title={t("draftConfirmTitle", { count })}
        description={t("draftConfirmBody", { count: liveCount })}
        confirmLabel={t("setDraft")}
        // Reversible (Set as active undoes it): a primary button, not a destructive one.
        variant="default"
        cancelLabel={r("cancel")}
        loadingLabel={r("working")}
        isLoading={setStatus.isPending}
        onConfirm={() => setStatus.mutate({ variables: false }, {
          onSuccess: done,
          onSettled: () => setConfirmDraft(false),
        })}
      />
      {matching ? null : (
        <Button variant="outline" disabled={busy} onClick={openBulkEditor}>
          {t("bulkEdit")}
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" disabled={busy}>
            {r("moreActions")}
            <ChevronDown className="ms-1 h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {matching ? <BulkMenuItem label={t("bulkEdit")} hint={tickedOnly} onSelect={openBulkEditor} /> : null}
          <BulkMenuItem label={t("addToCollection")} hint={tickedOnly} onSelect={() => open("addToCollection")} />
          <BulkMenuItem label={t("removeFromCollection")} hint={tickedOnly} onSelect={() => open("removeFromCollection")} />
          <DropdownMenuItem onSelect={() => open("category")}>{t("changeCategory")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => open("layout")}>{t("changeLayout")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setPublishing("publish")}>{t("makeAvailable")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setPublishing("unpublish")}>{t("makeUnavailable")}</DropdownMenuItem>
          <BulkMenuItem label={t("printLabels")} hint={tickedOnly} disabled={printLabels.isPending} onSelect={() => printLabels.mutate()} />
          <BulkMenuItem label={t("exportSelected")} hint={tickedOnly} disabled={exporting.isPending} onSelect={() => exporting.mutate()} />
        </DropdownMenuContent>
      </DropdownMenu>

      {publishing ? (
        <Suspense fallback={null}>
          <PublicationsDialog
            action={publishing}
            target={target}
            filter={filter}
            bulk={run}
            open
            onOpenChange={() => setPublishing(null)}
            onDone={() => {
              setPublishing(null);
              done();
            }}
          />
        </Suspense>
      ) : null}
      <Dialog open={picker !== null} onOpenChange={change.guardClose((next) => { if (!next) setPicker(null); })}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {picker === "layout"
                ? t("changeLayoutTitle", { count })
                : picker === "category"
                ? t("changeCategoryTitle", { count })
                : picker === "removeFromCollection"
                  ? t("removeFromCollectionTitle", { count })
                  : t("addToCollectionTitle", { count })}
            </DialogTitle>
            <DialogDescription>
              {picker === "layout" ? t("changeLayoutHelp") : picker === "category" ? t("changeCategoryHelp") : t("manualCollectionsHelp")}
            </DialogDescription>
          </DialogHeader>
          {picker === "layout" ? (
            <LayoutField kind="product" value={layout} onChange={setLayout} follows={{ categories: null, label: "sameAsCategory" }} />
          ) : <SearchableSelect
            value={choice}
            onValueChange={setChoice}
            options={options}
            placeholder={picker === "category" ? t("chooseCategory") : t("chooseCollection")}
            searchPlaceholder={picker === "category" ? t("searchCategories") : t("searchCollections")}
            emptyMessage={picker === "category" ? r("noResults") : t("noManualCollections")}
            ariaLabel={picker === "category" ? t("category") : t("collection")}
            triggerClassName="w-full"
          />}
          <DialogFooter>
            <Button variant="outline" disabled={change.isPending} onClick={() => setPicker(null)}>
              {r("cancel")}
            </Button>
            <Button
              disabled={picker !== "layout" && !choice}
              loading={change.isPending}
              onClick={() => picker && change.mutate(
                {
                  variables: { kind: picker, id: choice },
                  success: picker === "layout" ? t("layoutChanged") : picker === "category"
                    ? t("categoryChanged")
                    : picker === "addToCollection" ? t("addedToCollection") : t("removedFromCollection"),
                },
                {
                  onSuccess: () => {
                    setPicker(null);
                    done();
                  },
                },
              )}
            >
              {t("apply")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
