// The one-line summary of what a discount applies to: apart from the picker, so
// the list does not load it.
import type { Scope } from "./discount-form";
import { useMessages } from "~/i18n";
import { discountsMessages } from "~/i18n/discounts";

/** "Panjabi, Attar and 1 more"; "3 products" until the names load. */
export function useScopeLabel(): (scope: Scope, items: Map<string, { name: string }>) => string {
  const t = useMessages(discountsMessages);
  return (scope, items) => {
    const names = scope.ids.map((id) => items.get(id)?.name).filter((name): name is string => Boolean(name));
    if (names.length < scope.ids.length) {
      const count = scope.ids.length;
      return scope.kind === "products"
        ? count === 1 ? t("countProduct") : t("countProducts", { count })
        : count === 1 ? t("countCollection") : t("countCollections", { count });
    }
    return names.length <= 2
      ? names.join(", ")
      : t("namesMore", { names: names.slice(0, 2).join(", "), count: names.length - 2 });
  };
}
