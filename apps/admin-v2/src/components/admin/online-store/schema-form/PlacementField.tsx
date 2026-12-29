/** Where a banner's words stand: nine places on a sketch of the picture, or the strip along its bottom (nothing chosen). */
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { STOREFRONT_BANNER_PLACEMENTS, type StorefrontBannerPlacement } from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { themeSettingMessages } from "~/i18n/theme-settings";
import type { SettingWidgetProps } from "./SchemaSettingsForm";

export function PlacementField({ id, label, help, value, onChange }: SettingWidgetProps) {
  const t = useMessages(themeSettingMessages);
  const chosen = typeof value === "string" ? value as StorefrontBannerPlacement : null;
  return (
    <div className="space-y-1.5">
      <p id={`${id}-label`} className="text-body font-medium">{label}</p>
      <RadioGroupPrimitive.Root
        id={id}
        value={chosen ?? ""}
        onValueChange={onChange}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-note`}
        className="grid w-full grid-cols-3 gap-1 rounded-lg border bg-muted p-1"
      >
        {STOREFRONT_BANNER_PLACEMENTS.map((place) => (
          <RadioGroupPrimitive.Item
            key={place}
            value={place}
            aria-label={t(`f.look.placement.${place}`)}
            className="group flex h-11 items-center justify-center rounded-md sm:pointer-fine:h-7 outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-ring data-[state=checked]:bg-card"
          >
            <span aria-hidden="true" className="size-2 rounded-full bg-muted-foreground group-data-[state=checked]:h-2.5 group-data-[state=checked]:w-6 group-data-[state=checked]:bg-primary" />
          </RadioGroupPrimitive.Item>
        ))}
      </RadioGroupPrimitive.Root>
      <p id={`${id}-note`} className="text-body text-muted-foreground">{chosen ? t(`f.look.placement.${chosen}`) : help}</p>
      {chosen ? <Button type="button" variant="ghost" size="sm" onClick={() => onChange(undefined)}>{t("f.look.placement.clear")}</Button> : null}
    </div>
  );
}
