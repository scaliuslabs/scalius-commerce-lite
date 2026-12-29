/**
 * Theme settings (the editor's second tab, Shopify's): colours, fonts, the
 * brand images and product cards, store-wide. The header (with its
 * announcement bar and menus) and the footer are rows of every page's tree;
 * their settings are here too, for the editor's settings panel. An app can
 * skin the header, the footer or the product card (AppSkinSettings.tsx).
 */
import { CardCustomFields } from "../schema-form/CardCustomFields";
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Link } from "@tanstack/react-router";
import {
  HEADER_LOGO_WIDTH_MAX,
  HEADER_LOGO_WIDTH_MIN,
  HEADER_LOGO_WIDTH_STEP,
} from "@scalius/shared/brand-presentation";
import {
  STOREFRONT_HEADER_TONES,
  STOREFRONT_NAVIGATION_SOURCES,
  failedFitConditions,
  storefrontBlockVariants,
  storefrontVariantSpec,
  type ResolvedStorefrontTheme,
  type ResolvedStorefrontThemeLayout,
  type StorefrontHeaderTone,
  type StorefrontNavigationSource,
} from "@scalius/shared/storefront-theme";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import { themeSettingMessages } from "~/i18n/theme-settings";
import type { ThemeApp } from "~/lib/api-query-options/online-store";
import { STYLE_LABEL_SCOPE, styleTokensSpec } from "../schema-form/registry-forms";
import { SchemaSettingsForm } from "../schema-form/SchemaSettingsForm";
import { MediaField, type MediaPreviews, type SectionMediaPreview } from "../schema-form/resource-fields";
import { BlockSettingsFields, ColorFields, FitNote, useFitReason, variantRenders, type SetTheme, type Theme } from "../theme-fields";
import { CardStyleSketch, FooterSketch, HeaderSketch, MobileNavigationSketch, NavigationSketch, VisualChoice } from "../ThemeChoices";
import { SwitchField } from "./ListingPanels";
import { blockFallback, darkLogoHelp, darkLogoMissing, darkLogoOffered, lightLogoOffered, setBlockVariant, THEME_FIELD_IDS, type ThemeBlockSlot } from "../theme-settings";
import { headerTone, setHeaderTone } from "../theme-color-edits";
import { TypographyCard } from "../TypographyCard";
import { ShowPreviewDeviceContext, ThemeRevealContext, useThemeReveal, type ThemeRevealRequest, type ThemeSettingsGroup } from "../theme-reveal";
import { Field } from "~/components/ui/field";
import { AppSkinSettings, type SkinSettingsPlace } from "./AppSkinSettings";

type MessageKey = keyof (typeof onlineStoreMessages)["en"];

/** Theme settings' groups close all but one (no panel taller than the screen); null where groups stay open. */
const OpenGroup = createContext<{ open: string | null | undefined; toggle: (id: string) => void } | null>(null);

