import { createFileRoute } from "@tanstack/react-router";
import { TransferReceive } from "~/components/admin/purchasing/TransferReceive";
import { useDocumentSession } from "~/components/admin/purchasing/stock-document";
import { transferQueryOptions } from "~/lib/api-query-options/purchasing";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/admin/inventory/transfers/$transferId/receive")({
  loader: ({ context: { queryClient }, params }) => queryClient.ensureQueryData(transferQueryOptions(params.transferId)),
  head: () => pageHead("receiveItems"),
  errorComponent: RouteErrorComponent,
  component: ReceiveTransferPage,
});

function ReceiveTransferPage() {
  const { transferId } = Route.useParams();
  const { data: transfer, key, reload } = useDocumentSession(transferQueryOptions(transferId));
  return <TransferReceive key={key} transfer={transfer} onReload={reload} />;
}
