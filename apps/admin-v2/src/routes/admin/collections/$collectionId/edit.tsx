import { createFileRoute, notFound } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { CollectionForm } from "~/components/admin/collection-form";
import {
  collectionCategoryOptionsQueryOptions,
  collectionQueryOptions,
} from "~/lib/api-query-options/collections";
import { productsByIdsQueryOptions } from "~/lib/api-query-options/products";
import type { Category } from "~/components/admin/collection-form/types";
import { RouteErrorComponent } from "~/lib/route-error";
import {
  collectionProductIdsForLookup,
  normalizeCollectionConfig,
} from "@scalius/core/modules/collections/browser";
import { nullForAdminApiNotFound } from "~/lib/admin-api-error";
import { recordHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/collections/$collectionId/edit")({
  loader: async ({ params, context: { queryClient } }) => {
    const [collection] = await Promise.all([
      loadEditorRecord(queryClient, collectionQueryOptions(params.collectionId)).catch(nullForAdminApiNotFound),
      queryClient.ensureQueryData(collectionCategoryOptionsQueryOptions()),
    ]);
    if (!collection) throw notFound();

    const productIds = collectionProductIdsForLookup(collection.config);
    if (typeof window !== "undefined" && productIds.length > 0) {
      void queryClient
        .prefetchQuery(productsByIdsQueryOptions(productIds))
        .catch((error) => {
          console.warn("Collection product label prefetch skipped", error);
        });
    }
    return { name: collection.name };
  },
  head: ({ loaderData }) => recordHead(loaderData?.name, "collection"),
  errorComponent: RouteErrorComponent,
  component: EditCollectionPage,
});

function EditCollectionPage() {
  const { collectionId } = Route.useParams();
  const { data: collectionData } = useSuspenseQuery(collectionQueryOptions(collectionId));
  const { data: formOptions } = useSuspenseQuery(collectionCategoryOptionsQueryOptions());

  const c = collectionData;
  const fo: { categories?: Category[] } = formOptions;
  const parsedConfig = normalizeCollectionConfig(c.config);
  const selectedProductIds = collectionProductIdsForLookup(parsedConfig);
  const config = {
    source: parsedConfig.source,
    categoryIds: parsedConfig.categoryIds,
    productIds: parsedConfig.productIds,
    featuredProductId: parsedConfig.featuredProductId,
    maxProducts: parsedConfig.maxProducts,
    title: parsedConfig.title,
    subtitle: parsedConfig.subtitle,
  };
  const { data: productLookup } = useQuery({
    ...productsByIdsQueryOptions(selectedProductIds),
    enabled: selectedProductIds.length > 0,
  });
  return (
    <CollectionForm
      categories={fo.categories || []}
      products={productLookup?.products ?? []}
      defaultValues={{
        id: c.id,
        version: c.revision,
        name: c.name,
        description: c.description,
        content: c.content,
        presentation: c.presentation,
        isActive: c.isActive,
        canonicalPath: c.canonicalPath,
        noIndex: c.noIndex,
        excludeFromSitemap: c.excludeFromSitemap,
        metaTitle: c.metaTitle,
        metaDescription: c.metaDescription,
        config,
      }}
      isEdit
    />
  );
}
