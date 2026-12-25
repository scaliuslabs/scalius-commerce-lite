/** The store's own records a new section starts with (section-samples.ts): its newest pictures, first categories and collections. */
import { useMemo } from "react";
import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import { getApiV1AdminMedia } from "@scalius/api-client/sdk";
import type { StorefrontSampleRecords } from "@scalius/shared/storefront-theme";
import { apiData, type ApiResult } from "~/lib/api";
import { categoryFormOptionsQueryOptions } from "~/lib/api-query-options/categories";
import { collectionsQueryOptions } from "~/lib/api-query-options/collections";
import type { SectionMediaPreview } from "../schema-form/media-previews";

const sampleImagesQueryOptions = () => queryOptions({
  queryKey: ["theme-editor", "sample-images"] as const,
  queryFn: async () => (await apiData(getApiV1AdminMedia({ query: { kind: "image", view: "ready", sortBy: "createdAt", sortOrder: "desc", limit: 24 } }))).files,
  staleTime: 5 * 60_000,
});

/** Wide photos first (a banner crops them least), logos and icons last. */
const fitness = (file: { width?: number | null; height?: number | null }) => {
  const [width, height] = [file.width ?? 0, file.height ?? 0];
  return width < 800 ? 0 : width / Math.max(1, height) >= 1.2 ? 2 : 1;
};

interface SectionSamples {
  samples: StorefrontSampleRecords;
  pictures: readonly SectionMediaPreview[];
}

type SampleImage = ApiResult<typeof getApiV1AdminMedia>["files"][number];
type Records = {
  images?: readonly SampleImage[];
  categories?: ReadonlyArray<{ id: string; status: string }>;
  collections?: ReadonlyArray<{ id: string }>;
};

/** What the reads gave so far: a section added before they answer starts with fewer of the store's own. */
function sectionSamples({ images, categories, collections }: Records, language: string | null): SectionSamples {
  const pictures = [...(images ?? [])].sort((left, right) => fitness(right) - fitness(left)).slice(0, 6);
  return {
    pictures: pictures.map((file) => ({ id: file.id, url: file.url, alt: file.altText?.trim() ?? "" })),
    samples: {
      language: language ?? "en",
      images: pictures.map((file) => file.id),
      categoryIds: (categories ?? []).filter((category) => category.status === "published").slice(0, 8).map((category) => category.id),
      collectionIds: (collections ?? []).map((collection) => collection.id),
    },
  };
}

const sampleCollections = () => collectionsQueryOptions({ limit: 2 });

export function useSectionSamples(language: string | null, enabled: boolean): SectionSamples {
  const images = useQuery({ ...sampleImagesQueryOptions(), enabled }).data;
  const categories = useQuery({ ...categoryFormOptionsQueryOptions(), enabled }).data?.categories;
  const collections = useQuery({ ...sampleCollections(), enabled }).data?.collections;
  return useMemo(() => sectionSamples({ images, categories, collections }, language), [images, categories, collections, language]);
}

/** Reads the samples ahead of the press that adds something. */
export function warmSectionSamples(queryClient: QueryClient): void {
  void queryClient.prefetchQuery(sampleImagesQueryOptions());
  void queryClient.prefetchQuery(categoryFormOptionsQueryOptions());
  void queryClient.prefetchQuery(sampleCollections());
}

/** The samples as far as they are read, for a press that adds something now. */
export function knownSectionSamples(queryClient: QueryClient, language: string | null): SectionSamples {
  return sectionSamples({
    images: queryClient.getQueryData(sampleImagesQueryOptions().queryKey),
    categories: queryClient.getQueryData(categoryFormOptionsQueryOptions().queryKey)?.categories,
    collections: queryClient.getQueryData(sampleCollections().queryKey)?.collections,
  }, language);
}
