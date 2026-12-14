// The store's own surfaces a theme can draw instead (header, footer, home
// sections, product card): a built page links a surface's sheet only where
// the store draws it (integrations/surface-sheets.mjs writes the sheets).
// Layout links the ones it knows in the head (no app skin draws the unit);
// the surface's own root component links its sheet where it draws, when the
// head did not (a skin that failed, sections), so a drawn surface is never
// unstyled. `astro dev` and tests keep the styles in the page CSS.
import { BUILD_ID } from "@/config/build-id";

export type SurfaceSheet = "header" | "footer" | "sections" | "card";

interface SurfaceLocals {
  surfaceSheets?: Set<SurfaceSheet>;
}

/** The surface's sheet URL in this build: none outside a production build, whose page CSS keeps the styles. */
export function surfaceSheetHref(surface: SurfaceSheet): string | null {
  return import.meta.env.PROD ? `/_astro/${BUILD_ID}/surface-${surface}.css` : null;
}

/**
 * The sheet to link for `surface`, once per page: its URL the first time, null
 * after (or outside a production build). Marks it linked.
 */
export function claimSurfaceSheet(locals: object, surface: SurfaceSheet): string | null {
  const href = surfaceSheetHref(surface);
  if (!href) return null;
  const store = locals as SurfaceLocals;
  const linked = (store.surfaceSheets ??= new Set());
  if (linked.has(surface)) return null;
  linked.add(surface);
  return href;
}
