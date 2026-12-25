import { createFileRoute, notFound } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { PageForm } from "~/components/admin/PageForm";
import { pageQueryOptions } from "~/lib/api-query-options/pages";
import { RouteErrorComponent } from "~/lib/route-error";
import { nullForAdminApiNotFound } from "~/lib/admin-api-error";
import { toPageFormValues } from "~/lib/page-form-values";
import { recordHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

/** Pages opened from elsewhere return there: only these known places (no free-form URLs). */
const RETURN_TO = { policies: "/admin/settings/policies" } as const;

export const Route = createFileRoute("/admin/pages/$pageId/edit")({
  validateSearch: (search: Record<string, unknown>): { from?: keyof typeof RETURN_TO } =>
    typeof search.from === "string" && search.from in RETURN_TO ? { from: search.from as keyof typeof RETURN_TO } : {},
  loader: async ({ context: { queryClient }, params }) => {
    const data = await loadEditorRecord(queryClient, pageQueryOptions(params.pageId)).catch(nullForAdminApiNotFound);
    if (!data || data.contentType !== "page")
      throw notFound();
    return { name: data.title };
  },
  head: ({ loaderData }) => recordHead(loaderData?.name, "page"),
  errorComponent: RouteErrorComponent,
  component: EditPagePage,
});

function EditPagePage() {
  const { pageId } = Route.useParams();
  const { from } = Route.useSearch();
  const { data } = useSuspenseQuery(pageQueryOptions(pageId));
  const page = toPageFormValues(data);

  return (
    <div className="w-full max-w-7xl py-4 pb-8">
      <PageForm defaultValues={page} isEdit={true} backUrl={from ? RETURN_TO[from] : undefined} />
    </div>
  );
}
