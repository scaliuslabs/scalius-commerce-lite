/**
 * A page's structure in the store's own colours: what the canvas shows the
 * very first time a page opens, before there is a picture of it. It stands
 * still (nothing pulses while the merchant waits a second) and says nothing
 * a page would not hold.
 */
import type { CSSProperties } from "react";
import type { StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import type { EditorPage } from "./editor-pages";

const block = "rounded-lg bg-(--soft)";
const line = "h-4 rounded-md bg-(--soft)";
const Cards = () => (
  <div className="grid grid-cols-2 gap-6 md:grid-cols-4">
    {[0, 1, 2, 3].map((card) => <div key={card} className="space-y-3"><div className={`aspect-square ${block}`} /><div className={`w-3/4 ${line}`} /><div className={`w-1/3 ${line}`} /></div>)}
  </div>
);

export function CanvasStructure({ theme, page }: { theme: StorefrontThemeDocument; page: EditorPage }) {
  const { colors, colorScheme, darkColors } = theme.tokens;
  const shown = colorScheme === "dark" && darkColors ? darkColors : colors;
  const kind = page.kind;
  return (
    <div
      aria-hidden="true"
      data-canvas-structure
      style={{ "--paper": shown.background, "--soft": shown.muted, "--edge": shown.border } as CSSProperties}
      className="absolute inset-0 overflow-clip bg-(--paper)"
    >
      <div className="flex h-16 items-center gap-6 border-b border-(--edge) px-8">
        <div className="h-6 w-28 rounded-md bg-(--soft)" />
        <div className={`w-1/3 ${line}`} />
        <div className="ms-auto h-6 w-20 rounded-md bg-(--soft)" />
      </div>
      {kind === "home" || kind === "landing" ? <div className="h-2/5 bg-(--soft)" /> : null}
      <div className="space-y-8 px-8 py-8">
        {kind === "product" ? (
          <div className="grid gap-8 md:grid-cols-2">
            <div className={`aspect-square ${block}`} />
            <div className="space-y-4"><div className="h-8 w-4/5 rounded-md bg-(--soft)" /><div className={`w-1/4 ${line}`} /><div className={`h-24 ${block}`} /><div className={`h-12 ${block}`} /></div>
          </div>
        ) : kind === "cart" || kind === "checkout" || kind === "receipt" || kind === "account" ? (
          <div className="grid gap-8 md:grid-cols-[3fr_2fr]"><div className={`h-96 ${block}`} /><div className={`h-72 ${block}`} /></div>
        ) : kind === "page" ? (
          <div className="mx-auto max-w-2xl space-y-4"><div className="h-8 w-1/2 rounded-md bg-(--soft)" />{[0, 1, 2, 3, 4].map((row) => <div key={row} className={line} />)}</div>
        ) : (
          <><div className="h-8 w-1/4 rounded-md bg-(--soft)" /><Cards /></>
        )}
      </div>
    </div>
  );
}
