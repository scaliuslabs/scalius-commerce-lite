/**
 * The Design tab: a look for the whole shop first, then one part of it at a
 * time (colours, fonts, buttons, corners), then a page or part of the shop by
 * name. Every choice is a picture, each real difference stands there once, and
 * the preview goes to where the opened group is seen.
 */
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import {
  STOREFRONT_STARTS,
  STOREFRONT_START_IDS,
  STOREFRONT_THEME_PALETTES,
  STOREFRONT_THEME_PALETTE_KEYS,
  storefrontStartTemplate,
  storefrontTemplateTheme,
  type StorefrontTemplateChoice,
  type StorefrontThemePaletteKey,
} from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { getLocale, useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeDesignMessages } from "~/i18n/theme-design";
import type { SetTheme, Theme } from "../theme-fields";
import { setThemePalette, themePalette } from "../theme-color-edits";
import { appTemplates } from "../theme-library";
import { ChoiceRow, type Choice } from "../theme-looks/ChoiceRow";
import { ColorSample } from "../theme-looks/ChoiceSamples";
import { DesignRow, DesignRows } from "../theme-looks/DesignRows";
import { DESIGN_GROUPS } from "../theme-looks/design-settings";
import { LookPicture, type LookTokens } from "../theme-looks/LookPicture";
import { PreviewColorSetContext, ThemeRevealContext, type ThemeRevealRequest } from "../theme-reveal";
import { CardsGroup, CategoryGroup, DarkGroup, EndsGroup, HeaderGroup, LogoGroup, OwnColors, ProductGroup, type PartProps } from "./DesignGroups";

export type DesignView = (typeof DESIGN_GROUPS)[number] | "colors" | "logo";
/** Looks in sight before "All looks". */
const LOOKS_IN_SIGHT = 6;

interface Look { id: string; name: string; tokens: LookTokens; choice: StorefrontTemplateChoice }

/** Every look a shop can take: the built-in ones, then the installed theme apps'. */
export function useLooks(apps: PartProps["apps"]): Look[] {
  const locale = getLocale() === "bn" ? "bn" : "en";
  return useMemo(() => [
    ...STOREFRONT_START_IDS.map((id): Look => {
      const template = storefrontStartTemplate(id);
      return { id, name: STOREFRONT_STARTS[id].name[locale], tokens: storefrontTemplateTheme(template, id).tokens, choice: { kind: "core", key: template, start: id } };
    }),
    ...appTemplates(apps).map(({ key, name, theme }): Look => ({ id: key, name, tokens: { ...storefrontTemplateTheme("bazaar").tokens, ...theme.tokens }, choice: { kind: "app", key, theme } })),
  ], [apps, locale]);
}

/** The look a theme names. */
export const lookOf = (theme: Theme): string => theme.apps?.template ?? theme.start ?? theme.template;

