import { createFileRoute } from "@tanstack/react-router";
import { MenuPage } from "~/components/admin/online-store/MenuPage";
import {
  navigationMenuQueryOptions,
  navigationPlacementsQueryOptions,
} from "~/lib/api-query-options/online-store";
import { RouteErrorComponent } from "~/lib/route-error";
import { recordHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/online-store/navigation/$menuId")({
  loader: async ({ context: { queryClient }, params }) => {
    const [menu] = await Promise.all([
      loadEditorRecord(queryClient, navigationMenuQueryOptions(params.menuId)),
      queryClient.ensureQueryData(navigationPlacementsQueryOptions()),
    ]);
    return { name: menu.name };
  },
  head: ({ loaderData }) => recordHead(loaderData?.name, "navigation"),
  component: MenuRoute,
  errorComponent: RouteErrorComponent,
});

function MenuRoute() {
  const { menuId } = Route.useParams();
  return <MenuPage menuId={menuId} />;
}
