import { createFileRoute, notFound } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { PageForm } from "~/components/admin/PageForm";
import { pageQueryOptions } from "~/lib/api-query-options/pages";
import { RouteErrorComponent } from "~/lib/route-error";
import { nullForAdminApiNotFound } from "~/lib/admin-api-error";
import { toPageFormValues } from "~/lib/page-form-values";
import { recordHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/articles/$articleId/edit")({
  loader: async ({ context: { queryClient }, params }) => {
    const data = await loadEditorRecord(queryClient, pageQueryOptions(params.articleId)).catch(nullForAdminApiNotFound);
    if (!data || data.contentType !== "article") {
      throw notFound();
    }
    return { name: data.title };
  },
  head: ({ loaderData }) => recordHead(loaderData?.name, "blogPost"),
  errorComponent: RouteErrorComponent,
  component: EditArticlePage,
});

function EditArticlePage() {
  const { articleId } = Route.useParams();
  const { data } = useSuspenseQuery(pageQueryOptions(articleId));

  return (
    <div className="w-full max-w-7xl py-4 pb-8">
      <PageForm
        contentType="article"
        defaultValues={toPageFormValues(data)}
        isEdit={true}
      />
    </div>
  );
}
