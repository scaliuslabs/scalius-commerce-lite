/**
 * The pictures of the choices that are not a layout: colours as a strip,
 * letters in their own face, a button and a corner in the shop's own colours.
 * Only what the choice changes differs from one to the next. Runtime values
 * reach CSS as custom properties (DESIGN.md).
 */
import type { CSSProperties } from "react";
import type { StorefrontTypePairing } from "@scalius/shared/storefront-theme";
import { typePairingPreview } from "../theme-typography";

const vars = (values: Record<string, string | number>) => values as CSSProperties;

/** Page, soft ground, ink, button. */
export const ColorSample = ({ colors }: { colors: readonly string[] }) => (
  <span className="grid h-9 grid-flow-col">{colors.map((color, at) => <span key={at} className="bg-(--sample)" style={vars({ "--sample": color })} />)}</span>
);

export function LetterSample({ pairing }: { pairing: StorefrontTypePairing }) {
  const { heading } = typePairingPreview(pairing);
  return (
    <span className="grid h-9 place-items-center bg-card font-(family-name:--sample) text-foreground" style={vars({ "--sample": heading.stack, "--sample-weight": heading.weight })}>
      <span className="whitespace-nowrap text-heading-md"><span className="font-(--sample-weight)">{pairing === "line" ? "AG" : "Ag"} অ</span></span>
    </span>
  );
}

export const ButtonSample = ({ radius, words, color, ink }: { radius: number; words: string; color: string; ink: string }) => (
  <span className="grid h-12 place-items-center bg-card px-2">
    <span className="grid h-8 w-full place-items-center overflow-hidden rounded-(--sample-radius) bg-(--sample) text-body font-medium text-(--sample-ink)" style={vars({ "--sample-radius": `${radius}px`, "--sample": color, "--sample-ink": ink })}>{words}</span>
  </span>
);

export const CornerSample = ({ radius, color }: { radius: string; color: string }) => (
  <span className="grid h-16 place-items-center bg-card"><span className="h-11 w-10 rounded-(--sample-radius) border bg-(--sample)" style={vars({ "--sample-radius": radius, "--sample": color })} /></span>
);
