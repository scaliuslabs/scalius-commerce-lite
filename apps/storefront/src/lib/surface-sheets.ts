// The store's own surfaces a theme can draw instead (header, footer, home
// sections, product card): a built page links a surface's sheet only where
// the store draws it (integrations/surface-sheets.mjs writes the sheets).
// Layout links the ones it knows in the head (no app skin draws the unit);
// the surface's own root component links its sheet where it draws, when the
// head did not (a skin that failed, sections), so a drawn surface is never
// unstyled. `astro dev` and tests keep the styles in the page CSS.

export type SurfaceSheet = "header" | "footer" | "sections" | "card";

interface SurfaceLocals {
  surfaceSheets?: Set<SurfaceSheet>;
}

/** Written out in full: the finished build replaces each name by the file's own (integrations/content-names.mjs). */
const SURFACE_SHEET_HREFS: Record<SurfaceSheet, string> = {
  header: "/_astro/surface-header.css",
  footer: "/_astro/surface-footer.css",
  sections: "/_astro/surface-sections.css",
  card: "/_astro/surface-card.css",
};

/** The surface's sheet URL in this build: none outside a production build, whose page CSS keeps the styles. */
function surfaceSheetHref(surface: SurfaceSheet): string | null {
  return import.meta.env.PROD ? SURFACE_SHEET_HREFS[surface] : null;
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
