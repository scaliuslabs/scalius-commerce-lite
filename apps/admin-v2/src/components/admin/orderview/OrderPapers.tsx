/* eslint-disable shadcn/no-unknown-classes -- a paper is black on white and never follows the dashboard theme:
   its HTML and its styles come whole from the one renderer (@scalius/core/modules/orders/browser). */
import type { getApiV1AdminOrdersByIdInvoice } from "@scalius/api-client/sdk";
import { orderPaperCss, renderOrderPaper, type OrderPaperKind } from "@scalius/core/modules/orders/browser";
import { letterheadName, PAPER_CSS } from "@scalius/shared/paper";
import { useLocale } from "~/i18n";
import type { ApiResult } from "~/lib/api";
import { getPhoneCountry, getStoreRegion, getStoreTimeZone, useStoreDefaultsVersion } from "~/lib/store-time-zone";

export type InvoiceDocument = ApiResult<typeof getApiV1AdminOrdersByIdInvoice>;

/** Whether the papers name nobody as their seller: Settings, Store details has no business name yet. */
export const lacksBusinessName = (document: Pick<InvoiceDocument, "businessInfo">): boolean => !letterheadName(document.businessInfo);

/**
 * The orders' papers as they print, each from its own page: the buyer's copy in
 * the order's language with the numbers and names the buyer read, a staff copy
 * in the staff member's. What goes in the parcel or on it names the items as
 * the store does, so they are found on the shelf.
 */
export function OrderPapers({ documents, kind, staffCopy }: {
  documents: readonly InvoiceDocument[];
  kind: OrderPaperKind;
  staffCopy: boolean;
}) {
  const dashboard = useLocale();
  useStoreDefaultsVersion();
  const papers = documents.map((document, index) => renderOrderPaper(kind, document, {
    ...(staffCopy ? { language: dashboard } : { language: document.buyerLanguage, numbers: document.buyerReader, buyerNames: kind === "invoice" }),
    timeZone: getStoreTimeZone(),
    country: getStoreRegion(),
    phoneCountry: getPhoneCountry(),
    paymentMethodName: document.paymentMethodName,
  }, documents.length > 1 ? `o${index}` : undefined));
  return (
    <>
      {/* eslint-disable-next-line shadcn/no-inline-styles -- the paper's own sheet: it prints alike here and as a file, so none of the dashboard's classes may draw it. */}
      <style dangerouslySetInnerHTML={{ __html: [PAPER_CSS, orderPaperCss(kind), ...papers.map((paper) => paper.css)].join("") }} />
      <div className="space-y-6 py-6 print:space-y-0 print:p-0" dangerouslySetInnerHTML={{ __html: papers.map((paper) => paper.html).join("") }} />
    </>
  );
}
