import { trimTrailingCharacter } from "@scalius/shared/text-scan";
/**
 * What the footer reads, computed once: the shop's name and address (Business
 * settings), the theme's line about it and its logo, the menus with "Track
 * your order" placed, the policies no menu links yet, and its profiles.
 */
import type { FooterMenu, FooterMenuLink, SocialLink } from "@/lib/api";
import {
  buildStorefrontColorCss,
  storefrontThemeContrast,
  storefrontThemeShowsDarkColors,
  type StorefrontBrandAsset,
  type StorefrontThemeColors,
  type StorefrontThemeTokens,
} from "@scalius/shared/storefront-theme";
import { mediaImageUrl } from "@/lib/media-url";
import { placeTrackOrderLink } from "@/lib/footer-links";
import type { StorefrontBusinessInfo } from "@/lib/commerce-structured-data";

export interface FooterInput {
  /** The theme's line about the shop: plain text, blank lines separate its paragraphs. */
  about: string;
  /** The theme's footer logo; null: the store name in text. */
  logo: StorefrontBrandAsset | null;
  /** The image dark pages show instead of the footer logo (`footerDarkPagesLogo`). */
  darkPagesLogo?: StorefrontBrandAsset | null;
  menus: FooterMenu[];
  storeName: string | null;
  social: SocialLink[];
  policies: Array<{ title: string; path: string }>;
  business: StorefrontBusinessInfo | null | undefined;
  /** The "Track your order" link's words in the store's language. */
  trackOrderLabel: string;
}

export interface FooterModel {
  /**
   * The footer logo's image (`src` "" without one: the store name in text),
   * and the image dark pages show instead (`darkSrc`, "" for the same one):
   * set only where the footer's surface turns from light to dark, or dark to
   * light, with the dark colours (`footerDarkPagesLogo`).
   */
  logo: { src: string; darkSrc: string };
  brandName: string;
  storeAddress: string;
  /** The about text's paragraphs (plain text: blank lines separate them). */
  about: string[];
  /** The name after ©: the footer's own words, else the store name. */
  copyrightName: string;
  menus: FooterMenu[];
  trackOrderInBottomRow: boolean;
  /** Policy pages (payment gateways require them visible) no menu already links. */
  policyLinks: Array<{ title: string; href: string }>;
  /** Every top-level menu link and policy, in one list (the band footers). */
  flatLinks: Array<{ title: string; href: string }>;
  social: Array<SocialLink & { optimizedIconUrl: string | null }>;
}

/** The surface something of the shop's chrome is painted on. */
export type FooterSurface = "background" | "muted" | "ink" | "header";

/** Whether a surface, as painted from one colour set, is dark. */
export function surfaceIsDark(colors: StorefrontThemeColors, headerTone: StorefrontThemeTokens["headerTone"], surface: FooterSurface): boolean {
  const painted = buildStorefrontColorCss(colors, headerTone);
  const hex = surface === "ink" ? painted["theme-ink"]
    : surface === "header" ? painted["theme-header-background"]
    : colors[surface];
  return storefrontThemeContrast(hex, "#ffffff") > storefrontThemeContrast(hex, "#000000");
}

/**
 * The logo dark pages show in the footer instead of its footer logo, from
 * the surface the footer is actually painted on in each colour set: none
 * when that surface stays light or stays dark (the footer logo was chosen
 * for it), the logo for dark pages when it turns dark, and the header's logo
 * (made for light surfaces) when it turns light, as a header-tone footer
 * under a light brand colour can. Null when dark colours never show.
 */
export function footerDarkPagesLogo(
  tokens: Pick<StorefrontThemeTokens, "colors" | "darkColors" | "headerTone" | "colorScheme" | "colorSchemeToggle">,
  surface: FooterSurface,
  brand: { logo: StorefrontBrandAsset | null; darkLogo: StorefrontBrandAsset | null },
): StorefrontBrandAsset | null {
  if (!tokens.darkColors || !storefrontThemeShowsDarkColors(tokens)) return null;
  const light = surfaceIsDark(tokens.colors, tokens.headerTone, surface);
  const dark = surfaceIsDark(tokens.darkColors, tokens.headerTone, surface);
  if (light === dark) return null;
  return dark ? brand.darkLogo : brand.logo;
}

/**
 * A social profile's icon from Files as the footer draws it: its 160px
 * rendition on the store's media address. Null without one, and the footer
 * draws the network's glyph (or the label's first letter) instead. App
 * footer skins get this same image (`extensions/data.ts#footerData`).
 */
export function socialProfileIconUrl(iconUrl: string | null | undefined): string | null {
  const url = iconUrl?.trim();
  return url ? mediaImageUrl(url, 160) || null : null;
}

/** Plain text as paragraphs: blank lines separate them. */
function paragraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

export function footerModel(input: FooterInput): FooterModel {
  const { logo, storeName, social, policies, business } = input;
  const brandName = storeName || "";
  const storeAddress = [business?.addressLine1, business?.addressLine2, business?.city]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(", ");
  const { menus, inBottomRow } = placeTrackOrderLink(
    input.menus.map((menu): FooterMenu => ({ ...menu, links: Array.isArray(menu.links) ? menu.links : [] })),
    input.trackOrderLabel,
  );
  const linkedHrefs = new Set(menus.flatMap((menu) => menu.links.map((link) => trimTrailingCharacter((link.href ?? ""), "/"))));
  const policyLinks = policies
    .map((policy) => ({ title: policy.title, href: policy.path }))
    .filter((link) => !linkedHrefs.has(link.href));
  return {
    logo: { src: logo?.url ?? "", darkSrc: logo && input.darkPagesLogo && input.darkPagesLogo.url !== logo.url ? input.darkPagesLogo.url : "" },
    brandName,
    storeAddress,
    about: paragraphs(input.about),
    // The line ends with its own ". All rights reserved.": a name ending in "." (Ltd.) keeps one dot.
    copyrightName: trimTrailingCharacter(brandName, "."),
    menus,
    trackOrderInBottomRow: inBottomRow,
    policyLinks,
    flatLinks: [
      ...menus.flatMap((menu) =>
        menu.links.filter((link): link is FooterMenuLink & { href: string } => Boolean(link.href)),
      ),
      ...policyLinks,
    ].map((link) => ({ title: link.title, href: link.href })),
    social: social.map((item) => ({ ...item, optimizedIconUrl: socialProfileIconUrl(item.iconUrl) })),
  };
}

