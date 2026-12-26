import { useState, type ComponentProps } from "react";
import { MoreHorizontal } from "lucide-react";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import type { ParcelActionsMenu } from "./ParcelActionsMenu";
import { ParcelPart } from "./ParcelPart";

/** The menu of a parcel that asks nothing: a button and no more, until somebody presses it. */
export function ParcelMenuButton(parcel: Omit<ComponentProps<typeof ParcelActionsMenu>, "trigger">) {
  const t = useMessages(orderDetailMessages);
  const [wanted, setWanted] = useState(false);
  const label = t("parcelBack.actions");
  const button = (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={false} onClick={() => setWanted(true)}>
      <MoreHorizontal className="size-4" />
    </Button>
  );
  if (!wanted) return button;
  return (
    <ParcelPart waiting={button}>{({ ParcelActionsMenu }) => (
      <ParcelActionsMenu {...parcel} trigger={<Button variant="ghost" size="icon-sm" aria-label={label} title={label}><MoreHorizontal className="size-4" /></Button>} />
    )}</ParcelPart>
  );
}
