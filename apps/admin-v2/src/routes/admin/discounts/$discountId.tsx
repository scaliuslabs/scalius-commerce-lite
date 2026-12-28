import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { DiscountEditor } from "~/components/admin/discounts/DiscountEditor";
import { discountTypeOf } from "~/components/admin/discounts/discount-form";
import { discountQueryOptions } from "~/lib/api-query-options/discounts";
import { RouteErrorComponent } from "~/lib/route-error";
import { recordHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/discounts/$discountId")({
  loader: async ({ context: { queryClient }, params }) =>
    ({ name: (await loadEditorRecord(queryClient, discountQueryOptions(params.discountId))).title }),
  head: ({ loaderData }) => recordHead(loaderData?.name, "discounts"),
  errorComponent: RouteErrorComponent,
  component: DiscountPage,
});

function DiscountPage() {
  const { discountId } = Route.useParams();
  const { data: discount } = useSuspenseQuery(discountQueryOptions(discountId));
  return <DiscountEditor type={discountTypeOf(discount)} discount={discount} />;
}
