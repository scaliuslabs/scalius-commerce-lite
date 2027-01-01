import React from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, X } from "lucide-react";
import type { getApiV1AdminOrdersCatalogProducts } from "@scalius/api-client/sdk";
import { Button } from "@/components/ui/button";
import { ProductSearch } from "./ProductSearch";
import { ItemSelection } from "./ItemSelection";
import { productQueryOptions, productVariantsQueryOptions } from "@/lib/api-query-options/products";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { useCurrency } from "@/hooks/use-currency";
import { checkLineProperties, customizationFromView, type LinePropertiesCheck } from "./order-line-properties";
import { normalizeProductRead, normalizeVariants, orderLineFor } from "./order-line";
import { linePropertyErrors, linePropertyFieldId, type LinePropertyError } from "./LinePropertyFields";
import { orderCatalogProductsQueryOptions } from "@/lib/api-query-options/orders";
import type { ApiResult } from "@/lib/api";
import { useDebounce } from "@/hooks/use-debounce";
import type { OrderItem, Product } from "./types";
import { exceededStockMessage, remainingStockForNewOrderLine } from "./manual-order-stock";
import { useLocale, useMessages } from "@/i18n";
import { orderFormMessages } from "@/i18n/order-form";

const ORDER_CATALOG_PAGE_SIZE = 10;
const ORDER_CATALOG_SEARCH_DEBOUNCE_MS = 300;
type ProductVariant = Product["variants"][number];
type CatalogProduct = ApiResult<typeof getApiV1AdminOrdersCatalogProducts>["products"][number];
function normalizeCatalogProduct(product: CatalogProduct): Product {
  return {
    // Catalog rows carry the buyer inputs, so picking one needs only its SKUs.
    customization: customizationFromView(product.customization),
    customizationView: product.customization,
    id: product.id,
    name: product.name,
    price: product.price,
    discountPercentage: product.discountPercentage ?? null,
    discountType: product.discountType ?? null,
    discountAmount: product.discountAmount ?? null,
    variantCount: product.variantCount ?? 0,
    primaryImage: product.primaryImage,
    priceRange: product.priceRange,
    availableStock: product.availableStock,
    variants: [],
  };
}

/** The inputs a line of this SKU takes: the product's own, and the apps' that apply to the SKU. */
function inputsFor(product: Product, variantId: string | null): NonNullable<Product["customization"]> | null {
  return product.customizationView !== undefined ? customizationFromView(product.customizationView, variantId) : product.customization ?? null;
}

/**
 * Adds an item to an order: the search, the option and quantity of a product
 * that has several, and the buyer inputs it asks for. A new order and an edit
 * of a placed one add through it, at today's price and within today's stock.
 */
