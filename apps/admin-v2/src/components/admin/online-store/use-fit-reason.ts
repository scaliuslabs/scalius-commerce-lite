import type { FitCondition, StoreShape, StorefrontThemeFallback } from "@scalius/shared/storefront-theme";
import { formatNumber, useMessages } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";

type MessageKey = keyof (typeof onlineStoreCommonMessages)["en"];

/**
 * A fit condition in plain words: what the store needs for a choice to show
 * as chosen, with the value the resolver judged it on (the store's shape).
 */
export function useFitReason(facts: StoreShape) {
  const t = useMessages(onlineStoreCommonMessages);
  const option = (key: string) => t(key as MessageKey);
  const reason = (condition: FitCondition): string => {
    if ("anyOf" in condition) return condition.anyOf.map(reason).join(" ");
    const what = option(`fact_${condition.fact}`);
    if ("equals" in condition) return t("fitNeeds", { what });
    const value = formatNumber(facts[condition.fact]);
    if (condition.min !== undefined && condition.max !== undefined) {
      return t("fitBetween", { what, min: formatNumber(condition.min), max: formatNumber(condition.max), value });
    }
    if (condition.max !== undefined) return t("fitAtMost", { what, max: formatNumber(condition.max), value });
    return t("fitAtLeast", { what, min: formatNumber(condition.min ?? 0), value });
  };
  return (fallback: Pick<StorefrontThemeFallback, "failed">) => fallback.failed.map(reason).join(" ");
}
