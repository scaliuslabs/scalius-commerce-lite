/**
 * A look as a still picture (`scripts/theme-pictures.mjs` makes them from the
 * real storefront; they are stored with the build), or as the app pictures its
 * own theme (`pictures`). Where there is none the look is drawn from its own colours,
 * corners and letters. Nothing here loads a shop.
 */
import type { CSSProperties } from "react";
import { STOREFRONT_BUTTON_CORNERS, STOREFRONT_CORNERS, storefrontDarkPalette, type StorefrontThemeTokens } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { typePairingPreview } from "../theme-typography";

const FILES = import.meta.glob("../../../../assets/theme-looks/*.webp", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const fileOf = (id: string, device: "computer" | "phone") => FILES[`../../../../assets/theme-looks/${id}-${device}.webp`];

export type LookTokens = Pick<StorefrontThemeTokens, "colors" | "darkColors" | "colorScheme" | "radius" | "buttonShape" | "typography">;

/** The colours a shop in this look opens with. */
export const shownColors = ({ colors, darkColors, colorScheme }: Pick<LookTokens, "colors" | "darkColors" | "colorScheme">) =>
  (colorScheme === "dark" ? darkColors ?? storefrontDarkPalette(colors) : colors);

export function LookPicture({ id, name, tokens, device = "computer", className, eager = false, pictures = null }: { pictures?: { computer: string; phone: string | null } | null; id: string; name: string; tokens: LookTokens; device?: "computer" | "phone"; className?: string; eager?: boolean }) {
  const file = fileOf(id, device) ?? pictures?.[device];
  if (file) {
    const [width, height] = device === "computer" ? [1200, 900] : [390, 780];
    return <img src={file} alt="" width={width} height={height} loading={eager ? "eager" : "lazy"} decoding="async" className={cn("block w-full object-cover object-top", className)} />;
  }
  const colors = shownColors(tokens);
  const { heading } = typePairingPreview(tokens.typography);
  return (
    <span
      aria-hidden="true"
      data-look-drawn={id}
      style={{
        "--look-gap": "4%", "--look-room": "5%", "--look-page": colors.background, "--look-soft": colors.muted, "--look-ink": colors.foreground, "--look-button": colors.primary, "--look-line": colors.border,
        "--look-corner": `${STOREFRONT_CORNERS[tokens.radius].card / 4}px`, "--look-round": `${STOREFRONT_BUTTON_CORNERS[tokens.buttonShape]}px`, "--look-face": heading.stack, "--look-weight": heading.weight,
      } as CSSProperties}
      className={cn("@container flex w-full flex-col gap-(--look-gap) overflow-hidden bg-(--look-page) p-(--look-room) text-start text-(--look-ink)", className)}
    >
      <span className="flex items-center justify-between border-b border-(--look-line) pb-(--look-gap)">
        <span className="truncate font-(family-name:--look-face) text-body"><span className="font-(--look-weight)">{name}</span></span>
        <span className="flex gap-1"><span className="size-1.5 rounded-full bg-(--look-ink)" /><span className="size-1.5 rounded-full bg-(--look-ink)" /></span>
      </span>
      <span className="flex min-h-0 flex-2 items-end rounded-(--look-corner) bg-(--look-soft) p-(--look-room)"><span className="h-1/5 w-1/4 rounded-(--look-round) bg-(--look-button)" /></span>
      <span className="grid min-h-0 flex-1 grid-cols-3 gap-(--look-gap)">{[0, 1, 2].map((at) => <span key={at} className="rounded-(--look-corner) bg-(--look-soft)" />)}</span>
    </span>
  );
}