export function ProductPicker({ staged, onAdd, refuse, error, inputRef, placeholder }: {
  /** What the page holds that is not on a saved order yet: it takes from the same stock. */
  staged: readonly OrderItem[];
  onAdd: (line: OrderItem, variant: ProductVariant, product: Product) => void;
  /** Why this item can't join the order at all. */
  refuse?: (variant: ProductVariant) => string | null;
  /** What is wrong with the page's list of items, said under the search. */
  error?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  placeholder?: string;
}) {
  const t = useMessages(orderFormMessages);
  const locale = useLocale();
  const queryClient = useQueryClient();
  const { code, fmt } = useCurrency();
  const minorFactor = 10 ** getDecimalPlaces(code);
  // The buyer inputs typed for the product being added, and why the last Add was refused.
  const [propertyValues, setPropertyValues] = React.useState<Record<string, string>>({});
  // The app choices staff ticked the buyer agrees to (a decline's agreement), by field key.
  const [propertyAgreed, setPropertyAgreed] = React.useState<ReadonlySet<string>>(new Set());
  const [propertyErrors, setPropertyErrors] = React.useState<LinePropertyError[]>([]);

  const [searchTerm, setSearchTerm] = React.useState("");
  const debouncedSearch = useDebounce(
    searchTerm.trim(),
    ORDER_CATALOG_SEARCH_DEBOUNCE_MS,
  );
  const productQuery = useInfiniteQuery(
    orderCatalogProductsQueryOptions({
      search: debouncedSearch,
      limit: ORDER_CATALOG_PAGE_SIZE,
      language: locale,
    }),
  );
  const displayedProducts = React.useMemo(() => {
    const byId = new Map<string, Product>();
    for (const page of productQuery.data?.pages ?? []) {
      for (const product of page.products) {
        byId.set(product.id, normalizeCatalogProduct(product));
      }
    }
    return [...byId.values()];
  }, [productQuery.data]);
  const totalProducts = productQuery.data?.pages[0]?.pagination.total ?? 0;
  const isDebouncing = searchTerm.trim() !== debouncedSearch;
  const isInitialProductLoading = isDebouncing || productQuery.isPending
    || (productQuery.isFetching && displayedProducts.length === 0);
  const isInitialProductError = productQuery.isError
    && displayedProducts.length === 0;

  // The product whose variant is being chosen (products with several variants).
  const [selectedProduct, setSelectedProduct] = React.useState<Product | null>(null);
  const [selectedVariant, setSelectedVariant] = React.useState<string>("");
  const [isLoadingVariants, setIsLoadingVariants] = React.useState(false);
  const [quantity, setQuantity] = React.useState<number>(1);
  // Why the last pick couldn't be added (out of stock, variants failed).
  const [pickerMessage, setPickerMessage] = React.useState<string | null>(null);
  const variantLoadTokenRef = React.useRef(0);
  const ownInputRef = React.useRef<HTMLInputElement>(null);
  const searchRef = inputRef ?? ownInputRef;

  const clearProductSelection = () => {
    variantLoadTokenRef.current += 1;
    setIsLoadingVariants(false);
    setSelectedProduct(null);
    setPropertyValues({});
    setPropertyAgreed(new Set());
    setPropertyErrors([]);
    setSelectedVariant("");
    setQuantity(1);
    searchRef.current?.focus();
  };

  /** Adds one line unless it would exceed the tracked stock. */
  const addLine = (
    product: Product,
    variant: ProductVariant,
    lineQuantity: number,
    inputs: Extract<LinePropertiesCheck, { ok: true }> | null = null,
  ) => {
    const refused = refuse?.(variant);
    if (refused) {
      setPickerMessage(`${product.name}: ${refused}`);
      return false;
    }
    const remainingStock = remainingStockForNewOrderLine(variant, staged);
    if (remainingStock !== null && lineQuantity > remainingStock) {
      setPickerMessage(`${product.name}: ${exceededStockMessage(remainingStock)}`);
      return false;
    }
    setPickerMessage(null);
    onAdd(orderLineFor(product, variant, lineQuantity, { minorFactor, inputs }), variant, product);
    return true;
  };

  const showVariants = (product: Product, all: ProductVariant[]) => {
    // A SKU or barcode typed or scanned whole names its variant: nothing is left to choose.
    const code = searchTerm.trim().toLowerCase();
    const named = code ? all.filter((variant) => variant.sku.toLowerCase() === code || variant.barcode?.toLowerCase() === code) : [];
    const variants = named.length === 1 ? named : all;
    if (variants.length === 0) {
      setPickerMessage(`${product.name}: ${t("noActiveVariant")}`);
      clearProductSelection();
      return;
    }
    // One variant and nothing to ask: add it straight away at quantity 1, as Shopify does.
    if (variants.length === 1 && !inputsFor(product, variants[0]!.id)) {
      addLine(product, variants[0]!, 1);
      clearProductSelection();
      return;
    }
    setSelectedProduct({ ...product, variants: all, variantCount: all.length });
    setSelectedVariant(variants.length === 1 ? variants[0]!.id : "");
    setPropertyValues({});
    setPropertyAgreed(new Set());
    setPropertyErrors([]);
    setQuantity(1);
    setTimeout(() => document.getElementById("variant-select-trigger")?.focus(), 0);
  };

  const selectProduct = (product: Product) => {
    const loadToken = variantLoadTokenRef.current + 1;
    variantLoadTokenRef.current = loadToken;
    setPickerMessage(null);
    const knownVariants = product.variants || [];
    if (knownVariants.length > 0 || (product.variantCount ?? 0) === 0) {
      showVariants(product, knownVariants);
      return;
    }

    setSelectedProduct({ ...product, variants: [] });
    setIsLoadingVariants(true);
    // Rows that carry their buyer inputs need only the SKUs; any other product is read whole.
    const known = product.customization;
    const read = known !== undefined
      ? queryClient.ensureQueryData(productVariantsQueryOptions(product.id)).then((result) => ({ variants: normalizeVariants(result), customization: known }))
      : queryClient.ensureQueryData(productQueryOptions(product.id)).then(normalizeProductRead);
    void read
      .then(({ variants, customization }) => {
        if (variantLoadTokenRef.current !== loadToken) return;
        setIsLoadingVariants(false);
        showVariants({ ...product, customization }, variants);
      })
      .catch(() => {
        if (variantLoadTokenRef.current !== loadToken) return;
        setPickerMessage(t("variantsFailed"));
        clearProductSelection();
      });
  };

  const handleAddItem = () => {
    if (!selectedProduct) return;
    const variant = selectedProduct.variants.find((v) => v.id === selectedVariant);
    if (!variant) {
      setPickerMessage(t("chooseVariantFirst"));
      return;
    }
    // The buyer's own check (shared `lineInputIssues`): a message under every field to fix.
    const schema = inputsFor(selectedProduct, variant.id);
    // Only the inputs this SKU takes: an app input typed for another SKU is not this line's.
    const values = Object.fromEntries(Object.entries(propertyValues).filter(([key]) => schema?.fields.some((field) => field.key === key)));
    const errors = schema ? linePropertyErrors(schema, values, t, propertyAgreed) : [];
    // The server's strict check stays the last gate (the same rule, as one answer).
    const inputs = checkLineProperties(schema, values, propertyAgreed);
    if (errors.length === 0 && !inputs.ok) {
      const field = schema?.fields.find((candidate) => candidate.key === inputs.key) ?? schema?.fields[0];
      errors.push({ key: field?.key ?? "", message: t("inputInvalid", { label: field?.label ?? "" }) });
    }
    if (!inputs.ok || errors.length > 0) {
      setPropertyErrors(errors);
      if (errors[0]) document.getElementById(linePropertyFieldId(errors[0].key))?.focus();
      return;
    }
    setPropertyErrors([]);
    if (addLine(selectedProduct, variant, quantity, inputs)) clearProductSelection();
  };

  return (
    <>
      <div className="space-y-2">
        <ProductSearch
          inputRef={searchRef}
          searchTerm={searchTerm}
          setSearchTerm={setSearchTerm}
          displayedProducts={displayedProducts}
          hasMore={Boolean(productQuery.hasNextPage)}
          loadMoreProducts={() => void productQuery.fetchNextPage()}
          totalProducts={totalProducts}
          isLoading={isInitialProductLoading}
          isError={isInitialProductError}
          isLoadingMore={productQuery.isFetchingNextPage}
          isLoadMoreError={productQuery.isFetchNextPageError}
          retry={() => void productQuery.refetch()}
          selectProduct={selectProduct}
          placeholder={placeholder}
          invalid={Boolean(error || pickerMessage)}
        />
        {pickerMessage || error ? (
          <p className="text-body text-destructive" role="alert">
            {pickerMessage ?? error}
          </p>
        ) : null}
      </div>

      {selectedProduct ? (
        <div className="space-y-3 border-t pt-4">
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-body font-medium">{selectedProduct.name}</p>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={clearProductSelection}
              aria-label={t("clearProduct")}
            >
              <X className="size-4" />
            </Button>
          </div>
          {isLoadingVariants ? (
            <p className="flex items-center gap-2 text-body text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {t("loadingVariants")}
            </p>
          ) : (
            <ItemSelection
              staged={staged}
              selectedProduct={selectedProduct}
              selectedVariant={selectedVariant}
              setSelectedVariant={setSelectedVariant}
              quantity={quantity}
              setQuantity={setQuantity}
              handleAddItem={handleAddItem}
              buyerInputs={inputsFor(selectedProduct, selectedVariant || null) ? {
                schema: inputsFor(selectedProduct, selectedVariant || null)!,
                values: propertyValues,
                errors: propertyErrors,
                onChange: (key, value) => {
                  setPropertyValues((current) => ({ ...current, [key]: value }));
                  // Another choice is another agreement: asked again.
                  setPropertyAgreed((current) => { const next = new Set(current); next.delete(key); return next; });
                  setPropertyErrors((current) => current.filter((entry) => entry.key !== key));
                },
                agreed: propertyAgreed,
                onAgree: (key, agreed) => {
                  setPropertyAgreed((current) => { const next = new Set(current); if (agreed) next.add(key); else next.delete(key); return next; });
                  setPropertyErrors((current) => current.filter((entry) => entry.key !== key));
                },
                surcharge: (priceMinor) => fmt(priceMinor / minorFactor),
              } : null}
            />
          )}
        </div>
      ) : null}
    </>
  );
}
