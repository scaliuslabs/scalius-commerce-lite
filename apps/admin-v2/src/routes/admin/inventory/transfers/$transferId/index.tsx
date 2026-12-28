import { createFileRoute } from "@tanstack/react-router";
import { TransferDetail } from "~/components/admin/purchasing/TransferDetail";
import { TransferEditor } from "~/components/admin/purchasing/TransferEditor";
import { useDocumentSession } from "~/components/admin/purchasing/stock-document";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { transferQueryOptions } from "~/lib/api-query-options/purchasing";
import { loadEditorRecord } from "~/lib/route-query-warming";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/admin/inventory/transfers/$transferId/")({
  loader: ({ context: { queryClient }, params }) => loadEditorRecord(queryClient, transferQueryOptions(params.transferId)),
  head: () => pageHead("transfer"),
  errorComponent: RouteErrorComponent,
  component: TransferPage,
});

/** A draft opens in the editor (for staff who can edit); anything else in the detail view. */
function TransferPage() {
  const { transferId } = Route.useParams();
  const { data: transfer, key, reload } = useDocumentSession(transferQueryOptions(transferId));
  const { inventory: { canManageOperations: canEdit } } = useCatalogActionPermissions();
  return transfer.status === "draft" && canEdit
    ? <TransferEditor key={key} transfer={transfer} />
    : <TransferDetail key={key} transfer={transfer} onReload={reload} />;
}
