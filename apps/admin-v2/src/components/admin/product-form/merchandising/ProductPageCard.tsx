import { useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { LayoutField } from "@/components/admin/layouts/LayoutField";
import { layoutCategories } from "@/components/admin/layouts/layout-categories";
import { useMessages } from "~/i18n";
import { productMerchandisingMessages } from "~/i18n/product-merchandising";
import { productBaseSectionQueryOptions } from "./section-api";
import { useProductSection } from "./product-sections";
import { useSectionDraft } from "./use-section-draft";
import { ChoiceField, ReadOnlyValue } from "~/components/ui/field";
import type { Category, ProductFormValues } from "../types";

interface PageSettings {
  layout: string | null;
  emiEligible: boolean;
}

/** Side card: which layout the product's page uses, and whether it shows EMI. */
export default function ProductPageCard({ productId, form, categories, readOnly }: {
  productId: string;
  form: UseFormReturn<ProductFormValues>;
  categories: Category[];
  readOnly: boolean;
}) {
  const t = useMessages(productMerchandisingMessages);
  const queryClient = useQueryClient();
  const { data } = useQuery(productBaseSectionQueryOptions(productId));
  const loaded = useMemo<PageSettings | undefined>(
    () => (data ? { layout: data.product.layout, emiEligible: data.product.emiEligible } : undefined),
    [data],
  );
  const { draft, setDraft, saved, dirty, markSaved, prepareRebase } = useSectionDraft(loaded);
  const sent = useRef<PageSettings | null>(null);
  const shown = readOnly ? loaded : draft;
  // The category being chosen now: the layout it gives its products shows before the save.
  const [categoryId, isGiftCard] = useWatch({ control: form.control, name: ["categoryId", "isGiftCard"] });

  useProductSection({
    label: t("productPage"),
    dirty: !readOnly && dirty,
    navigationDirty: dirty,
    problems: null,
    prepareRebase: async () => {
      const latest = await queryClient.fetchQuery(productBaseSectionQueryOptions(productId));
      return () => prepareRebase({ layout: latest.product.layout, emiEligible: latest.product.emiEligible });
    },
    changes: () => {
      if (readOnly || !draft || !saved) return {};
      sent.current = draft;
      return {
        ...(draft.layout !== saved.layout ? { layout: draft.layout } : {}),
        ...(draft.emiEligible !== saved.emiEligible ? { emiEligible: draft.emiEligible } : {}),
      };
    },
    saved: () => {
      if (sent.current) markSaved(sent.current);
      void queryClient.invalidateQueries({ queryKey: productBaseSectionQueryOptions(productId).queryKey });
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("productPage")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {shown ? (
          <>
            <LayoutField
              kind="product"
              value={shown.layout}
              onChange={(layout) => setDraft({ ...shown, layout })}
              follows={{ categories: layoutCategories(categoryId, categories), label: "sameAsCategory" }}
              suits={isGiftCard ? ["gift_card"] : []}
              path={data?.product.isActive ? `/products/${data.product.slug}` : null}
              readOnly={readOnly}
            />
            {readOnly ? <ReadOnlyValue label={t("emiEligible")} value={t(shown.emiEligible ? "yes" : "no")} /> : <ChoiceField
              id="product-emi"
              controlAt="end"
              label={t("emiEligible")}
              help={t("emiEligibleHelp")}
              control={(
              <Switch
                id="product-emi"
                checked={shown.emiEligible}
                onCheckedChange={(emiEligible) => setDraft({ ...shown, emiEligible })}
              />
              )}
            />}
          </>
        ) : (
          <Skeleton className="h-28 w-full" />
        )}
      </CardContent>
    </Card>
  );
}
