/** The store's own records a new section starts with (section-samples.ts): its newest pictures, first categories and collections. */
import { createContext, useContext, useMemo } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { getApiV1AdminMedia } from "@scalius/api-client/sdk";
import type { StorefrontSampleRecords } from "@scalius/shared/storefront-theme";
import { apiData } from "~/lib/api";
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

export function useSectionSamples(language: string | null, enabled: boolean): { samples: StorefrontSampleRecords; pictures: readonly SectionMediaPreview[] } {
  const images = useQuery({ ...sampleImagesQueryOptions(), enabled });
  const categories = useQuery({ ...categoryFormOptionsQueryOptions(), enabled });
  const collections = useQuery({ ...collectionsQueryOptions({ limit: 2 }), enabled });
  return useMemo(() => {
    const pictures = [...(images.data ?? [])].sort((left, right) => fitness(right) - fitness(left)).slice(0, 6);
    return {
      pictures: pictures.map((file) => ({ id: file.id, url: file.url, alt: file.altText?.trim() ?? "" })),
      samples: {
        language: language ?? "en",
        images: pictures.map((file) => file.id),
        categoryIds: (categories.data?.categories ?? []).filter((category) => category.status === "published").slice(0, 8).map((category) => category.id),
        collectionIds: (collections.data?.collections ?? []).map((collection) => collection.id),
      },
    };
  }, [images.data, categories.data, collections.data, language]);
}

/** The language a form's starter words are written in (a banner's new button). */
export const StarterLanguage = createContext("en");
export const useStarterLanguage = () => useContext(StarterLanguage);
