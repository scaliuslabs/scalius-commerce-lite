import { useMessages } from "~/i18n";
import { parcelMessages } from "~/i18n/parcel";
import { shipmentStatusLabel, shipmentStatusMessages } from "~/i18n/shipment-status";
import type { OrderShipment } from "./types";

/**
 * Both facts of a parcel that waits for staff, on its own line: where it is,
 * and what waits. `press` is the button over the parcels that ends the wait,
 * by the words on it (of a question, whose buttons say themselves, ""); null
 * where the page has none for this parcel.
 */
export function ParcelWaits({ waiting: { parcelStatus, waitsFor }, press }: { waiting: NonNullable<OrderShipment["waiting"]>; press: string | null }) {
  const t = useMessages(parcelMessages);
  const s = useMessages(shipmentStatusMessages);
  // A courier that names a state has the booking: what is missing then is ours.
  const what = waitsFor === "booking" && parcelStatus ? "booked" : waitsFor;
  return (
    <p className="text-muted-foreground">
      {parcelStatus ? `${t("waits.at", { state: shipmentStatusLabel(s, parcelStatus) })} ` : null}
      {press === null ? t(`waits.${what}`) : t(`waits.${what}.press`, { button: press })}
    </p>
  );
}
