import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { getApiV1AdminOrdersByIdInvoice } from "@scalius/api-client/sdk";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { ErrorState } from "~/components/admin/states/ErrorState";
import { lacksBusinessName, OrderPapers, type InvoiceDocument } from "~/components/admin/orderview/OrderPapers";
import { OrderPaperLinks } from "~/components/admin/OrderPaperLinks";
import { paperKindOf, parseOrderPaperSearch, type OrderPaperSearch } from "~/components/admin/order-paper-search";
import { useMessages } from "~/i18n";
import { orderInvoiceMessages as orderDetailMessages } from "~/i18n/order-invoice";
import { apiData } from "~/lib/api";
import { getAdminRouteContext } from "~/lib/admin-route-context";
import { invoicePageRights } from "~/lib/order-action-permissions";
import { pageHead } from "~/i18n/page-titles";

/** At most one list page of orders prints at once. */
const MAX_BULK_INVOICES = 90;
const PARALLEL_READS = 4;

/** `ids=a,b,c` → unique order ids, in order, capped. */
function parseInvoiceIds(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...new Set(value.split(",").map((id) => id.trim()).filter(Boolean))].slice(0, MAX_BULK_INVOICES);
}

/** Reads invoices a few at a time, keeping the selection's order. */
async function loadInvoices(ids: readonly string[]): Promise<InvoiceDocument[]> {
  const documents: InvoiceDocument[] = [];
  for (let start = 0; start < ids.length; start += PARALLEL_READS) {
    const batch = ids.slice(start, start + PARALLEL_READS);
    documents.push(...await Promise.all(batch.map((id) => apiData(getApiV1AdminOrdersByIdInvoice({ path: { id } })))));
  }
  return documents;
}

export const Route = createFileRoute("/invoices")({
  validateSearch: (search: Record<string, unknown>): { ids: string } & OrderPaperSearch => ({
    ids: parseInvoiceIds(search.ids).join(","),
    ...parseOrderPaperSearch(search),
  }),
  // Same sign-in gates as the admin shell; the invoice API enforces RBAC.
  beforeLoad: async () => invoicePageRights(await getAdminRouteContext()),
  loaderDeps: ({ search }) => ({ ids: search.ids }),
  loader: ({ deps }) => loadInvoices(parseInvoiceIds(deps.ids)),
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      ...pageHead("invoices").meta,
    ],
  }),
  errorComponent: InvoicesError,
  component: InvoicesPage,
});

function InvoicesPage() {
  const t = useMessages(orderDetailMessages);
  const documents = Route.useLoaderData();
  const search = Route.useSearch();
  const { canEditStore } = Route.useRouteContext();
  const kind = paperKindOf(search);
  const businessNameMissing = canEditStore && documents.some(lacksBusinessName);

  return (
    <div className="min-h-svh bg-background print:min-h-0">
      <div className="sticky top-0 z-10 border-b bg-background print:hidden">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 p-3">
          <Button variant="ghost" asChild>
            <Link to="/admin/orders">{t("backToOrders")}</Link>
          </Button>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <p className="text-body text-muted-foreground">{t(`invoice.count.${kind}`, { count: documents.length })}</p>
            <OrderPaperLinks search={search} buyerLanguages={documents.map((document) => document.buyerLanguage)} />
            <Button onClick={() => window.print()} disabled={documents.length === 0}>{t("invoice.print")}</Button>
          </div>
          {businessNameMissing ? (
            <Alert variant="warning">
              <AlertDescription>
                {t("invoice.businessMissing")}{" "}
                <Link to="/admin/settings/store" className="text-link underline">{t("invoice.openSettings")}</Link>
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      </div>
      {documents.length === 0 ? (
        <p className="p-6 text-center text-body text-muted-foreground">{t("invoice.noneSelected")}</p>
      ) : (
        <OrderPapers documents={documents} kind={kind} staffCopy={search.copy === "staff"} />
      )}
    </div>
  );
}

function InvoicesError({ error, reset }: { error: unknown; reset: () => void }) {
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
