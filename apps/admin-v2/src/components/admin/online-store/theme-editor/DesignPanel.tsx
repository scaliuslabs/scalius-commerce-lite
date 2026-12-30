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
import { themeColorSets } from "../theme-settings";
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

interface Look { id: string; name: string; tokens: LookTokens; pictures?: { computer: string; phone: string | null } | null; choice: StorefrontTemplateChoice }

/** Every look a shop can take: the built-in ones, then the installed theme apps'. */
function useLooks(apps: PartProps["apps"]): Look[] {
  const locale = getLocale() === "bn" ? "bn" : "en";
  return useMemo(() => [
    ...STOREFRONT_START_IDS.map((id): Look => {
      const template = storefrontStartTemplate(id);
      return { id, name: STOREFRONT_STARTS[id].name[locale], tokens: storefrontTemplateTheme(template, id).tokens, choice: { kind: "core", key: template, start: id } };
    }),
    ...appTemplates(apps).map(({ key, name, theme, pictures }): Look => ({ id: key, name, pictures, tokens: { ...storefrontTemplateTheme("bazaar").tokens, ...theme.tokens }, choice: { kind: "app", key, theme } })),
  ], [apps, locale]);
}

/** The look a theme names. */
const lookOf = (theme: Theme): string => theme.apps?.template ?? theme.start ?? theme.template;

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
  const wasAt = useRef(0);
  const parts = { theme, media, apps, setDraft };

  // The samples of letters are set in the shop's own fonts, fetched once this tab shows.
  useEffect(() => {
    void import("../type-preview-fonts").then(({ registerTypePreviewFonts }) => registerTypePreviewFonts());
  }, []);
  const showSet = useRef(colorSet?.setSet);
  showSet.current = colorSet?.setSet;
  useEffect(() => {
    if (!reveal) return;
    setView(reveal.group === "productCards" ? "cards" : reveal.group === "logo" ? "logo" : reveal.colorSet === "darkColors" && themeColorSets(theme).includes("colors") ? "dark" : "colors");
    if (reveal.group === "colors") showSet.current?.(reveal.colorSet ?? "colors");
  }, [reveal]); // eslint-disable-line react-hooks/exhaustive-deps -- once per request, by the theme it was made for

  /** What scrolls is the tab: a group opens at its top, and the way back leads to where one was. */
  const scroller = (inside: HTMLElement | null) => inside?.closest<HTMLElement>("[role=tabpanel]");
  const open = (next: DesignView) => {
    wasAt.current = scroller(root.current)?.scrollTop ?? 0;
    setView(next);
    onView?.(next);
    // The canvas shows the colours that are edited: the dark ones while dark mode is open.
    if (next === "dark" && themeColorSets(theme).includes("darkColors")) colorSet?.setSet("darkColors");
    if (next === "colors") colorSet?.setSet("colors");
    requestAnimationFrame(() => {
      scroller(back.current)?.scrollTo({ top: 0 });
      back.current?.focus({ preventScroll: true });
    });
  };
  // Back to the button that opened it.
  const close = () => {
    const from = view;
    setView(null);
    requestAnimationFrame(() => {
      scroller(root.current)?.scrollTo({ top: wasAt.current });
      root.current?.querySelector<HTMLButtonElement>(`[data-design-open="${from}"]`)?.focus({ preventScroll: true });
    });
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
      <ColorRow theme={theme} setDraft={setDraft} onOwn={() => open("colors")} />
      <DesignRow id="letters" theme={theme} setDraft={setDraft} />
      <DesignRow id="buttonShape" theme={theme} setDraft={setDraft} />
      <DesignRow id="corners" theme={theme} setDraft={setDraft} />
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
      <ChoiceRow
        id="look"
        title={t("look")}
        help={t("lookHelp")}
        action={looks.length > LOOKS_IN_SIGHT ? (
          <Button type="button" variant="link" size="sm" aria-expanded={shown === inOrder} onClick={() => setAll(!all)}>{t(shown === inOrder ? "lookFewer" : "lookAll")}</Button>
        ) : undefined}
        value={current}
        choices={shown.map(({ id, name, tokens, pictures }): Choice => ({ value: id, label: name, picture: <LookPicture id={id} name={name} tokens={tokens} pictures={pictures ?? null} className="aspect-[4/3]" /> }))}
        onChoose={(id) => {
          const look = looks.find((each) => each.id === id);
          if (look) onLook(look.choice);
        }}
      />
  );
}

/** The ready sets as strips, and last the shop's own. */
function ColorRow({ theme, setDraft, onOwn }: { theme: Theme; setDraft: SetTheme; onOwn: () => void }) {
  const t = useMessages(themeDesignMessages);
  const names = useMessages(onlineStoreMessages);
  return (
      <ChoiceRow
        id="colors"
        title={t("colors")}
        action={<Button type="button" variant="link" size="sm" data-design-open="colors" onClick={onOwn}>{t("colorsOwn")}</Button>}
        quiet
        across={5}
        value={themePalette(theme)}
        choices={STOREFRONT_THEME_PALETTE_KEYS.map((key): Choice => {
          const { background, muted, foreground, primary } = STOREFRONT_THEME_PALETTES[key][theme.tokens.colorScheme === "dark" ? "dark" : "light"];
          return { value: key, label: names(`palette_${key}`), picture: <ColorSample colors={[background, muted, foreground, primary]} /> };
        })}
        onChoose={(key) => setDraft((current) => setThemePalette(current, key as StorefrontThemePaletteKey))}
      />
  );
}
