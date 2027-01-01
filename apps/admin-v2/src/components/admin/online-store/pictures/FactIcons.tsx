/** The icons of what the store says of itself: one place for the delivery strip and the lines under the buy buttons, wherever a merchant looks for them. */
import { useContext } from "react";
import { STOREFRONT_FACT_ICONS, STOREFRONT_FACT_KINDS } from "@scalius/shared/storefront-theme";
import { useMessages } from "~/i18n";
import { pictureMessages } from "~/i18n/pictures";
import type { MediaPreviews } from "../schema-form/media-previews";
import { IconField } from "./IconField";
import { ThemeFormContext } from "./form-context";

export function FactIcons({ id, media }: { id: string; media: MediaPreviews }) {
  const t = useMessages(pictureMessages);
  const form = useContext(ThemeFormContext);
  if (!form) return null;
  const { theme, setDraft } = form;
  return (
    <fieldset className="space-y-2" data-fact-icons>
      <legend className="text-body font-medium">{t("factIcons")}</legend>
      <ul className="grid grid-cols-2 gap-2">
        {STOREFRONT_FACT_KINDS.map((kind) => (
          <li key={kind} className="flex min-w-0 items-center gap-2">
            <IconField id={`${id}-${kind}`} label={t(`fact_${kind}`)} hideLabel value={theme.blocks.facts?.[kind]} own={STOREFRONT_FACT_ICONS[kind]} hint={t(`fact_${kind}`)} media={media}
              onChange={(icon) => setDraft((current) => ({ ...current, blocks: { ...current.blocks, facts: { ...current.blocks.facts, [kind]: icon } } }))} />
            <span className="min-w-0 text-body" aria-hidden="true">{t(`fact_${kind}`)}</span>
          </li>
        ))}
      </ul>
      <p className="text-body text-muted-foreground">{t("factIconsHelp")}</p>
    </fieldset>
  );
}
