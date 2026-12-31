/**
 * How a section's own style draws (`section.style`, shared by core and app
 * sections): the colours of each scheme and the frame's few rules. Only a page
 * that draws a styled section carries them (HomepageSections), and the theme
 * editor's canvas always does, so a change shows without a reload.
 */
import {
  STOREFRONT_SECTION_SCHEMES,
  buildStorefrontSectionSchemeCss,
  storefrontSectionSchemeIsDark,
  storefrontThemeShowsDarkColors,
  type StorefrontSectionScheme,
  type StorefrontThemeColors,
  type StorefrontThemeTokens,
} from "@scalius/shared/storefront-theme";

/**
 * A picture sits behind the section under a shade of the section's own
 * surface, as strong as its words need over any photo (`--section-shade`);
 * every text colour on it is the words' own.
 */
const FRAME_CSS = "[data-section-scheme]{background:var(--background);color:var(--foreground)}"
  + "[data-section-picture]{position:relative;isolation:isolate;background:none;--muted-foreground:var(--foreground);--destructive:var(--foreground);--theme-sale:var(--foreground);--primary:var(--foreground);--primary-foreground:var(--background);--primary-hover:var(--foreground);--primary-link-hover:var(--foreground)}"
  + "[data-section-picture]::before,.section-picture{content:\"\";position:absolute;inset:0;z-index:-1;inline-size:100%;block-size:100%}"
  + "[data-section-picture]::before{background:var(--background);opacity:var(--section-shade)}"
  + ".section-picture{z-index:-2;object-fit:cover;object-position:var(--at,50% 50%)}"
  + "@media (max-width:767px){[data-section-hide=phone]{display:none}.section-picture{object-position:var(--at-phone,var(--at,50% 50%))}}"
  + "@media (min-width:768px){[data-section-hide=computer]{display:none}}";

const block = (tokens: StorefrontThemeTokens, colors: StorefrontThemeColors, schemes: readonly StorefrontSectionScheme[], root = "") =>
  schemes.map((scheme) => `${root}[data-section-scheme=${scheme}]{color-scheme:${storefrontSectionSchemeIsDark(colors, scheme) ? "dark" : "light"};${
    Object.entries(buildStorefrontSectionSchemeCss(tokens, colors, scheme)).map(([key, value]) => `--${key}:${value}`).join(";")}}`).join("");

/**
 * The CSS of styled sections in the schemes given (every scheme for the editor's
 * canvas), light and, where buyers see them, dark. Every rule weighs one
 * attribute, so the later one holds: dark over light, a picture over both.
 */
export function sectionFrameCss(tokens: StorefrontThemeTokens, schemes: Iterable<StorefrontSectionScheme> = STOREFRONT_SECTION_SCHEMES): string {
  const used = [...new Set(schemes)];
  let css = block(tokens, tokens.colors, used);
  const dark = storefrontThemeShowsDarkColors(tokens) ? tokens.darkColors : null;
  if (dark && used.length > 0) {
    css += `@media screen{${block(tokens, dark, used, ":where(:root[data-color-scheme=dark]) ")}}`;
    if (tokens.colorScheme === "system") css += `@media screen and (prefers-color-scheme:dark){${block(tokens, dark, used, ":where(:root[data-color-scheme=system]) ")}}`;
  }
  return css + FRAME_CSS;
}
