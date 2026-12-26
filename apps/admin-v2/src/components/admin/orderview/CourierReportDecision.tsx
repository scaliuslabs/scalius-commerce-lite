import { Button } from "~/components/ui/button";
import { catalogLabel, useMessages } from "~/i18n";
import { parcelMessages } from "~/i18n/parcel";
import { ClosedOrderQuestion } from "./ClosedOrderQuestion";
import { CourierReportApply } from "./CourierReportApply";
import type { ClosedOrder, HeldCourierReport, Order } from "./types";

/**
 * A courier's report the shipment is held for: staff apply it (after a
 * confirmation that names what it does to the order and its stock) or keep
 * the shipment as it was. Of an order that was over, they say who has the parcel.
 */
export function CourierReportDecision({ order, items, words, report, closed, pending, decide }: {
  order: Order;
  /** What the parcel holds, e.g. "2 × Kurta". */
  items: readonly string[];
  /** The parcel of an order that was over: staff say who has it. */
  closed: ClosedOrder | null | undefined;
  /** What the courier said, when it said more than a state. */
  words: string | null;
  report: HeldCourierReport;
  pending: boolean;
  decide: (courierReport: "apply" | "keep" | "back") => void;
}) {
  const t = useMessages(parcelMessages);
  const reported = catalogLabel(parcelMessages, t, "courierReport.state.", report.reportedStatus);
  const previous = catalogLabel(parcelMessages, t, "courierReport.state.", report.previousStatus);
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground">{words ? t("courierReport.saw", { reported, previous, words }) : t("courierReport.sawState", { reported, previous })}</p>
      {closed ? (
        <ClosedOrderQuestion
          order={order} closed={closed} items={items} pending={pending} decide={decide}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <CourierReportApply reportedStatus={report.reportedStatus} pending={pending} apply={() => decide("apply")} />
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => decide("keep")}>
            {t("courierReport.keep", { previous })}
          </Button>
        </div>
      )}
    </div>
  );
}
