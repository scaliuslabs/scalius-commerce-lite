// How a banner (a hero's slides, a campaign banner) shows its words over the
// picture, and how tall it stands. Optional everywhere: without a choice the
// words sit on the strip along the bottom, white on a 70% black shade. Every
// shade stays readable on any photo: the lightest keeps 4.5:1 for its text
// over the worst pixel (banner-look.test.ts). `none` leaves the photo as it
// is: the theme editor measures those words on it and warns below 4.5:1
// (the storefront's lib/theme-preview-bridge.ts).
import { z } from "zod";

/** Where the words stand: three rows of start, middle and end. */
export const STOREFRONT_BANNER_PLACEMENTS = [
  "top-start", "top", "top-end",
  "start", "center", "end",
  "bottom-start", "bottom", "bottom-end",
] as const;
export type StorefrontBannerPlacement = (typeof STOREFRONT_BANNER_PLACEMENTS)[number];

export const storefrontBannerLookSchema = z.object({
  /** Unset: along the bottom of the picture. */
  placement: z.enum(STOREFRONT_BANNER_PLACEMENTS).optional(),
  /** Unset: white words on a dark shade; `dark` words sit on a light one. */
  words: z.enum(["dark"]).optional(),
  /** Unset: 70%. `none`: the words straight on the picture. */
  shade: z.enum(["none", "light", "strong"]).optional(),
  /** What the shade covers. Unset: the words only. */
  behind: z.enum(["picture"]).optional(),
  /** Unset: the layout's own height. */
  height: z.enum(["short", "tall"]).optional(),
}).strict();
export type StorefrontBannerLook = z.infer<typeof storefrontBannerLookSchema>;

const SHADE_PERCENT = { none: 0, light: 55, medium: 70, strong: 85 } as const;
const INK = { light: { ink: "#ffffff", shade: "#000000" }, dark: { ink: "#111111", shade: "#ffffff" } } as const;

/** A look's text colour, shade colour and shade strength in percent. */
export function storefrontBannerColors(look: StorefrontBannerLook = {}): { ink: string; shade: string; percent: number } {
  return { ...INK[look.words ?? "light"], percent: SHADE_PERCENT[look.shade ?? "medium"] };
}

/** How much taller (or shorter) than its layout a banner stands. */
export function storefrontBannerHeightFactor(look: StorefrontBannerLook | undefined): number {
  return look?.height === "short" ? 0.75 : look?.height === "tall" ? 1.3 : 1;
}

/** A placement as the flex alignment of its row and column. */
export function storefrontBannerAlignment(placement: StorefrontBannerPlacement): { block: "start" | "center" | "end"; inline: "start" | "center" | "end" } {
  const inline = placement.endsWith("start") ? "start" : placement.endsWith("end") ? "end" : "center";
  return { block: placement.startsWith("top") ? "start" : placement.startsWith("bottom") ? "end" : "center", inline };
}
