// The links above an order's papers: to its other copy, and between the two
// ways a parcel's paper prints.
import { Link } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { LOCALES, useLocale, useMessages, type Locale } from "~/i18n";
import { orderInvoiceMessages } from "~/i18n/order-invoice";
import type { OrderPaperSearch } from "./order-paper-search";

const languageName = (locale: Locale) => LOCALES.find((entry) => entry.value === locale)?.label ?? locale;

/**
 * "Staff copy (English)" on a buyer's copy, "Buyer's copy (বাংলা)" on a staff
 * copy, when a buyer reads another language than the staff member; "Parcel
 * label" on a packing slip, and back.
 */
export function OrderPaperLinks({ search, buyerLanguages }: {
  search: OrderPaperSearch & { ids?: string };
  buyerLanguages: readonly Locale[];
}) {
  const t = useMessages(orderInvoiceMessages);
  const dashboard = useLocale();
  const others = [...new Set(buyerLanguages.filter((language) => language !== dashboard))];
  const { copy, ...rest } = search;
  return (
    <>
      {search.slip ? (
        <Button variant="outline" asChild>
          <Link to="." search={{ ...search, slip: search.slip === "label" ? "1" : "label" }}>{t(search.slip === "label" ? "invoice.packingSlip" : "invoice.parcelLabel")}</Link>
        </Button>
      ) : null}
      {others.length > 0 ? (
        <Button variant="outline" asChild>
          <Link to="." search={copy === "staff" ? rest : { ...rest, copy: "staff" }}>
            {copy === "staff" ? t("invoice.buyerCopy", { language: others.map(languageName).join(", ") }) : t("invoice.staffCopy", { language: languageName(dashboard) })}
          </Link>
        </Button>
      ) : null}
    </>
  );
}