export function DesignPanel({ theme, media, apps, setDraft, reveal = null, onLook, onView }: PartProps & {
  /** Opens the group a "setting to fix" is in. */
  reveal?: ThemeRevealRequest | null;
  /** The whole shop in another look. */
  onLook: (choice: StorefrontTemplateChoice) => void;
  /** A group was opened: the preview goes to where it is seen. */
  onView?: (view: DesignView) => void;
}) {
  const t = useMessages(themeDesignMessages);
  const colorSet = useContext(PreviewColorSetContext);
  const [view, setView] = useState<DesignView | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const parts = { theme, media, apps, setDraft };

  // The samples of letters are set in the shop's own fonts, fetched once this tab shows.
  useEffect(() => {
    void import("../type-preview-fonts").then(({ registerTypePreviewFonts }) => registerTypePreviewFonts());
  }, []);
  const showSet = useRef(colorSet?.setSet);
  showSet.current = colorSet?.setSet;
  useEffect(() => {
    if (!reveal) return;
    setView(reveal.group === "productCards" ? "cards" : reveal.group === "logo" ? "logo" : reveal.colorSet === "darkColors" ? "dark" : "colors");
    if (reveal.group === "colors") showSet.current?.(reveal.colorSet ?? "colors");
  }, [reveal]);

  const open = (next: DesignView) => {
    setView(next);
    onView?.(next);
    requestAnimationFrame(() => back.current?.focus());
  };
  // Back to the button that opened it.
  const close = () => {
    const from = view;
    setView(null);
    requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>(`[data-design-open="${from}"]`)?.focus());
  };

  if (view) {
    const bodies: Record<DesignView, () => ReactNode> = {
      colors: () => <OwnColors {...parts} />,
      logo: () => <LogoGroup {...parts} />,
      text: () => <DesignRows group="text" theme={theme} setDraft={setDraft} />,
      header: () => <HeaderGroup {...parts} />,
      cards: () => <CardsGroup {...parts} />,
      category: () => <CategoryGroup {...parts} />,
      product: () => <ProductGroup {...parts} />,
      ends: () => <EndsGroup {...parts} />,
      dark: () => <DarkGroup {...parts} onScheme={(scheme) => colorSet?.setSet(scheme === "light" ? "colors" : "darkColors")} />,
    };
    return (
      <ThemeRevealContext.Provider value={reveal}>
        <div data-design-view={view} className="flex flex-col gap-4 p-4 pt-2">
          <div className="sticky top-0 z-10 -mx-4 flex items-center gap-1 border-b border-border bg-card px-2 py-1.5">
            <Button ref={back} type="button" variant="ghost" size="icon" aria-label={t("back")} onClick={close}><ArrowLeft aria-hidden="true" className="rtl:rotate-180" /></Button>
            <h2 className="text-heading-sm">{view === "colors" ? t("colorsOwn") : view === "logo" ? t("logo") : t(`group.${view}`)}</h2>
          </div>
          {bodies[view]()}
        </div>
      </ThemeRevealContext.Provider>
    );
  }

  const opener = (key: DesignView, name: string) => (
    <button key={key} type="button" onClick={() => open(key)} data-design-open={key}
      className="flex min-h-11 w-full items-center justify-between rounded-lg px-2 text-start text-body font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring sm:pointer-fine:min-h-10">
      {name}<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground rtl:rotate-180" />
    </button>
  );
  return (
    <div ref={root} className="flex flex-col gap-5 p-4">
      <LookRow theme={theme} apps={apps} onLook={onLook} />
      <section className="flex flex-col gap-5 border-t border-border pt-4">
        <p className="text-body text-muted-foreground">{t("lookChange")}</p>
        <ColorRow theme={theme} setDraft={setDraft} onOwn={() => open("colors")} />
        <DesignRow id="letters" theme={theme} setDraft={setDraft} />
        <DesignRow id="buttonShape" theme={theme} setDraft={setDraft} />
        <DesignRow id="corners" theme={theme} setDraft={setDraft} />
      </section>
      <nav aria-label={t("tabDesign")} className="-mx-2 flex flex-col border-t border-border pt-2">
        {opener("logo", t("logo"))}
        {DESIGN_GROUPS.map((group) => opener(group, t(`group.${group}`)))}
      </nav>
    </div>
  );
}

function LookRow({ theme, apps, onLook }: Pick<PartProps, "theme" | "apps"> & { onLook: (choice: StorefrontTemplateChoice) => void }) {
  const t = useMessages(themeDesignMessages);
  const looks = useLooks(apps);
  const current = lookOf(theme);
  const [all, setAll] = useState(false);
  // The look in use stands first; nothing moves under the pointer when another is pressed.
  const [first] = useState(current);
  const inOrder = [...looks.filter(({ id }) => id === first), ...looks.filter(({ id }) => id !== first)];
  const near = inOrder.slice(0, LOOKS_IN_SIGHT);
  const shown = all || !near.some(({ id }) => id === current) ? inOrder : near;
  return (
    <div className="flex flex-col gap-2">
      <ChoiceRow
        id="look"
        title={t("look")}
        help={t("lookHelp")}
        value={current}
        choices={shown.map(({ id, name, tokens }): Choice => ({ value: id, label: name, picture: <LookPicture id={id} name={name} tokens={tokens} className="aspect-[4/3]" /> }))}
        onChoose={(id) => {
          const look = looks.find((each) => each.id === id);
          if (look) onLook(look.choice);
        }}
      />
      {looks.length > LOOKS_IN_SIGHT ? (
        <Button type="button" variant="outline" size="sm" aria-expanded={shown === inOrder} onClick={() => setAll(!all)}>{t(shown === inOrder ? "lookFewer" : "lookAll")}</Button>
      ) : null}
    </div>
  );
}

/** The ready sets as strips, and last the shop's own. */
function ColorRow({ theme, setDraft, onOwn }: { theme: Theme; setDraft: SetTheme; onOwn: () => void }) {
  const t = useMessages(themeDesignMessages);
  const names = useMessages(onlineStoreMessages);
  return (
    <div className="flex flex-col gap-2">
      <ChoiceRow
        id="colors"
        title={t("colors")}
        quiet
        across={5}
        value={themePalette(theme)}
        choices={STOREFRONT_THEME_PALETTE_KEYS.map((key): Choice => {
          const { background, muted, foreground, primary } = STOREFRONT_THEME_PALETTES[key].light;
          return { value: key, label: names(`palette_${key}`), picture: <ColorSample colors={[background, muted, foreground, primary]} /> };
        })}
        onChoose={(key) => setDraft((current) => setThemePalette(current, key as StorefrontThemePaletteKey))}
      />
      <Button type="button" variant="outline" size="sm" data-design-open="colors" onClick={onOwn}>{t("colorsOwn")}</Button>
    </div>
  );
}