/** One group of settings in a panel: a heading (a toggle in Theme settings), what it is for, then its fields. */
function SettingsGroup({ title, description, action, defaultOpen = false, name, onOpen, children }: {
  title: ReactNode;
  /** Names the group for "setting to fix": a request for it opens the group. */
  name?: ThemeSettingsGroup;
  description?: ReactNode;
  action?: ReactNode;
  /** Open until the merchant opens another group. */
  defaultOpen?: boolean;
  /** The merchant opened the group. */
  onOpen?: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  const groups = useContext(OpenGroup);
  const reveal = useThemeReveal();
  const toggle = useRef(groups?.toggle);
  toggle.current = groups?.toggle;
  const asked = name !== undefined && reveal?.group === name ? reveal.nonce : 0;
  // Opens once per request; the merchant can close it again afterwards.
  useEffect(() => {
    if (asked > 0) toggle.current?.(id);
  }, [asked, id]);
  const open = groups === null || groups.open === id || (groups.open === undefined && defaultOpen);
  return (
    <section className="border-b border-border last:border-b-0">
      {groups ? (
        <h2>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-body`}
            onClick={() => {
              groups.toggle(open ? "" : id);
              if (!open) onOpen?.();
            }}
            className="flex h-12 w-full items-center justify-between gap-2 px-4 text-start text-heading-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {title}
            <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-180")} aria-hidden="true" />
          </button>
        </h2>
      ) : <h2 className="px-4 pt-4 text-heading-sm">{title}</h2>}
      {open ? (
        <div id={`${id}-body`} className={cn("space-y-4 px-4 pb-4", groups === null && "pt-1")}>
          {description ? <p className="text-body text-muted-foreground">{description}</p> : null}
          {action ? <div>{action}</div> : null}
          {children}
        </div>
      ) : null}
    </section>
  );
}

/** The store-wide look beyond colours and type: how products stand, the size of a card, photos and corners. */
function StyleFields({ theme, media, setDraft, onShowCards }: { theme: Theme; media: MediaPreviews; setDraft: SetTheme; onShowCards?: () => void }) {
  return (
    <SchemaSettingsForm
      idPrefix="theme-style"
      scope={STYLE_LABEL_SCOPE}
      spec={styleTokensSpec()}
      value={theme.tokens}
      onChange={(tokens) => {
        setDraft((current) => ({ ...current, tokens: { ...current.tokens, ...tokens } }));
        // What only product cards show brings the preview to them.
        if (CARD_TOKENS.some((key) => key in tokens && (tokens as Partial<Theme["tokens"]>)[key] !== theme.tokens[key])) onShowCards?.();
      }}
      media={media}
    />
  );
}
const CARD_TOKENS = ["grid", "cardSize", "imageRatio"] as const;

/** A block's variant picker as sketches, its fit note and its generated settings. */
function useBlockChoice(theme: Theme, resolved: ResolvedStorefrontTheme, setDraft: SetTheme, media: MediaPreviews) {
  const t = useMessages(onlineStoreMessages);
  const option = (key: string) => t(key as MessageKey);
  const fitReason = useFitReason(resolved.facts);
  // Header, menu and footer layouts this store cannot show yet say why (card styles depend on other blocks: their note stays below).
  const unavailable = (slot: ThemeBlockSlot, value: string): string | undefined => {
    if (slot !== "header" && slot !== "desktopNav" && slot !== "mobileNav" && slot !== "footer") return undefined;
    const failed = failedFitConditions(storefrontVariantSpec(slot, value).requires ?? [], { facts: resolved.facts, blocks: {} });
    return failed.length > 0 ? fitReason({ failed }) : undefined;
  };
  return {
    options: <Render,>(slot: ThemeBlockSlot, prefix: string, sketch: (render: Render, variant: string) => ReactNode, help = false) =>
      storefrontBlockVariants(slot).map((value) => ({
        value,
        label: option(`${prefix}_${value}`),
        help: help ? option(`${prefix}_${value}Help`) : undefined,
        unavailable: unavailable(slot, value),
        sketch: sketch(variantRenders<Render>(slot, value), value),
      })),
    set: (slot: ThemeBlockSlot) => (variant: string) => setDraft((current) => setBlockVariant(current, slot, variant)),
    fitNote: (slot: ThemeBlockSlot, prefix: string) => (
      <FitNote fallback={blockFallback(resolved, slot)} name={(variant) => option(`${prefix}_${variant}`)} reason={fitReason} />
    ),
    fields: (slot: ThemeBlockSlot) => <BlockSettingsFields slot={slot} theme={theme} setDraft={setDraft} media={media} />,
  };
}

/**
 * The brand: header logo (and its width), the logo for dark pages, footer logo and browser tab icon,
 * picked from Files and kept as media ids in the theme draft, so they
 * preview, publish and restore with the rest of the theme.
 */
function BrandFields({ theme, media, setDraft }: { theme: Theme; media: MediaPreviews; setDraft: SetTheme }) {
  const t = useMessages(onlineStoreMessages);
  const { brand } = theme;
  const setBrand = (next: Partial<Theme["brand"]>) =>
    setDraft((current) => ({ ...current, brand: { ...current.brand, ...next } }));
  const image = (key: "logo" | "darkLogo" | "footerLogo" | "favicon") => ({
    mediaId: brand[key],
    previews: media.previews,
    fit: "contain" as const,
    onPick: (picked: SectionMediaPreview) => {
      media.remember(picked);
      setBrand({ [key]: picked.id } as Partial<Theme["brand"]>);
    },
    onRemove: () => setBrand({ [key]: null } as Partial<Theme["brand"]>),
  });
  return (
    <>
      <MediaField id={THEME_FIELD_IDS.logo} label={t("headerLogo")} help={t("headerLogoHelp")} {...image("logo")} />
      {brand.logo ? (
        <Field id={THEME_FIELD_IDS.logoWidth} label={<>{t("logoWidth", { width: brand.logoWidth })}</>}>
          <input
            id={THEME_FIELD_IDS.logoWidth}
            type="range"
            min={HEADER_LOGO_WIDTH_MIN}
            max={HEADER_LOGO_WIDTH_MAX}
            step={HEADER_LOGO_WIDTH_STEP}
            value={brand.logoWidth}
            onChange={(event) => setBrand({ logoWidth: Number(event.target.value) })}
            className="h-11 w-full accent-primary sm:pointer-fine:h-6"
            aria-valuetext={`${brand.logoWidth}px`}
          />
        </Field>
      ) : null}
      {darkLogoOffered(theme) ? (
        <MediaField id={THEME_FIELD_IDS.darkLogo} label={t("darkLogo")} help={t(darkLogoHelp(theme))} {...image("darkLogo")} />
      ) : null}
      {lightLogoOffered(theme) ? (
        <SwitchField
          id={THEME_FIELD_IDS.lightLogo}
          label={t("lightLogo")}
          help={t("lightLogoHelp")}
          checked={brand.lightLogo}
          onCheckedChange={(lightLogo) => setBrand({ lightLogo })}
        />
      ) : null}
      {darkLogoMissing(theme) ? (
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>{t("darkLogoMissing")}</AlertDescription>
        </Alert>
      ) : null}
      <MediaField id={THEME_FIELD_IDS.footerLogo} label={t("footerLogo")} help={t("footerLogoHelp")} {...image("footerLogo")} />
      <MediaField id={THEME_FIELD_IDS.favicon} label={t("favicon")} {...image("favicon")} />
    </>
  );
}

export function ThemeSettingsPanel({ theme, resolved, media, apps, setDraft, reveal = null, onShowCards }: {
  /** Brings the preview to the page's product cards: a change to them is seen where it happens. */
  onShowCards?: () => void;
  /** Opens the group a "setting to fix" is in. */
  reveal?: ThemeRevealRequest | null;
  theme: Theme;
  resolved: ResolvedStorefrontTheme;
  media: MediaPreviews;
  /** The active apps (one may draw the product card). */
  apps: readonly ThemeApp[];
  setDraft: SetTheme;
}) {
  const t = useMessages(onlineStoreMessages);
  const editor = useMessages(themeEditorFull);
  const block = useBlockChoice(theme, resolved, setDraft, media);
  // One group open at a time; the panel opens as a short list of its groups.
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ThemeRevealContext.Provider value={reveal}>
    <OpenGroup.Provider value={{ open, toggle: (id) => setOpen(id || null) }}>
      <SettingsGroup title={t("colors")} name="colors">
        <ColorFields theme={theme} setDraft={setDraft} logoUrl={theme.brand.logo ? media.previews.get(theme.brand.logo)?.url : null} />
      </SettingsGroup>
      <TypographyCard theme={theme} setDraft={setDraft} frame={SettingsGroup} />
      <SettingsGroup title={editor("styleGroup")}>
        <StyleFields theme={theme} media={media} setDraft={setDraft} onShowCards={onShowCards} />
      </SettingsGroup>
      <SettingsGroup title={t("logo")} name="logo">
        <BrandFields theme={theme} media={media} setDraft={setDraft} />
      </SettingsGroup>
      {/* One card for the whole store: its facts, buy action and hover photo; its shape follows the style above. */}
      <SettingsGroup title={t("productCards")} name="productCards" onOpen={onShowCards}>
        <AppSkinSettings unit="product_card" theme={theme} apps={apps} media={media} setDraft={setDraft}>
          {() => (
            <>
              <div className="max-w-48">
                <CardStyleSketch card={resolved.layout.productCard} />
              </div>
              {block.fields("card")}
            </>
          )}
        </AppSkinSettings>
        <CardCustomFields theme={theme} setDraft={setDraft} />
      </SettingsGroup>
    </OpenGroup.Provider>
    </ThemeRevealContext.Provider>
  );
}

/** The announcement bar over the header. */
export function AnnouncementSettings({ theme, resolved, media, setDraft }: { theme: Theme; resolved: ResolvedStorefrontTheme; media: MediaPreviews; setDraft: SetTheme }) {
  const t = useMessages(onlineStoreMessages);
  const block = useBlockChoice(theme, resolved, setDraft, media);
  return (
    <div className="space-y-4">
      <Field id="theme-top-bar" label={t("topBar")}>
        <SearchableSelect
          id="theme-top-bar"
          value={theme.blocks.topBar.variant}
          options={storefrontBlockVariants("topBar").map((variant) => ({
            value: variant,
            label: t(`topBar_${variant}` as MessageKey),
            description: t(`topBar_${variant}Help` as MessageKey),
          }))}
          onValueChange={block.set("topBar")}
          triggerClassName="w-full"
        />
      </Field>
      {block.fields("topBar")}
    </div>
  );
}

type PartProps = { theme: Theme; resolved: ResolvedStorefrontTheme; media: MediaPreviews; apps: readonly ThemeApp[]; setDraft: SetTheme };

/** The header's layout and the menus it shows on computers and phones (or the app that draws the header), and its colour, which either wears. */
export function HeaderSettings({ theme, resolved, media, apps, setDraft }: PartProps) {
  const words = useMessages(themeSettingMessages);
  return (
    <div className="space-y-4">
      <Field id="theme-header-tone" label={words("t.headerTone")}>
        <SearchableSelect
          id="theme-header-tone"
          value={headerTone(theme)}
          options={STOREFRONT_HEADER_TONES.map((tone) => ({ value: tone, label: words(`t.headerTone.${tone}`) }))}
          onValueChange={(tone) => setDraft((current) => setHeaderTone(current, tone as StorefrontHeaderTone))}
          triggerClassName="w-full"
        />
      </Field>
      <AppSkinSettings unit="header" theme={theme} apps={apps} media={media} setDraft={setDraft}>
        {(place) => <BuiltInHeaderSettings theme={theme} resolved={resolved} media={media} setDraft={setDraft} place={place} />}
      </AppSkinSettings>
    </div>
  );
}

function BuiltInHeaderSettings({ theme, resolved, media, setDraft, place }: Omit<PartProps, "apps"> & { place: SkinSettingsPlace }) {
  const t = useMessages(onlineStoreMessages);
  const fitReason = useFitReason(resolved.facts);
  const editor = useMessages(themeEditorFull);
  const block = useBlockChoice(theme, resolved, setDraft, media);
  const [open, setOpen] = useState<string | null | undefined>(undefined);
  const showDevice = useContext(ShowPreviewDeviceContext);
  return (
    <OpenGroup.Provider value={{ open, toggle: (id) => setOpen(id || null) }}>
      {/* The groups run edge to edge of the panel; inside the fallback, of its box. */}
      <div className={place === "alone" ? "-mx-4 border-t border-border" : place === "below" ? "-mx-4 border-t border-border" : "-mx-3 -mb-3 border-t border-border"}>
      <SettingsGroup title={editor("headerLayoutGroup")} defaultOpen>
        <VisualChoice
          label={t("header")}
          value={theme.blocks.header.variant}
          className="grid-cols-2"
          options={block.options<ResolvedStorefrontThemeLayout["header"]>("header", "header", (kind, variant) => <HeaderSketch kind={kind} variant={variant} />)}
          onChange={block.set("header")}
        />
        {block.fitNote("header", "header")}
        {block.fields("header")}
      </SettingsGroup>
      <SettingsGroup
        title={t("menuStyle")}
        onOpen={() => showDevice?.("desktop")}
        description={<>{t("menuStyleHelp")} <Link to="/admin/online-store/navigation" className="text-link hover:underline">{t("editMenus")}</Link></>}
      >
        <Field id="theme-navigation-source" label={t("menuSource")}>
          <SearchableSelect
            id="theme-navigation-source"
            value={theme.blocks.navigation.source}
            options={STOREFRONT_NAVIGATION_SOURCES.map((source) => ({
              value: source,
              label: t(`menuSource_${source}` as MessageKey),
              description: t(`menuSource_${source}Help` as MessageKey),
            }))}
            onValueChange={(source) => setDraft((current) => ({
              ...current,
              blocks: { ...current.blocks, navigation: { ...current.blocks.navigation, source: source as StorefrontNavigationSource } },
            }))}
            triggerClassName="w-full"
          />
          <FitNote
            fallback={resolved.fallbacks.find((fallback) => fallback.kind === "navigation" && fallback.key === "source") ?? null}
            name={(source) => t(`menuSource_${source}` as MessageKey)}
            reason={fitReason}
          />
        </Field>
        <VisualChoice
          label={t("menuStyleDesktop")}
          showLabel
          value={theme.blocks.desktopNav.variant}
          className="grid-cols-2"
          options={block.options<ResolvedStorefrontThemeLayout["navigation"]>("desktopNav", "navigation", (kind) => <NavigationSketch kind={kind} />, true)}
          onChange={block.set("desktopNav")}
        />
        {block.fitNote("desktopNav", "navigation")}
        {block.fields("desktopNav")}
      </SettingsGroup>
      <SettingsGroup title={t("menuStylePhone")} onOpen={() => showDevice?.("phone")}>
        <VisualChoice
          label={t("menuStylePhone")}
          value={theme.blocks.mobileNav.variant}
          className="grid-cols-2"
          options={block.options<ResolvedStorefrontThemeLayout["mobileNavigation"]>("mobileNav", "mobileNavigation", (kind) => <MobileNavigationSketch kind={kind} />, true)}
          onChange={block.set("mobileNav")}
        />
        {block.fields("mobileNav")}
      </SettingsGroup>
      </div>
    </OpenGroup.Provider>
  );
}

/** The footer's layout and words (or the app that draws the footer). */
export function FooterSettings({ theme, resolved, media, apps, setDraft }: PartProps) {
  const t = useMessages(onlineStoreMessages);
  const block = useBlockChoice(theme, resolved, setDraft, media);
  return (
    <AppSkinSettings unit="footer" theme={theme} apps={apps} media={media} setDraft={setDraft}>
      {() => (
        <div className="space-y-3">
          <p className="text-body text-muted-foreground">{t("footerLayoutHelp")}</p>
          <VisualChoice
            label={t("footer")}
            value={theme.blocks.footer.variant}
            className="grid-cols-2"
            options={block.options<ResolvedStorefrontThemeLayout["footer"]>("footer", "footer", (kind) => <FooterSketch kind={kind} />)}
            onChange={block.set("footer")}
          />
          {block.fitNote("footer", "footer")}
          {block.fields("footer")}
        </div>
      )}
    </AppSkinSettings>
  );
}
