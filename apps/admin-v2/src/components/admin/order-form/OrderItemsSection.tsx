import React from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useOrderForm } from "./OrderFormContext";
import { OrderItemsTable } from "./OrderItemsTable";
import { ProductPicker } from "./ProductPicker";
import type { Product } from "./types";
import { useMessages } from "@/i18n";
import { orderFormMessages } from "@/i18n/order-form";

type ProductVariant = Product["variants"][number];

export function OrderItemsSection() {
  const { form, refs } = useOrderForm();
  const t = useMessages(orderFormMessages);
  const items = form.watch("items");
  // Loaded variants, kept so quantity edits on added lines respect their stock.
  const [resolvedVariantsById, setResolvedVariantsById] = React.useState<Record<string, ProductVariant>>({});
  const itemsError = form.formState.errors.items;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("products")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <ProductPicker
          staged={items}
          inputRef={refs.productSearchInputRef}
          error={itemsError?.message ?? itemsError?.root?.message}
          onAdd={(line, variant) => {
            setResolvedVariantsById((current) => ({ ...current, [variant.id]: variant }));
            form.setValue("items", [...form.getValues("items"), line], { shouldDirty: true, shouldValidate: true });
          }}
        />
        <OrderItemsTable resolvedVariantsById={resolvedVariantsById} />
      </CardContent>
    </Card>
  );
}
