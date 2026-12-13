// How an app's `resource-picker` finds records and names the ones it holds:
// the dashboard's own searches (the reads its own pickers use), and the
// batched reads that name chosen ids. Each resource is held to the staff
// member's permission to see it; the picker never shows what they could not
// open themselves.
import {
  getApiV1AdminCollections,
  getApiV1AdminCustomers,
  getApiV1AdminOrders,
  getApiV1AdminProducts,
  getApiV1AdminProductsSkuOptions,
  getApiV1AdminResourcesCustomers,
  getApiV1AdminResourcesOrders,
  getApiV1AdminResourcesVariantsById,
} from "@scalius/api-client/sdk";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import type { PluginUiPickerResource } from "@scalius/shared/plugins/ui";
import type { SearchableSelectLoader } from "~/components/ui/searchable-select";
import { apiData } from "~/lib/api";
import { collectionsByIdsQueryOptions } from "~/lib/api-query-options/collections";
import { categoryFormOptionsQueryOptions } from "~/lib/api-query-options/categories";
import { productsByIdsQueryOptions } from "~/lib/api-query-options/products";
import { formatOrderNumber } from "~/lib/order-number";
import type { QueryClient } from "@tanstack/react-query";

const PAGE_SIZE = 20;

/** The permission that lets staff see a resource (the one its own list and search read under). */
export const PICKER_PERMISSION: Record<PluginUiPickerResource, string> = {
  product: PERMISSIONS.PRODUCTS_VIEW,
  variant: PERMISSIONS.PRODUCTS_VIEW,
  customer: PERMISSIONS.CUSTOMERS_VIEW,
  collection: PERMISSIONS.COLLECTIONS_VIEW,
  category: PERMISSIONS.CATEGORIES_VIEW,
  order: PERMISSIONS.ORDERS_VIEW,
};

const customerName = (customer: { name?: string | null; phone?: string | null; email?: string | null }) => customer.name || customer.phone || customer.email || "";
const skuName = (item: { productName: string; options: Array<{ value: string }> }) =>
  [item.productName, item.options.map((option) => option.value).join(" / ")].filter(Boolean).join(" · ");

/**
 * Server search for every resource but categories (a store's categories are
 * one small list, `categoryOptions`): the same reads the dashboard's own
 * pickers make, paged, the search never in the page URL.
 */
export const PICKER_LOADERS: Record<Exclude<PluginUiPickerResource, "category">, SearchableSelectLoader> = {
  product: async ({ search, page, signal }) => {
    const data = await apiData(getApiV1AdminProducts({ query: { view: "compact", page, limit: PAGE_SIZE, search: search || undefined }, signal }));
    return {
      options: data.products.map((product) => ({ value: product.id, label: product.name })),
      hasMore: data.pagination.page < data.pagination.totalPages,
    };
  },
  variant: async ({ search, page, signal }) => {
    const data = await apiData(getApiV1AdminProductsSkuOptions({ query: { page, limit: PAGE_SIZE, search: search || undefined }, signal }));
    return {
      options: data.items.map((item) => ({ value: item.variantId, label: skuName(item), description: item.sku, keywords: [item.sku] })),
      hasMore: data.hasMore,
    };
  },
  customer: async ({ search, page, signal }) => {
    const data = await apiData(getApiV1AdminCustomers({ query: { page, limit: PAGE_SIZE, ...(search ? { search } : {}) }, signal }));
    return {
      options: data.customers.map((customer) => ({
        value: customer.id,
        label: customerName(customer),
        description: [customer.phone, customer.email].filter(Boolean).join(" · "),
      })),
      hasMore: page < data.pagination.totalPages,
    };
  },
  collection: async ({ search, page, signal }) => {
    const data = await apiData(getApiV1AdminCollections({ query: { page, limit: PAGE_SIZE, search: search || undefined }, signal }));
    return {
      options: data.collections.map((collection) => ({ value: collection.id, label: collection.name })),
      hasMore: data.pagination.page < data.pagination.totalPages,
    };
  },
  order: async ({ search, page, signal }) => {
    const data = await apiData(getApiV1AdminOrders({ query: { page, limit: PAGE_SIZE, ...(search ? { search } : {}) }, signal }));
    return {
      options: data.orders.map((order) => ({ value: order.id, label: formatOrderNumber(order.orderNumber, order.id), description: order.customerName })),
      hasMore: page < data.pagination.totalPages,
    };
  },
};

/** A store's categories, every one: searched in the list itself, as the product form's category field does. */
export async function categoryOptions(queryClient: QueryClient) {
  const data = await queryClient.ensureQueryData(categoryFormOptionsQueryOptions());
  return data.categories.map((category) => ({ value: category.id, label: category.name }));
}

/**
 * The names of chosen ids, in one or a few reads (a variant: one read each,
 * at most the 50 a picker holds); an id the read does not find stays out, and
 * the picker shows the id itself.
 */
export async function pickerNames(queryClient: QueryClient, resource: PluginUiPickerResource, ids: readonly string[], signal?: AbortSignal): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const csv = ids.join(",");
  switch (resource) {
    case "product":
      for (const product of (await queryClient.fetchQuery(productsByIdsQueryOptions([...ids]))).products) names.set(product.id, product.name);
      break;
    case "collection":
      for (const collection of (await queryClient.fetchQuery(collectionsByIdsQueryOptions([...ids]))).collections) names.set(collection.id, collection.name);
      break;
    case "category":
      for (const option of await categoryOptions(queryClient)) if (ids.includes(option.value)) names.set(option.value, option.label);
      break;
    case "customer":
      for (const customer of (await apiData(getApiV1AdminResourcesCustomers({ query: { ids: csv, limit: ids.length }, signal }))).customers) names.set(customer.id, customerName(customer));
      break;
    case "order":
      for (const order of (await apiData(getApiV1AdminResourcesOrders({ query: { ids: csv, limit: ids.length }, signal }))).orders) {
        names.set(order.id, formatOrderNumber(order.orderNumber, order.id));
      }
      break;
    case "variant":
      await Promise.all(ids.map(async (id) => {
        const found = await apiData(getApiV1AdminResourcesVariantsById({ path: { id }, signal })).catch(() => null);
        if (found) names.set(id, found.variant.sku);
      }));
      break;
  }
  return names;
}
