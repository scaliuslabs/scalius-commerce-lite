import { Button } from "~/components/ui/button";
import { Trash2 } from "lucide-react";
import type { OrderItem, Product } from "./types";
import { useOrderForm } from "./OrderFormContext";
import { useOrderFormMoney } from "./order-form-money";
import { fromMinor } from "@scalius/shared/money";
import { useMessages } from "~/i18n";
import { useLineEntryText } from "~/lib/line-entry-text";
import { orderFormMessages } from "~/i18n/order-form";
import { orderItemVariantLabel } from "./order-item-presentation";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { OrderItemQuantityInput } from "./OrderItemQuantityInput";
import {
  exceededStockMessage,
  remainingStockForNewOrderLine,
} from "./manual-order-stock";

type ProductVariant = Product["variants"][number];

export const orderLineQuantityId = (index: number) => `order-line-${index}-quantity`;

interface OrderItemsTableProps {
  resolvedVariantsById?: Record<string, ProductVariant>;
}

/**
 * The order's lines: product, variant, quantity, line total and remove. Line
 * totals are before the order discount, so they add up to the subtotal.
 */
export function OrderItemsTable({ resolvedVariantsById = {} }: OrderItemsTableProps) {
  const { form, manualQuote } = useOrderForm();
  const { fmt, code } = useOrderFormMoney();
  const surcharge = (priceMinor: number) => fmt(priceMinor / 10 ** getDecimalPlaces(code));
  const t = useMessages(orderFormMessages);
  // The platform's words on a line ("Yes", "Add-on") in the dashboard's language.
  const present = useLineEntryText();
  const items = form.watch("items") as OrderItem[];

  const setItems = (next: OrderItem[]) =>
    form.setValue("items", next, { shouldDirty: true, shouldValidate: true });

  const handleQuantityChange = (index: number, quantity: number) => {
    const currentItems = [...form.getValues("items")];
    const currentItem = currentItems[index];
    if (!currentItem || currentItem.quantity === quantity) return;
    currentItems[index] = { ...currentItem, quantity };
    setItems(currentItems);
  };

  if (items.length === 0) {
    return (
      <div className="space-y-1 border-t pt-6 pb-2 text-center">
        <p className="text-body font-medium">{t("noItems")}</p>
        <p className="text-body text-muted-foreground">{t("noItemsHint")}</p>
      </div>
    );
  }

  // The quote numbers its lines by the form's rows: a bundle's items all name its row.
  const quotedRow = (index: number) => {
    if (!manualQuote.isCurrent || !manualQuote.data) return null;
    const lines = manualQuote.data.lines.filter((line) => line.index === index);
    if (lines.length === 0) return null;
    // A plain row's lines are its own SKU at its quantity; anything else is a quote of other rows.
    if (lines.every((line) => line.variantId === items[index]?.variantId) && lines.reduce((sum, line) => sum + line.quantity, 0) !== items[index]?.quantity) return null;
    return { totalMinor: lines.reduce((sum, line) => sum + line.lineSubtotalMinor, 0) };
  };
  const removeRow = (index: number) => setItems(form.getValues("items").filter((_, i) => i !== index));

  return (
    <ul className="divide-y border-t">
      {items.map((item, index) => {
        const variant = item.variantId ? resolvedVariantsById[item.variantId] : undefined;
        const quoted = quotedRow(index);
        const maximumQuantity = remainingStockForNewOrderLine(variant, items, index);
        const name = item.name ?? t("unknownProduct");
        const issues = [...new Set((manualQuote.itemIssues ?? []).filter((entry) => entry.index === index).map((entry) => entry.message))];
        const issueId = `order-line-issue-${index}`;
        const variantText = item.variantLabel !== undefined
          ? item.variantLabel
          : orderItemVariantLabel(variant);
        // A row's amount is its quote lines summed (a new bundle is several); its unit, that over its quantity.
        const total = quoted ? fromMinor(quoted.totalMinor, manualQuote.data!.decimalPlaces) : item.price * item.quantity;

        return (
          <li
            key={`${item.productId}-${item.variantId ?? "sku"}-${index}`}
            className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3"
          >
            <div className="min-w-0 flex-1 basis-40">
              <p className="truncate text-body font-medium">{name}</p>
              <p className="truncate text-body text-muted-foreground">
                {[variantText, fmt(quoted ? total / item.quantity : item.price)].filter(Boolean).join(" · ")}
              </p>
              {item.propertiesDisplay?.length ? (
                <ul className="text-body text-muted-foreground" aria-label={t("buyerInputs")}>
                  {item.propertiesDisplay.map(present).map((property) => (
                    <li key={property.key} className="break-words">
                      {property.label}: {property.displayValue}
                      {property.priceMinor > 0 ? <span className="tabular-nums"> (+{surcharge(property.priceMinor)})</span> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {issues.length > 0 ? <p id={issueId} className="text-body text-destructive">{issues.join(" ")}</p> : null}
            </div>
            <OrderItemQuantityInput
              id={orderLineQuantityId(index)}
              quantity={item.quantity}
              itemName={name}
              onQuantityChange={(quantity) => handleQuantityChange(index, quantity)}
              maxQuantity={maximumQuantity ?? undefined}
              describedBy={issues.length > 0 ? issueId : undefined}
              maximumExceededMessage={maximumQuantity === null
                ? undefined
                : exceededStockMessage(maximumQuantity)}
            />
            {/* Wide enough for a lakh-sized line total, so every row's quantity field sits in one column. */}
            <p className="min-w-32 text-end text-body font-medium tabular-nums">
              {fmt(total)}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => removeRow(index)}
              aria-label={t("remove", { name })}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
