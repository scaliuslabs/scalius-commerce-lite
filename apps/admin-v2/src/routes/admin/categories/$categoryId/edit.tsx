import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { CategoryForm } from "~/components/admin/CategoryForm";
import { categoryFormOptionsQueryOptions, categoryQueryOptions } from "~/lib/api-query-options/categories";
import { RouteErrorComponent } from "~/lib/route-error";
import { nullForAdminApiNotFound } from "~/lib/admin-api-error";
import { recordHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/categories/$categoryId/edit")({
  loader: async ({ params, context: { queryClient } }) => {
    // The parent picker names categories by their path.
    void queryClient.prefetchQuery(categoryFormOptionsQueryOptions());
    const category = await loadEditorRecord(queryClient, categoryQueryOptions(params.categoryId)).catch(nullForAdminApiNotFound);
    if (!category) throw notFound();
    if (category.deletedAt != null) {
      throw redirect({
        to: "/admin/categories",
        search: { trashed: true } as never,
      });
    }
    return { name: category.name };
  },
  head: ({ loaderData }) => recordHead(loaderData?.name, "category"),
  errorComponent: RouteErrorComponent,
  component: EditCategoryPage,
});

function EditCategoryPage() {
  const { categoryId } = Route.useParams();
  const { data: categoryData } = useSuspenseQuery(categoryQueryOptions(categoryId));

  const c = categoryData;
  const defaultValues = {
    ...c,
    image: c.imageUrl
      ? { id: `temp_${c.id}`, url: c.imageUrl, filename: c.imageUrl.split("/").pop() || "", size: 0, createdAt: new Date() }
      : null,
  };

  return <CategoryForm defaultValues={defaultValues} isEdit publishReadiness={c.publishReadiness} />;
}
