/**
 * The groups of the Design tab: rows of pictures (theme-looks/design-settings.ts)
 * with the few settings that are words, links or numbers under them. A part
 * pressed in the preview opens the same group, so a setting has one place. An
 * app may draw the header, the footer, the product card, the product page or
 * the list instead (AppSkinSettings.tsx).
 */
import { useContext, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { HEADER_LOGO_WIDTH_MAX, HEADER_LOGO_WIDTH_MIN, HEADER_LOGO_WIDTH_STEP } from "@scalius/shared/brand-presentation";
import {
  STOREFRONT_NAVIGATION_SOURCES,
  storefrontLogoOnHeader,
  storefrontThemeWithLogoDrawn,
  STOREFRONT_RECORD_PICTURES,
  storefrontLogoWanted,
  storefrontThemeWithLogoSeen,
  type StorefrontNavigationSource,
} from "@scalius/shared/storefront-theme";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Field } from "~/components/ui/field";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import type { ThemeApp } from "~/lib/api-query-options/online-store";
import { CardCustomFields } from "../schema-form/CardCustomFields";
import { MediaField, type MediaPreviews, type SectionMediaPreview } from "../schema-form/resource-fields";
import { useLogo, useReadLogo } from "../logo-color";
import { BlockSettingsFields, ColorFields, DarkFields, type SetTheme, type Theme } from "../theme-fields";
import { FactIcons } from "../pictures/FactIcons";
import { DesignRow, DesignRows } from "../theme-looks/DesignRows";
import type { DesignValue } from "../theme-looks/design-settings";
import { withDesignValue } from "../theme-looks/design-settings";
import { darkLogoHelp, darkLogoMissing, darkLogoOffered, lightLogoOffered } from "../theme-logos";
import { ShowPreviewDeviceContext } from "../theme-reveal";
import { THEME_FIELD_IDS } from "../theme-settings";
import { AppSkinSettings } from "./AppSkinSettings";
import { SwitchField } from "./SwitchField";

export type PartProps = { theme: Theme; media: MediaPreviews; apps: readonly ThemeApp[]; setDraft: SetTheme };
type MessageKey = keyof (typeof onlineStoreMessages)["en"];

/** Where the header logo's file is, once Files has said so. */
const logoUrlOf = (theme: Theme, media: MediaPreviews) => (theme.brand.logo ? media.previews.get(theme.brand.logo)?.url : null);

function Warning({ children }: { children: ReactNode }) {
  return <Alert variant="warning"><TriangleAlert aria-hidden="true" /><AlertDescription>{children}</AlertDescription></Alert>;
}

export function OwnColors({ theme, media, setDraft }: Omit<PartProps, "apps">) {
  return <ColorFields theme={theme} setDraft={setDraft} logoUrl={logoUrlOf(theme, media)} />;
}

export function DarkGroup({ theme, setDraft, onScheme }: Pick<PartProps, "theme" | "setDraft"> & { onScheme?: (scheme: DesignValue) => void }) {
  return <DarkFields theme={theme} setDraft={setDraft}><DesignRow id="scheme" theme={theme} setDraft={setDraft} onChosen={onScheme} /></DarkFields>;
}

/**
 * The brand: header logo (and its width), the logo for dark pages, footer logo and browser tab icon,
 * picked from Files and kept as media ids in the theme draft, so they
 * preview, publish and restore with the rest of the theme.
 */
export function LogoGroup({ theme, media, setDraft }: Omit<PartProps, "apps">) {
  const t = useMessages(onlineStoreMessages);
  const { brand } = theme;
  const { drawing } = useLogo(logoUrlOf(theme, media));
  const readLogo = useReadLogo();
  const setBrand = (next: Partial<Theme["brand"]>) =>
    setDraft((current) => ({ ...current, brand: { ...current.brand, ...next } }));
  const image = (key: "logo" | "darkLogo" | "footerLogo" | "favicon") => ({
    mediaId: brand[key],
    previews: media.previews,
    fit: "contain" as const,
    size: key === "favicon" ? STOREFRONT_RECORD_PICTURES.tabIcon : storefrontLogoWanted(brand.logoWidth),
    onPick: (picked: SectionMediaPreview) => {
      media.remember(picked);
      setBrand({ [key]: picked.id } as Partial<Theme["brand"]>);
      // A new logo brings a header it is seen on.
      if (key === "logo") void readLogo(picked.url).then((read) => setDraft((current) => (current.brand.logo === picked.id ? storefrontThemeWithLogoSeen(current, read.drawing) : current)));
    },
    onRemove: () => setBrand({ [key]: null } as Partial<Theme["brand"]>),
  });
  return (
    <div className="space-y-4">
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
      {darkLogoMissing(theme, drawing) ? <Warning>{t("darkLogoMissing")}</Warning> : null}
      <MediaField id={THEME_FIELD_IDS.footerLogo} label={t("footerLogo")} help={t("footerLogoHelp")} {...image("footerLogo")} />
      <MediaField id={THEME_FIELD_IDS.favicon} label={t("favicon")} {...image("favicon")} />
    </div>
  );
}

