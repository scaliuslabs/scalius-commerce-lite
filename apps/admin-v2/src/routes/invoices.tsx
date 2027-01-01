/* eslint-disable shadcn/no-inline-styles, shadcn/no-unknown-classes -- the invoices are white paper documents (screen and
   print) that must not follow the dashboard theme, so they carry their own print stylesheet. */
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { getApiV1AdminOrdersByIdInvoice } from "@scalius/api-client/sdk";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { ErrorState } from "~/components/admin/states/ErrorState";
import {
  InvoiceSheet,
  invoiceBusinessName,
  sheetCss,
  type InvoiceDocument,
} from "~/components/admin/orderview/InvoiceSheet";
import { LocaleScope, useLocale, useMessages } from "~/i18n";
import { InvoiceCopyToggle, invoiceLanguage, invoiceReader } from "~/components/admin/invoice-copy-language";
import { parseInvoiceCopy, type InvoiceCopySearch } from "~/components/admin/invoice-copy-search";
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
  // `?slip=1`: packing slips (no prices). `?copy=staff`: every sheet in the staff member's language; otherwise each in its order's.
  validateSearch: (search: Record<string, unknown>): { ids: string; slip?: "1" } & InvoiceCopySearch => ({
    ids: parseInvoiceIds(search.ids).join(","),
    ...(search.slip === "1" || search.slip === 1 ? { slip: "1" as const } : {}),
    ...parseInvoiceCopy(search),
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
  const packingSlip = search.slip === "1";
  const staffCopy = search.copy === "staff";
  const dashboard = useLocale();
  const businessNameMissing = canEditStore && documents.some((document) => !invoiceBusinessName(document));

  return (
    <div className="invoice-page">
      <style dangerouslySetInnerHTML={{ __html: sheetCss(packingSlip) }} />
      <div className="sticky top-0 z-10 border-b bg-background print:hidden">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 p-3">
          <Button variant="ghost" asChild>
            <Link to="/admin/orders">{t("backToOrders")}</Link>
          </Button>
          <div className="flex items-center gap-2">
            <p className="text-body text-muted-foreground">{t(packingSlip ? "invoice.slipCount" : "invoice.count", { count: documents.length })}</p>
            <InvoiceCopyToggle staffCopy={staffCopy} buyerLanguages={documents.map((document) => document.buyerLanguage)} dashboard={dashboard} search={{ ids: search.ids, ...(packingSlip ? { slip: "1" as const } : {}) }} />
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
        documents.map((document) => (
          <LocaleScope key={document.order.id} locale={invoiceLanguage(document.buyerLanguage, staffCopy, dashboard)} reader={invoiceReader(document, staffCopy)}>
            <InvoiceSheet document={document} packingSlip={packingSlip} buyerCopy={!staffCopy && !packingSlip} />
          </LocaleScope>
        ))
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
