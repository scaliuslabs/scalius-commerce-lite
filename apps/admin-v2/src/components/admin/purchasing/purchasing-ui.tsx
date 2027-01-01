import type { ReactNode } from "react";
import { LINE_NAME_LINK } from "~/components/ui/link";
import { LineName } from "~/components/admin/shared/LineTable";
import { RecordLink } from "~/components/admin/shared/RecordLink";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { cn } from "@scalius/shared/utils";
import { useCurrency } from "~/hooks/use-currency";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";

/** "1 unit" / "12 units" in the dashboard language. */
export function useUnitsText() {
  const t = useMessages(purchasingMessages);
  return (count: number) => (count === 1 ? t("unitsOne") : t("units", { count }));
}

/** A purchase order's amounts (minor units of its currency) as money. */
export function usePurchaseMoney(currency: string) {
  const { fmt } = useCurrency();
  return (minor: number) => fmt(fromMinor(minor, getDecimalPlaces(currency)));
}

/** A document line's product: its name (a link to the product), option values and SKU. */
export function LineProduct({ line, retired = false }: {
  line: { productId: string; productName: string | null; optionLabel: string | null; sku: string };
  retired?: boolean;
}) {
  const t = useMessages(purchasingMessages);
  return (
    <>
      <LineName
        name={line.productName ?? t("unknownProduct")}
        detail={line.optionLabel}
        code={line.sku}
        link={(name) => <RecordLink record="product" id={line.productId} className={LINE_NAME_LINK}>{name}</RecordLink>}
      />
      {retired ? <span className="block text-destructive">{t("retired")}</span> : null}
    </>
  );
}

/** One fact in a details card: a muted label over its value. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-body text-muted-foreground">{label}</dt>
      <dd className="break-words text-body">{children}</dd>
    </div>
  );
}

/** A label and an amount on one line of a summary (subtotal, shipping, total). */
export function SummaryRow({ label, detail, children, strong = false, divided = false }: {
  label: ReactNode;
  detail?: ReactNode;
  children: ReactNode;
  strong?: boolean;
  /** Ruled off from the rows above it (a total). */
  divided?: boolean;
}) {
  return (
    // A large amount takes a line of its own in a narrow side card, still at the end.
    <div className={cn("flex flex-wrap items-baseline justify-between gap-x-4", divided && "border-t pt-3")}>
      <dt className={strong ? "text-body font-medium" : "text-body"}>
        {label}
        {detail ? <span className="text-muted-foreground"> · {detail}</span> : null}
      </dt>
      <dd className={strong ? "ms-auto text-body font-medium tabular-nums" : "ms-auto text-body tabular-nums"}>{children}</dd>
    </div>
  );
}