/** The announcement over the header: its words and its link; without words there is none. */
export function AnnouncementSettings({ theme, media, setDraft }: Omit<PartProps, "apps">) {
  return <div className="space-y-4"><BlockSettingsFields slot="topBar" theme={theme} setDraft={setDraft} media={media} /></div>;
}

/** The header and its menus (or the app that draws the header), and its colour, which either wears. */
export function HeaderGroup({ theme, media, apps, setDraft }: PartProps) {
  const t = useMessages(onlineStoreMessages);
  const { drawing } = useLogo(logoUrlOf(theme, media));
  const stands = drawing && theme.brand.logo ? storefrontLogoOnHeader(theme, drawing) : "own";
  return (
    <div className="space-y-6">
      <DesignRow id="headerTone" theme={theme} setDraft={setDraft} apply={(current, tone) => storefrontThemeWithLogoDrawn(withDesignValue(current, "headerTone", tone), drawing)} />
      {stands === "white" ? <p className="text-body text-muted-foreground">{t("logoInWhite")}</p> : null}
      {stands === "lost" ? <Warning>{t("logoLost")}</Warning> : null}
      <AppSkinSettings unit="header" theme={theme} apps={apps} media={media} setDraft={setDraft}>
        {() => (
          <DesignRows group="header" leaveOut={["headerTone"]} theme={theme} setDraft={setDraft}>
            <Field id="theme-navigation-source" label={t("menuSource")} help={<Link to="/admin/online-store/navigation" className="text-link hover:underline">{t("editMenus")}</Link>}>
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
            </Field>
            <BlockSettingsFields slot="mobileNav" theme={theme} setDraft={setDraft} media={media} />
          </DesignRows>
        )}
      </AppSkinSettings>
    </div>
  );
}

/** One card for the whole store, its photos and how the products stand beside each other. */
export function CardsGroup({ theme, media, apps, setDraft }: PartProps) {
  return (
    <div className="space-y-6">
      <AppSkinSettings unit="product_card" theme={theme} apps={apps} media={media} setDraft={setDraft}>
        {() => <DesignRows group="cards" theme={theme} setDraft={setDraft} />}
      </AppSkinSettings>
      <CardCustomFields theme={theme} setDraft={setDraft} />
    </div>
  );
}

/** Category, collection, brand and search pages: one choice for all of them, or for the layout being edited. */
export function CategoryGroup({ theme, media, apps, setDraft }: PartProps) {
  return (
    <AppSkinSettings unit="listing_main" theme={theme} apps={apps} media={media} setDraft={setDraft}>
      {() => <DesignRows group="category" theme={theme} setDraft={setDraft} />}
    </AppSkinSettings>
  );
}

/** The product page: photos, options, the buy buttons and the description, each by itself. */
export function ProductGroup({ theme, media, apps, setDraft }: PartProps) {
  const t = useMessages(onlineStoreMessages);
  const { product } = theme.blocks;
  return (
    <AppSkinSettings unit="product_main" theme={theme} apps={apps} media={media} setDraft={setDraft}>
      {() => (
        <DesignRows group="product" theme={theme} setDraft={setDraft}>
          <div className="space-y-4 border-t border-border pt-4">
            {(["emi", "whatsapp"] as const).map((key) => (
              <SwitchField
                key={key}
                id={`theme-product-${key}`}
                label={t(`product_${key}`)}
                help={t(`product_${key}Help`)}
                checked={product[key]}
                onCheckedChange={(checked) => setDraft((current) => ({ ...current, blocks: { ...current.blocks, product: { ...current.blocks.product, [key]: checked } } }))}
              />
            ))}
            <FactIcons id="theme-fact-icons" media={media} />
          </div>
        </DesignRows>
      )}
    </AppSkinSettings>
  );
}

/** The footer's layout, colour and words (or the app that draws the footer). */
export function FooterSettings({ theme, media, apps, setDraft }: PartProps) {
  return (
    <AppSkinSettings unit="footer" theme={theme} apps={apps} media={media} setDraft={setDraft}>
      {() => (
        <DesignRows group="ends" leaveOut={["cartAfter"]} theme={theme} setDraft={setDraft}>
          <BlockSettingsFields slot="footer" theme={theme} setDraft={setDraft} media={media} leaveOut={["tone"]} />
        </DesignRows>
      )}
    </AppSkinSettings>
  );
}

/** What happens after "Add to cart", and the footer. */
export function EndsGroup(props: PartProps) {
  const showDevice = useContext(ShowPreviewDeviceContext);
  return (
    <div className="space-y-6">
      {/* The bar is a phone's. */}
      <DesignRow id="cartAfter" theme={props.theme} setDraft={props.setDraft} onChosen={(after) => { if (after === "bar") showDevice?.("phone"); }} />
      <FooterSettings {...props} />
    </div>
  );
}
