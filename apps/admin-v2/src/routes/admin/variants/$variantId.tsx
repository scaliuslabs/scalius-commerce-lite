// A variant's page is its product's: an app's link to a variant (and any
// other deep link by variant id) reads which product holds it and opens that
// product, replacing this address in the history.
import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { getApiV1AdminResourcesVariantsById } from "@scalius/api-client/sdk";
import { apiData } from "~/lib/api";
import { nullForAdminApiNotFound } from "~/lib/admin-api-error";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";
import { RecordNotFound } from "~/components/admin/states/NotFound";

export const Route = createFileRoute("/admin/variants/$variantId")({
  loader: async ({ params }) => {
    const found = await apiData(getApiV1AdminResourcesVariantsById({ path: { id: params.variantId } })).catch(nullForAdminApiNotFound);
    if (!found) throw notFound();
    throw redirect({ to: "/admin/products/$productId/edit", params: { productId: found.variant.productId }, replace: true });
  },
  head: () => pageHead("product"),
  errorComponent: RouteErrorComponent,
  // Named in its own (lazily loaded) part, so the shell's route table carries nothing for it.
  notFoundComponent: () => <RecordNotFound resource={{ noun: "variant", list: "/admin/products" }} />,
});
