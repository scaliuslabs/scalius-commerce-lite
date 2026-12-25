import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { BrandForm, brandFormValues } from "~/components/admin/BrandForm";
import { brandQueryOptions } from "~/lib/api-query-options/brands";
import { RouteErrorComponent } from "~/lib/route-error";
import { nullForAdminApiNotFound } from "~/lib/admin-api-error";
import { recordHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/brands/$brandId/edit")({
  loader: async ({ params, context: { queryClient } }) => {
    const brand = await loadEditorRecord(queryClient, brandQueryOptions(params.brandId)).catch(nullForAdminApiNotFound);
    if (!brand) throw notFound();
    if (brand.deletedAt != null) throw redirect({ to: "/admin/brands", search: { trashed: true } as never });
    return { name: brand.name };
  },
  head: ({ loaderData }) => recordHead(loaderData?.name, "brand"),
  errorComponent: RouteErrorComponent,
  component: EditBrandPage,
});

function EditBrandPage() {
  const { brandId } = Route.useParams();
  const { data } = useSuspenseQuery(brandQueryOptions(brandId));
  return <BrandForm defaultValues={brandFormValues(data)} />;
}
