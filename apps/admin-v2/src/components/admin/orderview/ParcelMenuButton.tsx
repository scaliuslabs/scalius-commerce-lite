import { Suspense, useState, type ComponentProps } from "react";
import { MoreHorizontal } from "lucide-react";
import { LINE_MENU_BUTTON } from "~/components/admin/shared/LineTable";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { lazy } from "~/lib/lazy";

const ParcelActionsMenu = lazy(() => import("./parcel-parts").then((module) => ({ default: module.ParcelActionsMenu })));

/** The menu of a parcel that asks nothing: a button and no more, until somebody presses it or the status card asks for its question. */
export function ParcelMenuButton(parcel: Omit<ComponentProps<typeof ParcelActionsMenu>, "trigger" | "defaultOpen">) {
  const t = useMessages(orderDetailMessages);
  const [wanted, setWanted] = useState(false);
  const label = t("parcelBack.actions");
  const button = (
    <Button variant="ghost" size="icon-sm" className={LINE_MENU_BUTTON} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={false} onClick={() => setWanted(true)}>
      <MoreHorizontal className="size-4" />
    </Button>
  );
  if (!wanted && parcel.askedFor === undefined) return button;
  return (
    <Suspense fallback={button}>
      <ParcelActionsMenu {...parcel} defaultOpen={wanted} trigger={<Button variant="ghost" size="icon-sm" className={LINE_MENU_BUTTON} aria-label={label} title={label}><MoreHorizontal className="size-4" /></Button>} />
    </Suspense>
  );
}
