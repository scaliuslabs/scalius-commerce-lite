import { useState } from "react";
import { Card, CardContent } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { useReceivePurchaseOrder, type PurchaseOrder } from "~/lib/api-query-options/purchasing";
import { seededName } from "~/lib/seeded-names";
import { isOpenPurchaseOrder, PurchaseOrderStatusBadge } from "./purchasing-status";
import { ReceiveDocument } from "./ReceiveDocument";

/**
 * Receive a purchase order (Shopify's "Receive inventory"): count what
 * arrived and book it at the destination in one write. Each SKU's cost per item
 * moves to the average unless the tick is taken off: a cost left behind makes
 * every later margin wrong, and nobody is told.
 */
export function PurchaseOrderReceive({ order, onReload }: { order: PurchaseOrder; onReload: () => Promise<void> }) {
  const t = useMessages(purchasingMessages);
  const receive = useReceivePurchaseOrder();
  // Moving costs to the average writes them: only for staff who can see costs.
  const { inventory: { canViewCosts } } = useCatalogActionPermissions();
  const [costChoice, setUpdateCost] = useState(true);
  const updateCost = canViewCosts && costChoice;
  const lines = order.lines.map((line) => ({ ...line, open: Math.max(0, line.quantity - line.receivedQuantity), received: line.receivedQuantity, total: line.quantity }));
  return (
    <ReceiveDocument
      kind="purchase-order"
      document={order}
      status={<PurchaseOrderStatusBadge status={order.status} />}
      lines={lines}
      open={isOpenPurchaseOrder(order.status) && lines.some((line) => line.open > 0 && !line.retired)}
      receiving={t("receivingAt", { location: seededName(order.destination) })}
      receive={receive}
      updateCost={updateCost}
      notOnDocument={(code) => t("notOnPurchaseOrder", { code })}
      onReload={onReload}
    >
      {canViewCosts ? (
        <Card>
          <CardContent className="pt-4">
            <ChoiceField
              id="receive-update-cost"
              label={t("updateCost")}
              help={t("updateCostHelp")}
              control={(
                <Checkbox
                  id="receive-update-cost"
                  checked={updateCost}
                  disabled={receive.isPending}
                  aria-describedby="receive-update-cost-help"
                  onCheckedChange={(checked) => setUpdateCost(checked === true)}
                />
              )}
            />
          </CardContent>
        </Card>
      ) : null}
    </ReceiveDocument>
  );
}
