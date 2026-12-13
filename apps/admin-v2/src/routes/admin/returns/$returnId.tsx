// A return's page is its order's: an app's link to a return (and any other
// deep link by return id) reads which order it belongs to and opens that
// order, replacing this address in the history.
import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { getApiV1AdminResourcesReturnsById } from "@scalius/api-client/sdk";
import { apiData } from "~/lib/api";
import { nullForAdminApiNotFound } from "~/lib/admin-api-error";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";
import { RecordNotFound } from "~/components/admin/states/NotFound";

export const Route = createFileRoute("/admin/returns/$returnId")({
  loader: async ({ params }) => {
    const found = await apiData(getApiV1AdminResourcesReturnsById({ path: { id: params.returnId } })).catch(nullForAdminApiNotFound);
    if (!found) throw notFound();
    throw redirect({ to: "/admin/orders/$orderId", params: { orderId: found.return.orderId }, replace: true });
  },
  head: () => pageHead("orders"),
  errorComponent: RouteErrorComponent,
  // Named in its own (lazily loaded) part, so the shell's route table carries nothing for it.
  notFoundComponent: () => <RecordNotFound resource={{ noun: "return", list: "/admin/orders" }} />,
});
