/** The type a theme is set in, as the Typography card shows and sets it. */
import {
  STOREFRONT_BANGLA_FONT,
  STOREFRONT_FONTS,
  STOREFRONT_TYPE_PAIRING_SPECS,
  storefrontFontStack,
  storefrontTemplateTheme,
  type StorefrontThemeDocument,
  type StorefrontThemeTokens,
  type StorefrontTypePairing,
  type StorefrontTypePairingSpec,
} from "@scalius/shared/storefront-theme";

/** The type tokens the Typography card sets together. */
const TYPE_TOKEN_KEYS = ["typography"] as const;
type TypeTokenKey = (typeof TYPE_TOKEN_KEYS)[number];
export type TypeTokens = Pick<StorefrontThemeTokens, TypeTokenKey>;

/** The type tokens of the template the theme is based on. */
export function templateTypeTokens(theme: StorefrontThemeDocument): TypeTokens {
  const { tokens } = storefrontTemplateTheme(theme.template, theme.start);
  return { typography: tokens.typography };
}

/** True while the theme's type tokens are its template's. */
export function typeTokensAreTemplateDefault(theme: StorefrontThemeDocument): boolean {
  const defaults = templateTypeTokens(theme);
  return TYPE_TOKEN_KEYS.every((key) => theme.tokens[key] === defaults[key]);
}

/** The document with some type tokens set. */
export function setTypeTokens(theme: StorefrontThemeDocument, next: Partial<TypeTokens>): StorefrontThemeDocument {
  return { ...theme, tokens: { ...theme.tokens, ...next } };
}

/** The document with its template's type tokens back. */
export function resetTypeTokens(theme: StorefrontThemeDocument): StorefrontThemeDocument {
  return setTypeTokens(theme, templateTypeTokens(theme));
}

/**
 * The name a storefront family is registered under in the dashboard, so the
 * previews never replace the dashboard's own Inter or Noto Sans Bengali.
 */
export function previewFamily(family: string): string {
  return `Preview ${family}`;
}

export interface TypePairingPreview {
  heading: { family: string; stack: string; weight: number };
  body: { family: string; stack: string };
  /** The Bengali family Bangla text falls through to. */
  bangla: string;
}

/**
 * What a pairing draws with, as the storefront's token CSS stacks it (Latin
 * face, then the pairing's Bengali face, then the fallbacks), under the
 * preview names. Until the picker registers the faces, the stacks fall back
 * to the fallbacks without downloading anything.
 */
export function typePairingPreview(pairing: StorefrontTypePairing): TypePairingPreview {
  const spec: StorefrontTypePairingSpec = STOREFRONT_TYPE_PAIRING_SPECS[pairing];
  const banglaOf = (font: keyof typeof STOREFRONT_FONTS) => STOREFRONT_FONTS[STOREFRONT_FONTS[font].bangla ? font : STOREFRONT_BANGLA_FONT].family;
  // The storefront's own stack, the fonts it loads under their preview names.
  const stack = (font: keyof typeof STOREFRONT_FONTS, bangla?: keyof typeof STOREFRONT_FONTS) => {
    const loaded = [STOREFRONT_FONTS[font].family, bangla ? STOREFRONT_FONTS[bangla].family : banglaOf(font)] as readonly string[];
    return storefrontFontStack(font, bangla).replace(/"([^"]+)"/g, (quoted, name: string) => (loaded.includes(name) ? `"${previewFamily(name)}"` : quoted));
  };
  return {
    heading: { family: STOREFRONT_FONTS[spec.heading].family, stack: stack(spec.heading, spec.bangla), weight: spec.headingWeight[0] },
    body: { family: STOREFRONT_FONTS[spec.text].family, stack: stack(spec.text) },
    bangla: banglaOf(spec.text),
  };
}
