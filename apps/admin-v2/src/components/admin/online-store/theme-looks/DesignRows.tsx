/** The settings of one group as rows of pictures, the ones used least behind "More settings". */
import { useContext, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { STOREFRONT_BUTTON_CORNERS, STOREFRONT_FILTER_MIN_RESULTS, type StorefrontCartSign, type StorefrontIconLine, type StorefrontTypePairing } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { themeDesignMessages } from "~/i18n/theme-design";
import type { SetTheme, Theme } from "../theme-fields";
import { ShowPreviewDeviceContext, ShowPreviewPartContext } from "../theme-reveal";
import { CHOICE_DRAWINGS, ChoiceDrawing } from "./choice-drawings";
import { ChoiceRow } from "./ChoiceRow";
import { shownColors } from "./LookPicture";
import { ButtonSample, CornerSample, IconSample, LetterSample } from "./ChoiceSamples";
import { LazyIcon } from "../pictures/LazyIcon";
import { DESIGN_SETTINGS, designSettingsOf, designValue, withDesignValue, type DesignGroupId, type DesignSetting, type DesignSettingId, type DesignValue } from "./design-settings";

type Words = keyof (typeof themeDesignMessages)["en"];
const CORNERS = { sharp: "0px", round: "12px", arch: "999px 999px 2px 2px" } as const;

function pictureOf(id: DesignSettingId, value: DesignValue, theme: Theme, sample: string): ReactNode {
  const colors = shownColors(theme.tokens);
  if (id === "letters") return <LetterSample pairing={value as StorefrontTypePairing} />;
  if (id === "buttonShape") return <ButtonSample radius={STOREFRONT_BUTTON_CORNERS[value as keyof typeof STOREFRONT_BUTTON_CORNERS]} words={sample} color={colors.primary} ink={colors["primary-foreground"]} />;
  if (id === "corners") return <CornerSample radius={CORNERS[value as keyof typeof CORNERS]} color={colors.muted} />;
  if (id === "cartSign") return <IconSample><LazyIcon name={value as StorefrontCartSign} line={theme.tokens.iconLine} className="size-6" /></IconSample>;
  if (id === "iconLine") return <IconSample>{(["truck", "heart"] as const).map((name) => <LazyIcon key={name} name={name} line={value as StorefrontIconLine} className="size-6" />)}</IconSample>;
  return <ChoiceDrawing>{(CHOICE_DRAWINGS[id] as Record<string, ReactNode>)[String(value)]}</ChoiceDrawing>;
}

export function DesignRow({ id, theme, setDraft, apply = (current, value) => withDesignValue(current, id, value), onChosen }: {
  id: DesignSettingId;
  theme: Theme;
  setDraft: SetTheme;
  /** What a choice does to the theme, where it is more than its value. */
  apply?: (theme: Theme, value: DesignValue) => Theme;
  onChosen?: (value: DesignValue) => void;
}) {
  const t = useMessages(themeDesignMessages);
  const showDevice = useContext(ShowPreviewDeviceContext);
  const showPart = useContext(ShowPreviewPartContext);
  const setting: DesignSetting = DESIGN_SETTINGS[id];
  return (
    <ChoiceRow
      id={id}
      title={t(id as Words)}
      help={setting.help ? t(`${id}.help` as Words, { count: STOREFRONT_FILTER_MIN_RESULTS }) : undefined}
      across={setting.across}
      note={setting.device ? t(`only.${setting.device}`) : undefined}
      quiet={id === "letters"}
      value={String(designValue(theme, id))}
      choices={setting.values.map((value) => {
        const label = t(`${id}.${value}` as Words);
        return { value: String(value), label, picture: pictureOf(id, value, theme, t("buttonSample")) };
      })}
      onChoose={(chosen) => {
        const value = setting.values.find((each) => String(each) === chosen);
        if (value === undefined) return;
        // The preview shows the device and the part of the page the choice is seen on.
        showDevice?.(setting.device ?? null);
        showPart?.(setting.at ?? null, value);
        setDraft((current) => apply(current, value));
        onChosen?.(value);
      }}
    />
  );
}

export function DesignRows({ group, theme, setDraft, leaveOut = [], children }: {
  group: DesignGroupId;
  theme: Theme;
  setDraft: SetTheme;
  /** Settings the caller draws itself. */
  leaveOut?: readonly DesignSettingId[];
  /** More of the group's settings, under the last row in sight. */
  children?: ReactNode;
}) {
  const t = useMessages(themeDesignMessages);
  const [open, setOpen] = useState(false);
  const ids = designSettingsOf(group).filter((id) => !leaveOut.includes(id));
  const more = ids.filter((id) => (DESIGN_SETTINGS[id] as DesignSetting).more);
  const row = (id: DesignSettingId) => <DesignRow key={id} id={id} theme={theme} setDraft={setDraft} />;
  return (
    <div className="flex flex-col gap-6">
      {ids.filter((id) => !more.includes(id)).map(row)}
      {more.length > 0 ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-11 w-full items-center justify-between gap-2 border-t border-border pt-3 text-start text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="flex min-w-0 flex-col">
            {t("more")}
            {open ? null : <span className="truncate font-normal text-muted-foreground">{more.map((id) => t(id as Words)).join(", ")}</span>}
          </span>
          <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-180")} />
        </button>
      ) : null}
      {open ? more.map(row) : null}
      {children}
    </div>
  );
}
