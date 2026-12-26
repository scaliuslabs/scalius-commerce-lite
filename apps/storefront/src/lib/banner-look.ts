/**
 * A banner's chosen look (`look` on a hero or a banner section) as inline
 * styles on the words (HeroCopy): only a banner that sets one carries them.
 */
import {
  storefrontBannerAlignment,
  storefrontBannerColors,
  storefrontBannerHeightFactor,
  storefrontThemeContrast,
  storefrontThemeMix,
  type StorefrontBannerLook,
  type StorefrontThemeTokens,
} from "@scalius/shared/storefront-theme";

/** A button in the theme's colour that is closer than this to the shade under it sinks into it (WCAG 1.4.11). */
const MIN_BUTTON_CONTRAST = 3;

const channels = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(" ");

/** The words' box and body styles; `pager`: the slides' dots sit under them. */
export function bannerCopyStyles(look: StorefrontBannerLook | undefined, tokens: Pick<StorefrontThemeTokens, "colors" | "darkColors">, pager = false): { box: string | undefined; body: string | undefined } {
  const { ink, shade, percent } = storefrontBannerColors(look);
  const box: string[] = [];
  const body: string[] = [];
  const paint = `rgb(${channels(shade)} / ${percent / 100})`;
  if (look?.words || look?.shade) box.push(`color:${ink}`, `--copy-shade:${paint}`);
  // The theme's button would vanish into the shade: it takes the words' colour instead. On a bare
  // photo nobody knows what is under it: it reads where the words do.
  const under = storefrontThemeMix("#808080", shade, percent / 100);
  if (percent === 0 || [tokens.colors, tokens.darkColors].some((colors) => colors && storefrontThemeContrast(colors.primary, under) < MIN_BUTTON_CONTRAST)) {
    box.push(`--primary:${ink}`, `--primary-foreground:${shade}`, `--primary-hover:${storefrontThemeMix(ink, shade, 0.12)}`);
  }
  // Without a shade the words have no box of their own either.
  const wholePicture = look?.behind === "picture" || percent === 0;
  if (look?.placement || look?.behind) {
    const { block, inline } = storefrontBannerAlignment(look?.placement ?? "bottom-start");
    const under = pager && block === "end" ? "3.5rem" : "1rem";
    // The page's own column where the photo runs edge to edge (HeroCopy's `edge`), else 16px inside the frame.
    const [start, end] = ["var(--copy-start,1rem)", "var(--copy-end,1rem)"];
    const sides = inline === "center" ? `max(${start},${end})` : `${start} ${end}`;
    box.push(`inset-block-start:0;display:flex;align-items:${block};justify-content:${inline};padding-block:1rem ${under};padding-inline:${sides}`);
    if (look?.behind === "picture" && percent > 0) box.push(`background:${paint}`);
    body.push(`max-inline-size:min(100%,36rem);padding:${wholePicture ? "0" : "1rem 1.25rem"};align-items:${inline};text-align:${inline}`);
    // The picture's own shade is enough.
    if (wholePicture && percent > 0) body.push("--copy-shade:transparent");
  }
  return { box: box.join(";") || undefined, body: body.join(";") || undefined };
}

/** A frame's CSS height as the look asks for it. */
export function bannerFrameHeight(height: string, look: StorefrontBannerLook | undefined): string {
  const factor = storefrontBannerHeightFactor(look);
  return factor === 1 ? height : `calc((${height}) * ${factor})`;
}
