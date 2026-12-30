// What customs asks about a SKU, folded: a shop that sends nothing abroad sees
// one closed line that says so, and nothing of it is loaded until the line is opened.
import * as React from "react";
import { ChevronDown } from "lucide-react";
import type { SkuCustoms, SkuCustomsInput } from "@scalius/shared/sku-customs";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { ReadOnlyValue } from "~/components/ui/field";
import { useMessages } from "~/i18n";
import { skuCustomsMessages } from "~/i18n/sku-customs";
import { countryName } from "~/lib/country-name";
import { lazy } from "~/lib/lazy";

export type CustomsDraft = SkuCustomsInput | null | undefined;

export const CustomsFields = lazy(() => import("./CustomsFields").then((module) => ({ default: module.CustomsFields })));

/** "610910 · Bangladesh · Cotton T-shirt"; null when there is nothing. */
const summaryOf = (customs: CustomsDraft): string | null =>
  [customs?.code, customs?.originCountry ? countryName(customs.originCountry) : null, customs?.description].filter(Boolean).join(" · ") || null;

export function ShippingAbroad({ customs, onChange, error, readOnly = false, inset = false }: {
  customs: CustomsDraft;
  onChange: (customs: SkuCustoms | null) => void;
  error?: string;
  readOnly?: boolean;
  inset?: boolean;
}) {
  const t = useMessages(skuCustomsMessages);
  const [opened, setOpened] = React.useState(false);
  const contentId = React.useId();
  const summary = summaryOf(customs);
  if (readOnly) return summary ? <ReadOnlyValue label={t("title")} value={summary} /> : null;
  // A problem is never folded away.
  const open = opened || Boolean(error);
  return (
    <div className="min-w-0">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ms-2 max-w-full"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={() => setOpened(!open)}
      >
        <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0 transition-transform", !open && "-rotate-90 rtl:rotate-90")} />
        {t("title")}
        {!open ? <span className="min-w-0 truncate font-normal text-muted-foreground">{summary ?? t("notSet")}</span> : null}
      </Button>
      {open ? (
        <div id={contentId} className="space-y-3 pt-2">
          <p className="text-body text-muted-foreground">{t("help")}</p>
          <React.Suspense fallback={<div className="h-9" aria-hidden="true" />}>
            <CustomsFields customs={customs} onChange={onChange} error={error} inset={inset} />
          </React.Suspense>
        </div>
      ) : null}
    </div>
  );
}
