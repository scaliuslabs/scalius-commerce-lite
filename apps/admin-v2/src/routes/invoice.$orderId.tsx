import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { getApiV1AdminOrdersByIdInvoice } from "@scalius/api-client/sdk";
import { formatOrderNumber } from "~/lib/order-number";
import { ErrorState } from "~/components/admin/states/ErrorState";
import { InvoiceActions } from "~/components/admin/InvoiceActions";
import { lacksBusinessName, OrderPapers, type InvoiceDocument } from "~/components/admin/orderview/OrderPapers";
import { OrderPaperLinks } from "~/components/admin/OrderPaperLinks";
import { paperKindOf, parseOrderPaperSearch } from "~/components/admin/order-paper-search";
import { translate, useMessages } from "~/i18n";
import { orderInvoiceMessages as orderDetailMessages } from "~/i18n/order-invoice";
import { apiData } from "~/lib/api";
import { getAdminRouteContext } from "~/lib/admin-route-context";
import { invoicePageRights } from "~/lib/order-action-permissions";
import { pageTitleMessages } from "~/i18n/page-titles";

const PAPER_TITLES = { invoice: "invoice", slip: "packingSlip", label: "parcelLabel" } as const;

export const Route = createFileRoute("/invoice/$orderId")({
  validateSearch: parseOrderPaperSearch,
  // Same sign-in gates as the admin shell; the invoice API enforces RBAC.
  beforeLoad: async () => invoicePageRights(await getAdminRouteContext()),
  loader: ({ params }): Promise<InvoiceDocument> =>
    apiData(getApiV1AdminOrdersByIdInvoice({ path: { id: params.orderId } })),
  // The browser names a saved PDF by it.
  head: ({ loaderData, match }) => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: [translate(pageTitleMessages, PAPER_TITLES[paperKindOf(match.search)]), loaderData && formatOrderNumber(loaderData.order.orderNumber, loaderData.order.id)].filter(Boolean).join(" ") + " · Scalius" },
    ],
  }),
  errorComponent: InvoiceError,
  component: InvoicePage,
});

function InvoicePage() {
  const [document, setDocument] = useState<InvoiceDocument>(Route.useLoaderData());
  const search = Route.useSearch();
  const { canIssueInvoices, canEditStore } = Route.useRouteContext();
  const kind = paperKindOf(search);

  return (
    <div className="min-h-svh bg-background print:min-h-0">
      <InvoiceActions
        orderId={document.order.id}
        canIssue={canIssueInvoices && document.status !== "issued" && kind === "invoice"}
        businessNameMissing={canEditStore && lacksBusinessName(document)}
        expectedOrderVersion={document.orderVersion}
        onIssued={setDocument}
        links={<OrderPaperLinks search={search} buyerLanguages={[document.buyerLanguage]} />}
      />
      <OrderPapers documents={[document]} kind={kind} staffCopy={search.copy === "staff"} />
    </div>
  );
}

function InvoiceError({ error, reset }: { error: unknown; reset: () => void }) {
  const t = useMessages(orderDetailMessages);
  const router = useRouter();
  return (
    <main className="mx-auto max-w-2xl px-3 py-12 sm:px-4">
      <ErrorState
        error={error}
        layout="page"
        title={t("invoice.loadFailed")}
        onRetry={() => {
          reset();
          void router.invalidate();
        }}
        backTo={{ to: "/admin/orders", label: t("backToOrders") }}
      />
    </main>
  );
}
